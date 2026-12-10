/**
 * Confidential messages end to end: sent from webmail through a real SMTP server, the code emailed through the system
 * module, the portal opened with the link from the delivered email, replies put in the sender's inbox in a real
 * Dovecot (master user), revoke and expiry. Skipped where Dovecot isn't installed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { ImapFlow } from "imapflow";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import { ConfidentialService } from "../../src/security/portal.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
const MASTER = { user: "sampmail-bg", password: randomBytes(12).toString("hex") };
const qp = (s: string) => s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const inbox: { from: string; to: string; body: string }[] = [];
const smtp = new SMTPServer({
  authOptional: true, allowInsecureAuth: true, disabledCommands: ["STARTTLS"], logger: false,
  onAuth(auth, _s, cb) { cb(null, { user: auth.username }); },
  onData(stream, s, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { for (const r of s.envelope.rcptTo) inbox.push({ from: (s.envelope.mailFrom as { address: string }).address, to: r.address, body: qp(Buffer.concat(c).toString()) }); cb(); }); },
});
let base = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null, worker: DeliveryWorker, svc: ConfidentialService;
const closers: (() => Promise<void>)[] = [];
const skip = !hasDovecot && "Dovecot not installed";

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const port = (smtp.server.address() as AddressInfo).port;
  if (hasDovecot) dovecot = await startDovecot(url, { master: MASTER });
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port, tls: "none" }, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    systemMail: { orgSlug: "sampmail-ops", moduleSlug: "system" }, webAppUrl: "https://app.sampmail.example",
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port, tls: "none" }, rejectUnauthorized: true, master: { ...MASTER, separator: "*" } },
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app.close());
  worker = app.get(DeliveryWorker); svc = app.get(ConfidentialService);
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; portal?: string; body?: unknown; raw?: boolean } = {}) {
  const res = await fetch(base + path, {
    method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}), ...(opts.portal ? { "x-portal-session": opts.portal } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  if (opts.raw) return { status: res.status, body: Buffer.from(await res.arrayBuffer()) as any, headers: res.headers };
  return { status: res.status, body: await res.json().catch(() => null) as any, headers: res.headers };
}
const DOMAIN = "frequentresearch.example", ANITA = `anita@${DOMAIN}`, PASS = "a mailbox passphrase";
const S: Record<string, any> = {};
const tokenIn = (to: string) => { const m = [...inbox].reverse().find((x) => x.to === to && /#secure=/.test(x.body)); return m ? /#secure=(smc_[A-Za-z0-9_-]+)/.exec(m.body)![1] : null; };

test("set up: system module for codes, organisation and Anita's mailbox", { skip }, async () => {
  const reg = async (email: string) => (await call("POST", "/auth/register", { body: { email, name: "X", password: "a long enough passphrase" } })).body.token;
  const domain = async (tok: string, org: string, name: string) => {
    const d = (await call("POST", `/orgs/${org}/domains`, { token: tok, body: { name } })).body;
    for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
    await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token: tok }); return d.id;
  };
  const ops = await reg("ops@sampmail.example");
  const opsOrg = (await call("POST", "/orgs", { token: ops, body: { name: "SampMail Ops", slug: "sampmail-ops" } })).body.id;
  await domain(ops, opsOrg, "sampmail.example");
  assert.equal((await call("POST", `/orgs/${opsOrg}/modules`, { token: ops, body: { slug: "system", name: "SampMail system", fromEmail: "no-reply@sampmail.example", fromName: "SampMail", hourlyLimit: 1000, dailyLimit: 10000 } })).status, 201);
  S.owner = await reg("owner@fr.example");
  S.org = (await call("POST", "/orgs", { token: S.owner, body: { name: "Frequent Research" } })).body.id;
  const d = await domain(S.owner, S.org, DOMAIN);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, { token: S.owner, body: { domainId: d, localPart: "anita", name: "Anita Rao", password: PASS } })).status, 201);
  S.wm = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
});

test("send: content stays on SampMail, encrypted; each recipient gets their own link; a record goes to Sent", { skip }, async () => {
  const file = Buffer.from("%PDF-1.4 salary data").toString("base64");
  const r = await call("POST", "/webmail/confidential", { webmail: S.wm, body: {
    to: ["meena@client.example"], cc: ["ravi@client.example"], subject: "Salary revision 2026", text: "Meena, the new figures: 18.5 LPA from April.",
    attachments: [{ filename: "revision.pdf", contentType: "application/pdf", content: file }], expiresDays: 7, verify: "email_code",
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.sent.sort(), ["meena@client.example", "ravi@client.example"]); assert.equal(r.body.savedToSent, true);
  S.id = r.body.id;
  const notice = inbox.find((x) => x.to === "meena@client.example")!;
  assert.equal(notice.from, ANITA, "the notice is sent from Anita's own mailbox");
  assert.match(notice.body, /Anita Rao sent you a confidential message/);
  assert.doesNotMatch(notice.body, /18\.5 LPA|Salary revision/, "neither the content nor the subject is in the email");
  S.meena = tokenIn("meena@client.example"); S.ravi = tokenIn("ravi@client.example");
  assert.ok(S.meena && S.ravi && S.meena !== S.ravi);
  const row = (await db.query("SELECT content FROM confidential_messages WHERE id = $1", [S.id])).rows[0];
  assert.ok(!row.content.toString("latin1").includes("18.5 LPA"), "stored encrypted");
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect(); const st = await c.status("Sent", { messages: true }); await c.logout();
  assert.equal(st && st.messages, 1);
});

test("portal: a code to that address opens it; wrong codes count down and lock; downloads and the log", { skip }, async () => {
  const s = await call("POST", "/portal/start", { body: { token: S.meena } });
  assert.equal(s.body.state, "ready"); assert.equal(s.body.verify, "email_code"); assert.equal(s.body.senderName, "Anita Rao");
  assert.equal(s.body.to, "me•••@client.example"); assert.equal(s.body.subject, undefined, "nothing about the message before verifying");
  assert.equal((await call("POST", "/portal/verify", { body: { token: S.meena, code: "000000" } })).body.error, "wrong_code");
  assert.equal((await call("POST", "/portal/code", { body: { token: S.meena } })).status, 200);
  assert.equal((await call("POST", "/portal/code", { body: { token: S.meena } })).body.error, "too_soon");
  await worker.tick();
  const mail = [...inbox].reverse().find((x) => x.to === "meena@client.example" && /Your code is/.test(x.body))!;
  const code = /Your code is (\d{6})/.exec(mail.body)![1];
  assert.equal((await call("GET", "/portal/message", { portal: "smp_" + "x".repeat(43) })).status, 401);
  const v = await call("POST", "/portal/verify", { body: { token: S.meena, code } });
  assert.equal(v.status, 200, JSON.stringify(v.body)); S.session = v.body.session;
  assert.equal((await call("POST", "/portal/verify", { body: { token: S.meena, code } })).body.error, "wrong_code", "codes work once");
  const m = await call("GET", "/portal/message", { portal: S.session });
  assert.equal(m.body.subject, "Salary revision 2026"); assert.match(m.body.text, /18\.5 LPA/); assert.equal(m.body.attachments[0].filename, "revision.pdf");
  const f = await call("GET", "/portal/attachments/0", { portal: S.session, raw: true });
  assert.equal(f.status, 200); assert.equal(f.body.toString(), "%PDF-1.4 salary data");
  assert.match(f.headers.get("content-disposition")!, /revision\.pdf/);
  // Ravi guesses: locked after five wrong tries, until Anita unlocks it.
  for (let i = 0; i < 5; i++) await call("POST", "/portal/verify", { body: { token: S.ravi, code: String(100000 + i) } });
  assert.equal((await call("POST", "/portal/verify", { body: { token: S.ravi, code: "123456" } })).body.error, "locked");
  const d = (await call("GET", `/webmail/confidential/${S.id}`, { webmail: S.wm })).body;
  const ravi = d.recipients.find((r: any) => r.address === "ravi@client.example");
  assert.equal(ravi.locked, true);
  assert.equal(d.recipients.find((r: any) => r.address === "meena@client.example").opens, 1);
  assert.ok(d.events.some((e: any) => e.action === "opened" && e.address === "meena@client.example"));
  assert.ok(d.events.some((e: any) => e.action === "downloaded:revision.pdf"));
  assert.equal((await call("POST", `/webmail/confidential/${S.id}/recipients/${ravi.id}/unlock`, { webmail: S.wm })).status, 200);
  assert.equal((await call("POST", "/portal/start", { body: { token: S.ravi } })).body.state, "ready");
});

test("reply: lands in Anita's inbox and in her view of the message", { skip }, async () => {
  const r = await call("POST", "/portal/reply", { portal: S.session, body: { text: "Thanks Anita, received. Can we talk Monday?" } });
  assert.equal(r.status, 200); assert.equal(r.body.delivered, true);
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect(); const lock = await c.getMailboxLock("INBOX"); let subject = "";
  try { for await (const m of c.fetch("1:*", { envelope: true })) subject = m.envelope?.subject ?? ""; } finally { lock.release(); await c.logout(); }
  assert.equal(subject, "Re: Salary revision 2026 [Confidential reply]");
  const d = (await call("GET", `/webmail/confidential/${S.id}`, { webmail: S.wm })).body;
  assert.equal(d.replies[0].text, "Thanks Anita, received. Can we talk Monday?"); assert.equal(d.replies[0].from, "meena@client.example");
  assert.equal((await call("GET", "/portal/message", { portal: S.session })).body.replies.length, 1);
});

test("revoke stops reading at once; a passcode message; expiry erases the content", { skip }, async () => {
  assert.equal((await call("POST", `/webmail/confidential/${S.id}/revoke`, { webmail: S.wm })).status, 200);
  assert.equal((await call("GET", "/portal/message", { portal: S.session })).status, 401);
  const st = (await call("POST", "/portal/start", { body: { token: S.meena } })).body;
  assert.equal(st.state, "revoked"); assert.match(st.message, /Anita Rao has withdrawn this message/);

  const p = await call("POST", "/webmail/confidential", { webmail: S.wm, body: { to: ["auditor@ca.example"], subject: "Bank statements", text: "Attached as agreed.", verify: "passcode", passcode: "tulip-42-river", allowReply: false, expiresDays: 1 } });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const tok = tokenIn("auditor@ca.example")!;
  assert.equal((await call("POST", "/portal/code", { body: { token: tok } })).body.error, "no_code");
  assert.equal((await call("POST", "/portal/verify", { body: { token: tok, code: "tulip" } })).status, 401);
  const v = await call("POST", "/portal/verify", { body: { token: tok, code: "tulip-42-river" } });
  assert.equal(v.status, 200);
  assert.equal((await call("POST", "/portal/reply", { portal: v.body.session, body: { text: "hi" } })).body.error, "no_reply");
  await db.query("UPDATE confidential_messages SET expires_at = now() - interval '1 minute' WHERE id = $1", [p.body.id]);
  assert.equal(await svc.eraseExpired(), 1);
  assert.equal((await db.query("SELECT content FROM confidential_messages WHERE id = $1", [p.body.id])).rows[0].content, null);
  assert.equal((await call("POST", "/portal/start", { body: { token: tok } })).body.state, "expired");
  const list = (await call("GET", "/webmail/confidential", { webmail: S.wm })).body;
  assert.deepEqual(list.map((x: any) => x.state), ["erased", "revoked"]);
  const bad = await call("POST", "/webmail/confidential", { webmail: S.wm, body: { to: ["x@y.example"], verify: "passcode" } });
  assert.equal(bad.status, 400); assert.equal(bad.body.fields[0].field, "passcode");
});
