/**
 * End-to-end module mailer: real API, real PostgreSQL, and a real SMTP server standing in for the
 * hosting team's Postfix relay. DKIM signatures are verified cryptographically against the published key.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { dkimVerify } from "mailauth";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const received: { to: string[]; raw: Buffer }[] = [];
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onRcptTo(addr, _s, cb) {
    if (addr.address.startsWith("nobody@")) { const e: any = new Error("5.1.1 <nobody@example.net>: Recipient address rejected: User unknown"); e.responseCode = 550; return cb(e); }
    if (addr.address.startsWith("busy@")) { const e: any = new Error("4.3.0 Try again later"); e.responseCode = 451; return cb(e); }
    cb();
  },
  onData(stream, session, cb) {
    const chunks: Buffer[] = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => { received.push({ to: session.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(chunks) }); cb(null, "2.0.0 Ok: queued as TEST123" as any); });
  },
});

const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, worker: DeliveryWorker;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const port = (smtp.server.address() as AddressInfo).port;
  const config: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port, tls: "none" },
  };
  db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(DeliveryWorker);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const S: Record<string, any> = {};
const OTP = { kind: "otp", subject: "Your code is {{code}}", html: "<p>Hi {{name}}, your code is <b>{{code}}</b>.</p>", text: "Hi {{name}}, your code is {{code}}." };

test("setup: admin, organisation and a verified sending domain", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "admin@fr.example", name: "Admin", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "myfrequentrewards.example" })).body;
  S.dkimTxt = d.records.find((r: any) => r.purpose === "dkim");
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin)).body.verified, true);
  await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "unverified.example" });
});

test("modules can only send from verified domains of their organisation", async () => {
  const base = { slug: "mfr", name: "MyFrequentRewards", fromName: "MyFrequentRewards", hourlyLimit: 1000, dailyLimit: 10000 };
  assert.equal((await call("POST", `/orgs/${S.org}/modules`, S.admin, { ...base, fromEmail: "x@other.example" })).body.error, "unknown_domain");
  assert.equal((await call("POST", `/orgs/${S.org}/modules`, S.admin, { ...base, fromEmail: "x@unverified.example" })).body.error, "domain_not_verified");
  assert.equal((await call("POST", `/orgs/${S.org}/modules`, S.admin, { ...base, fromEmail: "x@myfrequentrewards.example", hourlyLimit: 20000 })).status, 400);
  const m = await call("POST", `/orgs/${S.org}/modules`, S.admin, { ...base, fromEmail: "verify@myfrequentrewards.example" });
  assert.equal(m.status, 201); S.mod = m.body.id;
  assert.equal((await call("POST", `/orgs/${S.org}/modules`, S.admin, { ...base, fromEmail: "verify@myfrequentrewards.example" })).status, 409);
});

test("API keys are shown once, stored hashed, and can be limited by IP", async () => {
  const k = await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "MFR production" });
  assert.equal(k.status, 201); assert.match(k.body.key, /^smk_/); S.key = k.body.key;
  const listed = await call("GET", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin);
  assert.equal(JSON.stringify(listed.body).includes(S.key), false, "full key never listed");
  const ipKey = await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "Office only", allowedIps: ["10.0.0.0/8"] });
  S.ipKey = ipKey.body.key; S.ipKeyId = ipKey.body.id;
  assert.equal((await call("POST", "/send", S.ipKey, { to: "a@b.example", template: "otp", vars: {}, idempotency_key: "ip-test-0001" })).status, 403);
  assert.equal((await call("POST", "/send", "smk_forged", { to: "a@b.example", template: "otp", vars: {}, idempotency_key: "forged-0001" })).status, 401);
  assert.equal((await call("POST", "/send", S.admin, { to: "a@b.example", template: "otp", vars: {}, idempotency_key: "session-0001" })).status, 401, "user sessions can't call the send API");
});

test("templates: variables detected, OTP needs {{code}}, preview escapes HTML", async () => {
  assert.equal((await call("PUT", `/orgs/${S.org}/modules/${S.mod}/templates/otp`, S.admin, { ...OTP, subject: "Hello", html: "<p>Hi</p>", text: "Hi" })).status, 400);
  const t = await call("PUT", `/orgs/${S.org}/modules/${S.mod}/templates/otp`, S.admin, OTP);
  assert.equal(t.status, 200); assert.deepEqual(t.body.variables, ["code", "name"]);
  const p = await call("POST", `/orgs/${S.org}/modules/${S.mod}/templates/otp/preview`, S.admin, { vars: { code: "482913", name: "<script>x</script>" } });
  assert.match(p.body.html, /&lt;script&gt;/);
  assert.equal(p.body.subject, "Your code is 482913");
});

test("send: validation, idempotency, and DKIM-signed handoff to the relay", async () => {
  const missing = await call("POST", "/send", S.key, { to: "anita@example.net", template: "otp", vars: { code: "1" }, idempotency_key: "otp-anita-0001" });
  assert.equal(missing.status, 400); assert.equal(missing.body.error, "missing_variables");
  assert.equal((await call("POST", "/send", S.key, { to: "anita@example.net", template: "nope", vars: {}, idempotency_key: "otp-anita-0001" })).status, 404);

  const s1 = await call("POST", "/send", S.key, { to: "Anita@Example.net", template: "otp", vars: { code: "482913", name: "Anita" }, idempotency_key: "otp-anita-0001" });
  assert.equal(s1.status, 202); assert.equal(s1.body.status, "queued");
  const s2 = await call("POST", "/send", S.key, { to: "anita@example.net", template: "otp", vars: { code: "999999", name: "Anita" }, idempotency_key: "otp-anita-0001" });
  assert.equal(s2.body.id, s1.body.id); assert.equal(s2.body.duplicate, true, "a retry from the app doesn't send twice");

  assert.equal(await worker.tick(), 1);
  const st = await call("GET", `/messages/${s1.body.id}`, S.key);
  assert.equal(st.body.status, "accepted");
  assert.match(st.body.relay_response, /250/);
  assert.deepEqual(st.body.events.map((e: any) => e.type), ["queued", "accepted"]);

  assert.equal(received.length, 1);
  const raw = received[0].raw.toString();
  assert.deepEqual(received[0].to, ["anita@example.net"]);
  assert.match(raw, /^Subject: Your code is 482913/m);
  assert.match(raw, new RegExp(`^X-SampMail-Message-Id: ${s1.body.id}`, "im"));

  const v = await dkimVerify(received[0].raw, {
    resolver: async (name: string, type: string) => {
      if (type === "TXT" && name === S.dkimTxt.host) return [[S.dkimTxt.value]];
      const e: any = new Error("not found"); e.code = "ENOTFOUND"; throw e;
    },
  });
  assert.equal(v.results[0].status.result, "pass", JSON.stringify(v.results[0].status));
  assert.equal(v.results[0].signingDomain, "myfrequentrewards.example");
});

test("temporary rejection is retried later; permanent 'user unknown' fails and suppresses", async () => {
  const busy = await call("POST", "/send", S.key, { to: "busy@example.net", template: "otp", vars: { code: "1", name: "B" }, idempotency_key: "otp-busy-0001" });
  const nobody = await call("POST", "/send", S.key, { to: "nobody@example.net", template: "otp", vars: { code: "1", name: "N" }, idempotency_key: "otp-nobody-0001" });
  assert.equal(await worker.tick(), 2);
  const b = (await call("GET", `/messages/${busy.body.id}`, S.key)).body;
  assert.equal(b.status, "deferred"); assert.match(b.events.at(-1).detail, /Retrying in 1 minute/);
  const due = (await db.query("SELECT next_attempt_at > now() AS later FROM messages WHERE id = $1", [busy.body.id])).rows[0];
  assert.equal(due.later, true);
  assert.equal(await worker.tick(), 0, "not retried before its time");

  const n = (await call("GET", `/messages/${nobody.body.id}`, S.key)).body;
  assert.equal(n.status, "failed");
  const again = await call("POST", "/send", S.key, { to: "nobody@example.net", template: "otp", vars: { code: "2", name: "N" }, idempotency_key: "otp-nobody-0002" });
  assert.equal(again.body.status, "suppressed");
  const sup = await call("GET", `/orgs/${S.org}/suppressions`, S.admin);
  assert.deepEqual(sup.body.map((x: any) => [x.email, x.reason]), [["nobody@example.net", "hard_bounce"]]);
});

test("expired OTPs are dropped, never sent late", async () => {
  const s = await call("POST", "/send", S.key, { to: "late@example.net", template: "otp", vars: { code: "1", name: "L" }, idempotency_key: "otp-late-0001", expires_in: 30 });
  await db.query("UPDATE messages SET expires_at = now() - interval '1 second' WHERE id = $1", [s.body.id]);
  const before = received.length;
  await worker.tick();
  assert.equal((await call("GET", `/messages/${s.body.id}`, S.key)).body.status, "expired");
  assert.equal(received.length, before);
});

test("pausing a module holds its queue and refuses new sends; resuming releases it", async () => {
  const s = await call("POST", "/send", S.key, { to: "held@example.net", template: "otp", vars: { code: "1", name: "H" }, idempotency_key: "otp-held-0001" });
  assert.equal((await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { paused: true })).body.paused_at !== null, true);
  assert.equal((await call("POST", "/send", S.key, { to: "x@example.net", template: "otp", vars: { code: "1", name: "X" }, idempotency_key: "otp-x-00001" })).status, 503);
  await worker.tick();
  assert.equal((await call("GET", `/messages/${s.body.id}`, S.key)).body.status, "queued");
  await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { paused: false });
  await worker.tick();
  assert.equal((await call("GET", `/messages/${s.body.id}`, S.key)).body.status, "accepted");
});

test("hourly limits are enforced per module", async () => {
  const m = await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "t2o", name: "Turn2Opinion", fromEmail: "hello@myfrequentrewards.example", fromName: "Turn2Opinion", hourlyLimit: 2, dailyLimit: 100 });
  await call("PUT", `/orgs/${S.org}/modules/${m.body.id}/templates/otp`, S.admin, OTP);
  const key = (await call("POST", `/orgs/${S.org}/modules/${m.body.id}/keys`, S.admin, { name: "t2o" })).body.key;
  for (let i = 0; i < 2; i++) assert.equal((await call("POST", "/send", key, { to: `p${i}@example.net`, template: "otp", vars: { code: "1", name: "P" }, idempotency_key: `t2o-limit-${i}0000` })).status, 202);
  const over = await call("POST", "/send", key, { to: "p9@example.net", template: "otp", vars: { code: "1", name: "P" }, idempotency_key: "t2o-limit-90000" });
  assert.equal(over.status, 429); assert.match(over.body.message, /hourly limit of 2/);
  assert.equal((await call("GET", `/messages/${(await db.query("SELECT id FROM messages WHERE module_id = $1 LIMIT 1", [m.body.id])).rows[0].id}`, S.key)).status, 404, "a module can't read another module's messages");
});

test("revoked keys stop working immediately, and other organisations can't see modules", async () => {
  const keys = (await call("GET", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin)).body;
  const main = keys.find((k: any) => k.name === "MFR production");
  assert.ok(main.last_used_at, "last use is recorded");
  assert.equal((await call("DELETE", `/orgs/${S.org}/modules/${S.mod}/keys/${main.id}`, S.admin)).status, 200);
  assert.equal((await call("POST", "/send", S.key, { to: "a@example.net", template: "otp", vars: { code: "1", name: "A" }, idempotency_key: "after-revoke-01" })).status, 401);

  const other = (await call("POST", "/auth/register", undefined, { email: "other@else.example", name: "Other", password: "another long passphrase" })).body.token;
  assert.equal((await call("GET", `/orgs/${S.org}/modules`, other)).status, 404);
  const audit = (await call("GET", `/orgs/${S.org}/audit`, S.admin)).body.map((e: any) => e.action);
  for (const a of ["module.created", "api_key.created", "api_key.revoked", "template.saved", "module.paused", "module.resumed"]) assert.ok(audit.includes(a), a);
});
