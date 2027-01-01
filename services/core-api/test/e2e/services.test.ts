/**
 * Super Admin → Services: webmail, SampMail's own email and the spam checker are set while the server runs, replace the
 * environment variables, survive a restart, reach other servers, and keep their secrets sealed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Server } from "node:net";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { BackupService } from "../../src/security/backups.js";
import { ServiceSettings } from "../../src/platform/services.js";
import { CONFIG, type Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const PATH = "/platform/services", SECRET = "master-pass-for-tests";
let db: pg.Client, app: Awaited<ReturnType<typeof createApp>>, base = "", imap: Server, smtp: Server;
const config = (): Config => ({
  databaseUrl: url, secretKey: Buffer.alloc(32, 7), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
  mail: { spfInclude: "a:mail.example.com", mxHosts: ["mail.example.com"] },
  relay: { host: "mail.example.com", port: 465, tls: "require" }, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  webAppUrl: "https://app.sampmail.example", platformAdmins: ["ops@sampmail.example"], backup: { dir: "/tmp/sampmail-services-test" },
  rspamd: { url: "http://from-env:11334", password: "env-password" },
});
async function start(over: Partial<Config> = {}) {
  app = await createApp({ ...config(), ...over }, new FakeDns());
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
}
const greeter = async (text: string) => { const s = createServer((c) => { c.on("error", () => {}); c.write(text); }); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); return s; };
const port = (s: Server) => (s.address() as AddressInfo).port;

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  imap = await greeter("* OK ready\r\n"); smtp = await greeter("220 ready\r\n");
  await start();
});
after(async () => { await app?.close(); await db?.end(); imap?.close(); smtp?.close(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}
const S: Record<string, any> = {};
const webmail = (over = {}) => ({
  imap: { host: "127.0.0.1", port: port(imap), tls: "none" }, smtp: { host: "127.0.0.1", port: port(smtp), tls: "none" }, sieve: null,
  maxAttachmentMb: 10, master: { user: "backup", separator: "%", password: SECRET }, appImapHost: "mail.example.com", appSmtpHost: "mail.example.com", ...over,
});

test("only the platform's infrastructure team, with MFA", async () => {
  const reg = async (email: string) => (await call("POST", "/auth/register", undefined, { email, name: "Someone", password: "a long enough passphrase" })).body.token;
  S.owner = await reg("kunal@acme.example"); S.ops = await reg("ops@sampmail.example");
  assert.equal((await call("GET", PATH, S.owner)).status, 403);
  assert.equal((await call("GET", PATH, S.ops)).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  const v = await call("GET", PATH, S.ops);
  assert.equal(v.status, 200, v.text);
  assert.equal(v.body.webmail, null); assert.equal(v.body.suggestedHost, "mail.example.com");
  assert.deepEqual(v.body.spamChecker, { url: "http://from-env:11334", passwordSet: true }, "the environment variables apply until something is saved");
  assert.ok(!v.text.includes("env-password")); assert.deepEqual(v.body.savedHere, []);
});

test("webmail starts without a restart, and its password stays sealed", async () => {
  assert.equal((await call("GET", "/meta")).body.webmail, false);
  assert.equal((await call("POST", "/webmail/login", undefined, { address: "a@b.example", password: "x" })).body.error, "webmail_unavailable");
  assert.equal((await call("PUT", `${PATH}/webmail`, S.ops, { webmail: webmail({ imap: { host: "bad host", port: 993, tls: "tls" } }) })).status, 400);
  assert.equal((await call("PUT", `${PATH}/webmail`, S.ops, { webmail: webmail({ master: { user: "backup", separator: "%" } }) })).status, 400, "a new background user needs its password");
  const saved = await call("PUT", `${PATH}/webmail`, S.ops, { webmail: webmail() });
  assert.equal(saved.status, 200, saved.text);
  assert.ok(!saved.text.includes(SECRET)); assert.deepEqual(saved.body.webmail.master, { user: "backup", separator: "%" });
  const meta = (await call("GET", "/meta")).body;
  assert.equal(meta.webmail, true); assert.equal(meta.webmailImport, true); assert.equal(meta.webmailAttachmentLimit, 10 * 1048576); 
  const shown = { imapHost: "mail.example.com", imapPort: 993, smtpHost: "mail.example.com", smtpPort: 587, smtpTls: "starttls" };
  assert.deepEqual(meta.mailboxes, shown, "the usual ports unless others are saved");
  const other = await call("PUT", `${PATH}/webmail`, S.ops, { webmail: webmail({ appImapPort: 1993, appSmtpPort: 1465, appSmtpTls: "tls" }) });
  assert.equal(other.status, 200, other.text); assert.equal(other.body.webmail.appImapPort, 1993);
  assert.deepEqual((await call("GET", "/meta")).body.mailboxes, { ...shown, imapPort: 1993, smtpPort: 1465, smtpTls: "tls" });
  // Saved before ports could be chosen.
  await db.query("UPDATE platform_settings SET value = value - 'appImapPort' - 'appSmtpPort' - 'appSmtpTls' WHERE key = 'webmail'");
  await (app.get(ServiceSettings) as unknown as { load(): Promise<void> }).load();
  assert.deepEqual((await call("GET", "/meta")).body.mailboxes, shown);
  assert.equal((await call("PUT", `${PATH}/webmail`, S.ops, { webmail: webmail({ appSmtpPort: 70000 }) })).status, 400);
  assert.equal(app.get(BackupService).available, true, "backups can start too");
  const stored = JSON.stringify((await db.query("SELECT * FROM platform_settings")).rows) + JSON.stringify((await db.query("SELECT detail FROM audit_events WHERE action = 'platform.service_saved'")).rows);
  assert.ok(!stored.includes(SECRET)); assert.match(stored, /v1\./);
  // Larger bodies are let through as soon as webmail is on: refused for what's missing, not for the size.
  assert.equal((await call("POST", "/webmail/send", undefined, { text: "x".repeat(9_000_000) })).status, 400);
});

test("SampMail's own mail server takes over from a server saved before it, until another one is chosen", async () => {
  assert.equal((await call("PUT", `${PATH}/webmail/own-server`, S.ops)).body.error, "no_own_server");
  assert.equal((await call("GET", PATH, S.ops)).body.ownServer, null);
  // As after an update: the earlier setting has no choice in it.
  await db.query("UPDATE platform_settings SET value = value - 'choice' WHERE key = 'webmail'");
  await app.close();
  const own = {
    ownMail: { dir: "/tmp/sampmail-no-status" }, mailClient: { imapHost: "app.sampmail.example", imapPort: 1993, smtpHost: "app.sampmail.example", smtpPort: 1465, smtpTls: "tls" as const },
    webmail: { imap: { host: "samp-email-mail", port: 993, tls: "tls" as const }, smtp: { host: "samp-email-mail", port: 465, tls: "tls" as const }, rejectUnauthorized: false, master: { user: "bg", password: "own-master", separator: "*" } },
  };
  await start(own);
  const v = (await call("GET", PATH, S.ops)).body;
  assert.equal(v.webmail.imap.host, "samp-email-mail"); assert.equal(v.ownServer.inUse, true); assert.equal(v.ownServer.status, null);
  assert.deepEqual((await call("GET", "/meta")).body.mailboxes, own.mailClient);
  const other = (await call("PUT", `${PATH}/webmail`, S.ops, { webmail: webmail() })).body;
  assert.equal(other.webmail.imap.host, "127.0.0.1"); assert.equal(other.ownServer.inUse, false);
  await app.close(); await start(own);
  assert.equal((await call("GET", PATH, S.ops)).body.ownServer.inUse, false, "a choice made since then stays");
  assert.equal((await call("PUT", `${PATH}/webmail`, S.ops, { webmail: null })).body.webmail, null, "off stays off");
  const back = await call("PUT", `${PATH}/webmail/own-server`, S.ops);
  assert.equal(back.body.ownServer.inUse, true, back.text); assert.ok(!back.text.includes("own-master"));
  await app.close(); await start();
  assert.equal((await call("PUT", `${PATH}/webmail`, S.ops, { webmail: webmail() })).status, 200);
});

test("the check says which server doesn't answer", async () => {
  const ok = (await call("POST", `${PATH}/webmail/check`, S.ops)).body;
  assert.deepEqual(ok.map((x: any) => x.ok), [true, true], JSON.stringify(ok));
  const swapped = webmail({ imap: { host: "127.0.0.1", port: port(smtp), tls: "none" }, smtp: { host: "127.0.0.1", port: 1, tls: "none" }, master: { user: "backup", separator: "%" } });
  assert.equal((await call("PUT", `${PATH}/webmail`, S.ops, { webmail: swapped })).status, 200, "the same user on the same host keeps the password");
  const bad = (await call("POST", `${PATH}/webmail/check`, S.ops)).body;
  assert.match(bad[0].problem, /isn't the right kind/); assert.match(bad[1].problem, /ECONNREFUSED/);
  assert.equal(app.get<Config>(CONFIG).webmail!.master!.password, SECRET);
  const moved = webmail({ imap: { host: "elsewhere.example", port: 993, tls: "tls" }, master: { user: "backup", separator: "%" } });
  assert.equal((await call("PUT", `${PATH}/webmail`, S.ops, { webmail: moved })).status, 400, "the saved password is never sent to another server");
});

test("SampMail's own email goes through a sender that exists", async () => {
  const org = (await call("POST", "/orgs", S.owner, { name: "Acme" })).body;
  const d = (await call("POST", `/orgs/${org.id}/domains`, S.owner, { name: "acme.example" })).body;
  await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.id]);
  const m = await call("POST", `/orgs/${org.id}/modules`, S.owner, { slug: "system", name: "System", fromEmail: "no-reply@acme.example", fromName: "SampMail", hourlyLimit: 100, dailyLimit: 1000 });
  assert.equal(m.status, 201, m.text);
  const [sender] = (await call("GET", PATH, S.ops)).body.modules;
  assert.equal(sender.from_email, "no-reply@acme.example");
  assert.equal((await call("PUT", `${PATH}/system-mail`, S.ops, { systemMail: { orgSlug: sender.org_slug, moduleSlug: "missing" } })).status, 400);
  assert.equal((await call("GET", "/meta")).body.passwordResetByEmail, false);
  const saved = await call("PUT", `${PATH}/system-mail`, S.ops, { systemMail: { orgSlug: sender.org_slug, moduleSlug: sender.module_slug } });
  assert.equal(saved.body.passwordResetReady, true, saved.text);
  assert.equal((await call("GET", "/meta")).body.passwordResetByEmail, true);
});

test("saved settings survive a restart, and switched off stays off", async () => {
  assert.equal((await call("PUT", `${PATH}/spam-checker`, S.ops, { spamChecker: null })).body.spamChecker, null);
  await app.close(); await start();
  const v = (await call("GET", PATH, S.ops)).body;
  assert.equal(v.spamChecker, null, "the environment variable doesn't bring it back");
  assert.equal(v.webmail.maxAttachmentMb, 10); assert.equal(v.systemMail.moduleSlug, "system");
  assert.deepEqual([...v.savedHere].sort(), ["spam_checker", "system_mail", "webmail"]);
  assert.equal(app.get<Config>(CONFIG).webmail!.master!.password, SECRET);
  assert.equal((await call("PUT", `${PATH}/webmail`, S.ops, { webmail: null })).body.webmail, null);
  assert.equal((await call("GET", "/meta")).body.webmail, false);
});
