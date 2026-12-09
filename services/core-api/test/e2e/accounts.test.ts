/**
 * Password reset and invitations, end to end: real API and PostgreSQL, SampMail's own emails sent through a system
 * module to a real SMTP server, links taken from the delivered emails.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const inbox: { to: string; body: string }[] = [];
const qp = (s: string) => s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, session, cb) {
    const chunks: Buffer[] = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => { for (const r of session.envelope.rcptTo) inbox.push({ to: r.address, body: qp(Buffer.concat(chunks).toString()) }); cb(); });
  },
});
const dns = new FakeDns();
let base = "", bare = "", closers: (() => Promise<void>)[] = [], db: pg.Client, worker: DeliveryWorker;

const cfg = (port: number, extra: Partial<Config>): Config => ({
  databaseUrl: url, secretKey: KEY, port: 0, product: "core", sessionHours: 12, corsOrigins: [],
  mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
  relay: { host: "127.0.0.1", port, tls: "none" }, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, ...extra,
});
const KEY = randomBytes(32);

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const port = (smtp.server.address() as AddressInfo).port;
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(cfg(port, { systemMail: { orgSlug: "sampmail-ops", moduleSlug: "system" }, webAppUrl: "https://app.sampmail.example" }), dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(DeliveryWorker);
  // A second deployment without email set up, sharing the database.
  const app2 = await createApp(cfg(port, {}), dns);
  await app2.listen(0, "127.0.0.1"); bare = (await app2.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  closers = [() => app.close(), () => app2.close()];
});
after(async () => { for (const c of closers) await c(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown, at = base) {
  const res = await fetch(at + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
async function mailFor(to: string, kind: "reset" | "invite") {
  await worker.tick();
  const m = [...inbox].reverse().find((x) => x.to === to && x.body.includes(`#${kind}=`));
  assert.ok(m, `an email with a ${kind} link reached ${to}`);
  return { body: m.body, token: decodeURIComponent(m.body.match(new RegExp(`#${kind}=([A-Za-z0-9_%-]+)`))![1]) };
}
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const totp = (sec: string, off = 0) => {
  let b = 0, v = 0; const o: number[] = []; for (const c of sec) { v = (v << 5) | B32.indexOf(c); b += 5; if (b >= 8) { o.push((v >>> (b - 8)) & 255); b -= 8; } }
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + off));
  const h = createHmac("sha1", Buffer.from(o)).update(msg).digest(); const x = h[19] & 15;
  return String((((h[x] & 127) << 24) | (h[x + 1] << 16) | (h[x + 2] << 8) | h[x + 3]) % 1e6).padStart(6, "0");
};

const S: Record<string, any> = {};

test("setup: the system module that sends SampMail's own email", async () => {
  S.ops = (await call("POST", "/auth/register", undefined, { email: "ops@sampmail.example", name: "Ops", password: "a long enough passphrase" })).body.token;
  S.opsOrg = (await call("POST", "/orgs", S.ops, { name: "SampMail Ops", slug: "sampmail-ops" })).body.id;
  const d = (await call("POST", `/orgs/${S.opsOrg}/domains`, S.ops, { name: "sampmail.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${S.opsOrg}/domains/${d.id}/check`, S.ops)).body.verified, true);
  const m = await call("POST", `/orgs/${S.opsOrg}/modules`, S.ops, { slug: "system", name: "SampMail system", fromEmail: "no-reply@sampmail.example", fromName: "SampMail", hourlyLimit: 1000, dailyLimit: 10000 });
  assert.equal(m.status, 201); S.sysMod = m.body.id;
});

test("password reset: same answer for every email, emailed link, new password works, sessions end", async () => {
  const u = await call("POST", "/auth/register", undefined, { email: "anita@fr.example", name: "Anita", password: "first long passphrase" });
  const oldSession = u.body.token;
  const unknown = await call("POST", "/auth/password-reset", undefined, { email: "nobody@fr.example" });
  const known = await call("POST", "/auth/password-reset", undefined, { email: "ANITA@fr.example" });
  assert.equal(unknown.status, 202); assert.deepEqual(known.body, unknown.body, "no hint about which emails have accounts");
  const { token, body } = await mailFor("anita@fr.example", "reset");
  assert.match(token, /^smr_/); assert.match(body, /Reset your SampMail password/); assert.match(body, /DKIM-Signature:/);

  assert.equal((await call("POST", "/auth/password-reset/confirm", undefined, { token, password: "short" })).status, 400);
  assert.equal((await call("POST", "/auth/password-reset/confirm", undefined, { token: token + "x", password: "second long passphrase" })).body.error, "invalid_token");
  const ok = await call("POST", "/auth/password-reset/confirm", undefined, { token, password: "second long passphrase" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await call("POST", "/auth/password-reset/confirm", undefined, { token, password: "third long passphrase" })).body.error, "invalid_token", "links work once");
  assert.equal((await call("GET", "/me", oldSession)).status, 401, "every session was signed out");
  assert.equal((await call("POST", "/auth/login", undefined, { email: "anita@fr.example", password: "first long passphrase" })).status, 401);
  assert.equal((await call("POST", "/auth/login", undefined, { email: "anita@fr.example", password: "second long passphrase" })).status, 200);
  await worker.tick();
  assert.ok(inbox.some((x) => x.to === "anita@fr.example" && /password was changed/.test(x.body)), "a change notice is emailed");
  const audit = await db.query("SELECT action FROM audit_events WHERE action LIKE 'auth.password_reset%'");
  assert.deepEqual(audit.rows.map((r) => r.action).sort(), ["auth.password_reset", "auth.password_reset_requested"]);
});

test("password reset needs the MFA code too, and stops after repeated wrong codes", async () => {
  const t = (await call("POST", "/auth/register", undefined, { email: "ravi@fr.example", name: "Ravi", password: "ravi long passphrase" })).body.token;
  const secret = (await call("POST", "/auth/mfa/setup", t)).body.secret;
  assert.equal((await call("POST", "/auth/mfa/enable", t, { code: totp(secret) })).status, 200);
  await call("POST", "/auth/password-reset", undefined, { email: "ravi@fr.example" });
  const { token } = await mailFor("ravi@fr.example", "reset");
  assert.equal((await call("POST", "/auth/password-reset/confirm", undefined, { token, password: "ravi new passphrase" })).body.error, "mfa_required");
  for (let i = 0; i < 5; i++) assert.equal((await call("POST", "/auth/password-reset/confirm", undefined, { token, password: "ravi new passphrase", code: "000000" === totp(secret, 1) ? "111111" : "000000" })).status, 401);
  assert.equal((await call("POST", "/auth/password-reset/confirm", undefined, { token, password: "ravi new passphrase", code: totp(secret, 1) })).body.error, "invalid_token", "5 wrong codes end the link");
  await call("POST", "/auth/password-reset", undefined, { email: "ravi@fr.example" });
  const again = await mailFor("ravi@fr.example", "reset");
  assert.equal((await call("POST", "/auth/password-reset/confirm", undefined, { token: again.token, password: "ravi new passphrase", code: totp(secret, 1) })).status, 200);
});

test("password reset is limited to 3 emails an hour per account", async () => {
  await call("POST", "/auth/register", undefined, { email: "spam@fr.example", name: "S", password: "spam long passphrase" });
  for (let i = 0; i < 5; i++) assert.equal((await call("POST", "/auth/password-reset", undefined, { email: "spam@fr.example" })).status, 202);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM password_resets r JOIN users u ON u.id = r.user_id WHERE u.email = 'spam@fr.example'")).rows[0].n, 3);
});

test("without email set up, reset says so honestly", async () => {
  const r = await call("POST", "/auth/password-reset", undefined, { email: "anita@fr.example" }, bare);
  assert.equal(r.status, 503); assert.equal(r.body.error, "email_unavailable");
});

test("invitations: emailed link, lookup, wrong account refused, accept adds the member with the role", async () => {
  S.owner = (await call("POST", "/auth/login", undefined, { email: "anita@fr.example", password: "second long passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.owner, { name: "Frequent Research" })).body.id;
  const inv = await call("POST", `/orgs/${S.org}/invitations`, S.owner, { email: "Meena@FR.example", role: "developer" });
  assert.equal(inv.status, 201, JSON.stringify(inv.body)); assert.equal(inv.body.emailed, true); assert.equal(inv.body.link, null, "the link isn't shown when it was emailed");
  const { token, body } = await mailFor("meena@fr.example", "invite");
  assert.match(body, /Anita .* invited you to join Frequent Research/);

  const look = await call("POST", "/invitations/lookup", undefined, { token });
  assert.equal(look.status, 200); assert.deepEqual([look.body.orgName, look.body.email, look.body.role, look.body.accountExists], ["Frequent Research", "meena@fr.example", "developer", false]);
  assert.equal((await call("POST", "/invitations/lookup", undefined, { token: "smi_nope_nope_nope" })).body.error, "invalid_invitation");

  const ravi = (await call("POST", "/auth/register", undefined, { email: "ravi2@fr.example", name: "Ravi", password: "ravi2 long passphrase" })).body.token;
  assert.equal((await call("POST", "/invitations/accept", ravi, { token })).body.error, "wrong_account");
  assert.equal((await call("POST", "/invitations/accept", undefined, { token })).status, 401, "accepting needs a signed-in account");

  const meena = (await call("POST", "/auth/register", undefined, { email: "meena@fr.example", name: "Meena", password: "meena long passphrase" })).body.token;
  const acc = await call("POST", "/invitations/accept", meena, { token });
  assert.equal(acc.status, 200); assert.equal(acc.body.orgId, S.org);
  const members = (await call("GET", `/orgs/${S.org}/members`, S.owner)).body;
  assert.equal(members.find((m: any) => m.email === "meena@fr.example").role, "developer");
  assert.equal((await call("POST", "/invitations/accept", meena, { token })).body.error, "invalid_invitation", "invitations work once");
  assert.equal((await call("POST", `/orgs/${S.org}/invitations`, S.owner, { email: "meena@fr.example", role: "member" })).body.error, "already_member");
});

test("invitations: list, re-invite replaces the old link, revoke, roles, expiry, and no-email deployments", async () => {
  const first = await call("POST", `/orgs/${S.org}/invitations`, S.owner, { email: "kiran@fr.example", role: "member" });
  const t1 = (await mailFor("kiran@fr.example", "invite")).token;
  const second = await call("POST", `/orgs/${S.org}/invitations`, S.owner, { email: "kiran@fr.example", role: "admin" });
  assert.notEqual(first.body.id, second.body.id);
  assert.equal((await call("POST", "/invitations/lookup", undefined, { token: t1 })).body.error, "invalid_invitation", "the earlier link stops working");
  const list = (await call("GET", `/orgs/${S.org}/invitations`, S.owner)).body;
  assert.deepEqual(list.map((i: any) => [i.email, i.role]), [["kiran@fr.example", "admin"]]);
  await worker.tick();
  assert.equal((await call("GET", `/orgs/${S.org}/invitations`, S.owner)).body[0].email_status, "accepted", "the list shows whether the email went out");

  const meena = (await call("POST", "/auth/login", undefined, { email: "meena@fr.example", password: "meena long passphrase" })).body.token;
  assert.equal((await call("POST", `/orgs/${S.org}/invitations`, meena, { email: "x@fr.example", role: "member" })).status, 403, "developers can't invite");
  assert.equal((await call("GET", `/orgs/${S.org}/invitations`, meena)).status, 403);

  assert.equal((await call("DELETE", `/orgs/${S.org}/invitations/${second.body.id}`, S.owner)).status, 200);
  assert.equal((await call("DELETE", `/orgs/${S.org}/invitations/${second.body.id}`, S.owner)).status, 404);
  const t2 = (await mailFor("kiran@fr.example", "invite")).token;
  assert.equal((await call("POST", "/invitations/lookup", undefined, { token: t2 })).body.error, "invalid_invitation", "withdrawn links stop working");

  const third = await call("POST", `/orgs/${S.org}/invitations`, S.owner, { email: "late@fr.example", role: "member" });
  const t3 = (await mailFor("late@fr.example", "invite")).token;
  await db.query("UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1", [third.body.id]);
  assert.equal((await call("POST", "/invitations/lookup", undefined, { token: t3 })).body.error, "invitation_expired");

  const noMail = await call("POST", `/orgs/${S.org}/invitations`, S.owner, { email: "manual@fr.example", role: "member" }, bare);
  assert.equal(noMail.status, 201); assert.equal(noMail.body.emailed, false); assert.match(noMail.body.link, /^#invite=smi_/, "the inviter gets the link to pass on");
  assert.match(noMail.body.emailProblem, /isn't set up/);

  const actions = (await call("GET", `/orgs/${S.org}/audit`, S.owner)).body.map((e: any) => e.action);
  for (const a of ["invitation.created", "invitation.accepted", "invitation.revoked"]) assert.ok(actions.includes(a), a);
});

test("members can leave an organisation, but can't remove others", async () => {
  const meena = (await call("POST", "/auth/login", undefined, { email: "meena@fr.example", password: "meena long passphrase" })).body.token;
  const members = (await call("GET", `/orgs/${S.org}/members`, meena)).body;
  const anita = members.find((m: any) => m.email === "anita@fr.example"), me = members.find((m: any) => m.email === "meena@fr.example");
  assert.equal((await call("DELETE", `/orgs/${S.org}/members/${anita.id}`, meena)).status, 403);
  assert.equal((await call("DELETE", `/orgs/${S.org}/members/${me.id}`, meena)).status, 200);
  assert.equal((await call("GET", `/orgs/${S.org}/members`, meena)).status, 404, "gone after leaving");
});
