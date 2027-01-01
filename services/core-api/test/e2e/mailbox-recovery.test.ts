/**
 * Resetting a mailbox password from My Email, end to end: real API and PostgreSQL, links taken from the emails SampMail
 * delivered to a real SMTP server. The signed-in half (adding the recovery email in My Email, opening the mailbox with
 * the new password) also runs against a real Dovecot, and is skipped where that isn't installed (CI).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import { verifySha512Crypt } from "../../src/crypto/sha512-crypt.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const KEY = randomBytes(32), dns = new FakeDns();
const inbox: { to: string; body: string }[] = [];
const qp = (s: string) => s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, s, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { for (const r of s.envelope.rcptTo) inbox.push({ to: r.address, body: qp(Buffer.concat(c).toString()) }); cb(); }); },
});
let base = "", bare = "", db: pg.Client, worker: DeliveryWorker, dovecot: { port: number; stop: () => void } | null = null;
const closers: (() => Promise<void>)[] = [];
const S: Record<string, any> = {};
const ANITA = "anita@fr.example", HOME = "anita.home@personal.example", FIRST = "anita first passphrase";

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const port = (smtp.server.address() as AddressInfo).port;
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  if (hasDovecot) dovecot = await startDovecot(url);
  const cfg = (extra: Partial<Config>): Config => ({
    databaseUrl: url, secretKey: KEY, port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"] },
    relay: { host: "127.0.0.1", port, tls: "none" }, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port, tls: "none" }, rejectUnauthorized: true }, ...extra,
  });
  const app = await createApp(cfg({ systemMail: { orgSlug: "sampmail-ops", moduleSlug: "system" }, webAppUrl: "https://app.sampmail.example" }), dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; worker = app.get(DeliveryWorker);
  const app2 = await createApp(cfg({}), dns);
  await app2.listen(0, "127.0.0.1"); bare = (await app2.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  closers.push(() => app.close(), () => app2.close());
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, o: { token?: string; webmail?: string; body?: unknown; at?: string } = {}) {
  const res = await fetch((o.at ?? base) + path, { method, headers: { "content-type": "application/json", ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.webmail ? { "x-webmail-session": o.webmail } : {}) }, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
async function drain() { await worker.tick(); await worker.tick(); }
async function linkFor(to: string, kind: string) {
  await drain();
  const m = [...inbox].reverse().find((x) => x.to === to && x.body.includes(`#${kind}=`));
  assert.ok(m, `a ${kind} link reached ${to}`);
  return decodeURIComponent(m.body.match(new RegExp(`#${kind}=([A-Za-z0-9_%-]+)`))![1]);
}
const links = (kind: string) => inbox.filter((x) => x.body.includes(`#${kind}=`)).length;
const ask = (address: string) => call("POST", "/webmail/password-reset", { body: { address } });
const reset = (token: string, password: string) => call("POST", "/webmail/password-reset/confirm", { body: { token, password } });
const mailbox = async () => (await db.query("SELECT * FROM mailboxes WHERE address = $1", [ANITA])).rows[0];
async function domain(token: string, org: string, name: string) {
  const d = (await call("POST", `/orgs/${org}/domains`, { token, body: { name } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token })).body.verified, true);
  return d.id as string;
}

test("setup: SampMail's own sender, an organisation and a mailbox made with a recovery email", async () => {
  const ops = (await call("POST", "/auth/register", { body: { email: "ops@sampmail.example", name: "Ops", password: "a long enough passphrase" } })).body.token;
  const opsOrg = (await call("POST", "/orgs", { token: ops, body: { name: "SampMail Ops", slug: "sampmail-ops" } })).body.id;
  await domain(ops, opsOrg, "sampmail.example");
  assert.equal((await call("POST", `/orgs/${opsOrg}/modules`, { token: ops, body: { slug: "system", name: "SampMail system", fromEmail: "no-reply@sampmail.example", fromName: "SampMail", hourlyLimit: 1000, dailyLimit: 10000 } })).status, 201);

  S.owner = (await call("POST", "/auth/register", { body: { email: "kunal@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  S.org = (await call("POST", "/orgs", { token: S.owner, body: { name: "Frequent Research" } })).body.id;
  S.domain = await domain(S.owner, S.org, "fr.example");
  const same = await call("POST", `/orgs/${S.org}/mailboxes`, { token: S.owner, body: { domainId: S.domain, localPart: "anita", name: "Anita", recoveryEmail: ANITA } });
  assert.equal(same.status, 400); assert.equal(same.body.fields[0].field, "recoveryEmail");
  const mb = await call("POST", `/orgs/${S.org}/mailboxes`, { token: S.owner, body: { domainId: S.domain, localPart: "anita", name: "Anita", password: FIRST, recoveryEmail: HOME } });
  assert.equal(mb.status, 201); assert.equal(mb.body.recovery_email, null);
  assert.equal(mb.body.recovery_pending, "a•••@personal.example", "the address is masked for administrators");
  S.mb = mb.body.id;
});

test("a recovery email counts only after its link is opened", async () => {
  assert.equal((await ask(ANITA)).status, 202);
  await drain(); assert.equal(links("mailbox-reset"), 0, "no reset link goes to an address nobody confirmed");
  const t = await linkFor(HOME, "mailbox-confirm");
  const ok = await call("POST", "/webmail/recovery-email/confirm", { body: { token: t } });
  assert.equal(ok.status, 200); assert.equal(ok.body.address, ANITA);
  assert.equal((await call("POST", "/webmail/recovery-email/confirm", { body: { token: t } })).status, 400, "the link works once");
  assert.equal((await mailbox()).recovery_email, HOME);
});

test("forgotten password: same answer for everyone, emailed link, new password, old sessions end", async () => {
  const known = await ask("Anita@FR.example"), unknown = await ask("nobody@fr.example");
  assert.deepEqual([known.status, known.body], [unknown.status, unknown.body]);
  const t = await linkFor(HOME, "mailbox-reset");
  assert.ok(!inbox.some((x) => x.to === ANITA && x.body.includes("#mailbox-reset=")), "no link goes to the locked mailbox");
  const weak = await reset(t, "short"); assert.equal(weak.status, 400); assert.equal(weak.body.fields[0].field, "password");
  await db.query("INSERT INTO webmail_sessions (mailbox_id, token_hash, secret_enc, expires_at) VALUES ($1, '\\x01', 'x', now() + interval '1 hour')", [S.mb]);
  assert.equal((await reset(t, "anita second passphrase")).status, 200);
  const m = await mailbox();
  assert.ok(verifySha512Crypt("anita second passphrase", m.password_hash)); assert.ok(!verifySha512Crypt(FIRST, m.password_hash));
  assert.equal((await db.query("SELECT count(*)::int AS n FROM webmail_sessions WHERE revoked_at IS NULL")).rows[0].n, 0);
  assert.equal((await reset(t, "anita third passphrase")).status, 400, "the link works once");
  await drain();
  for (const to of [HOME, ANITA]) assert.ok(inbox.some((x) => x.to === to && x.body.includes("password was changed")), `${to} is told`);
  const audit = (await call("GET", `/orgs/${S.org}/audit`, { token: S.owner })).body;
  const list = Array.isArray(audit) ? audit : audit.events;
  assert.ok(list.some((e: any) => e.action === "mailbox.password_reset" && e.detail.by === "recovery email"));
  assert.ok(!JSON.stringify(list).includes(HOME), "the audit log doesn't spell out the personal address");
});

test("a link stops working when the password, recovery email or mailbox changes, or time runs out", async () => {
  const fresh = async () => { await db.query("DELETE FROM mailbox_recovery_links WHERE kind = 'reset'"); inbox.length = 0; await ask(ANITA); return linkFor(HOME, "mailbox-reset"); };
  const path = `/orgs/${S.org}/mailboxes/${S.mb}`;
  let t = await fresh();
  await call("POST", `${path}/password`, { token: S.owner, body: {} });
  assert.equal((await reset(t, "anita fourth passphrase")).status, 400, "an administrator set a newer password");
  t = await fresh();
  await call("PATCH", path, { token: S.owner, body: { status: "suspended" } });
  assert.equal((await reset(t, "anita fourth passphrase")).status, 400, "suspended");
  await call("PATCH", path, { token: S.owner, body: { status: "active" } });
  t = await fresh();
  await db.query("UPDATE mailbox_recovery_links SET expires_at = now() - interval '1 second'");
  assert.equal((await reset(t, "anita fourth passphrase")).status, 400, "expired");
  t = await fresh();
  const gone = await call("DELETE", `${path}/recovery-email`, { token: S.owner });
  assert.equal(gone.body.recovery_email, null);
  assert.equal((await reset(t, "anita fourth passphrase")).status, 400, "recovery email removed");
  await drain(); assert.ok(inbox.some((x) => x.to === HOME && x.body.includes("no longer a recovery email")), "the old address is told");
});

test("at most three reset emails an hour; changing the address keeps the old one until the new one is confirmed", async () => {
  const path = `/orgs/${S.org}/mailboxes/${S.mb}/recovery-email`;
  await call("PUT", path, { token: S.owner, body: { email: HOME } });
  await call("POST", "/webmail/recovery-email/confirm", { body: { token: await linkFor(HOME, "mailbox-confirm") } });
  await db.query("DELETE FROM mailbox_recovery_links WHERE kind = 'reset'"); inbox.length = 0;
  for (let i = 0; i < 5; i++) assert.equal((await ask(ANITA)).status, 202);
  await drain(); await drain(); assert.equal(links("mailbox-reset"), 3);

  await call("PUT", path, { token: S.owner, body: { email: "new.home@personal.example" } });
  assert.equal((await mailbox()).recovery_email, HOME); inbox.length = 0;
  // Two links go out for two different new addresses: only the latest works.
  const first = await linkFor("new.home@personal.example", "mailbox-confirm");
  await call("PUT", path, { token: S.owner, body: { email: "other.home@personal.example" } });
  assert.equal((await call("POST", "/webmail/recovery-email/confirm", { body: { token: first } })).status, 400);
  assert.equal((await call("POST", "/webmail/recovery-email/confirm", { body: { token: await linkFor("other.home@personal.example", "mailbox-confirm") } })).status, 200);
  assert.equal((await mailbox()).recovery_email, "other.home@personal.example");
  await drain(); assert.ok(inbox.some((x) => x.to === HOME && x.body.includes("no longer a recovery email")));
});

test("refusals: an alias of the same mailbox, someone who can't manage mailboxes, a server without its own email", async () => {
  await call("POST", `/orgs/${S.org}/aliases`, { token: S.owner, body: { domainId: S.domain, localPart: "hr", destinations: [ANITA] } });
  const path = `/orgs/${S.org}/mailboxes/${S.mb}/recovery-email`;
  const alias = await call("PUT", path, { token: S.owner, body: { email: "hr@fr.example" } });
  assert.equal(alias.status, 400); assert.equal(alias.body.fields[0].field, "email");
  const stranger = (await call("POST", "/auth/register", { body: { email: "x@else.example", name: "X", password: "a long enough passphrase" } })).body.token;
  assert.ok([403, 404].includes((await call("PUT", path, { token: stranger, body: { email: "x@else.example" } })).status));
  assert.equal((await call("PUT", "/webmail/recovery-email", { body: { email: HOME, password: "x" } })).status, 401);
  const off = await call("POST", "/webmail/password-reset", { body: { address: ANITA }, at: bare });
  assert.equal(off.status, 503); assert.match(off.body.message, /administrator/);
});

test("My Email: add a recovery email with the mailbox password, reset, and open the mailbox with the new password", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  await call("POST", `/orgs/${S.org}/mailboxes`, { token: S.owner, body: { domainId: S.domain, localPart: "ravi", name: "Ravi", password: "ravi first passphrase" } });
  const login = (password: string) => call("POST", "/webmail/login", { body: { address: "ravi@fr.example", password } });
  const webmail = (await login("ravi first passphrase")).body.token;
  assert.deepEqual((await call("GET", "/webmail/recovery-email", { webmail })).body, { available: true, email: null, pending: null });
  const wrong = await call("PUT", "/webmail/recovery-email", { webmail, body: { email: "ravi@personal.example", password: "guess" } });
  assert.equal(wrong.status, 400); assert.equal(wrong.body.fields[0].field, "password");
  const set = await call("PUT", "/webmail/recovery-email", { webmail, body: { email: "Ravi@personal.example", password: "ravi first passphrase" } });
  assert.deepEqual(set.body, { available: true, email: null, pending: "ravi@personal.example" });
  await call("POST", "/webmail/recovery-email/confirm", { body: { token: await linkFor("ravi@personal.example", "mailbox-confirm") } });

  // Locked out by wrong guesses: a reset also lifts the lock.
  await Promise.all(Array.from({ length: 10 }, () => login("wrong guess")));
  assert.equal((await login("ravi first passphrase")).status, 429);
  await call("POST", "/webmail/password-reset", { body: { address: "ravi@fr.example" } });
  assert.equal((await reset(await linkFor("ravi@personal.example", "mailbox-reset"), "ravi second passphrase")).status, 200);
  assert.equal((await call("GET", "/webmail/me", { webmail })).status, 401, "the open session ended");
  assert.equal((await login("ravi first passphrase")).status, 401);
  const again = await login("ravi second passphrase"); assert.equal(again.status, 200);
  const removed = await call("POST", "/webmail/recovery-email/remove", { webmail: again.body.token, body: { password: "ravi second passphrase" } });
  assert.deepEqual(removed.body, { available: true, email: null, pending: null });
});
