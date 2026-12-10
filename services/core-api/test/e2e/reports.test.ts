/**
 * Delivery report end to end: a real send through the relay, plus recorded outcomes in PostgreSQL, read back through
 * the API. Checks totals, rates, warnings, time-zone days, domains, bounce reasons, sources, filters and access.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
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

const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false, onData(stream, _s, cb) { stream.resume(); stream.on("end", () => cb()); } });
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, delivery: DeliveryWorker;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 6), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  delivery = app.get(DeliveryWorker);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};

/** Records n messages with a status, as the delivery worker and bounce handling would have left them. */
async function record(n: number, status: string, opts: { module?: string; domain?: string; response?: string; ago?: string } = {}) {
  await db.query(
    `INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, relay_response, created_at)
     SELECT $1, $2, 'otp', 'p' || g || '-' || $3 || '@' || $4, 's', 'h', 't', gen_random_uuid()::text, $3, $5, now() - $6::interval
       FROM generate_series(1, $7) g`,
    [S.org, opts.module ?? S.mod, status, opts.domain ?? "gmail.com", opts.response ?? null, opts.ago ?? "1 hour", n]);
}

test("setup: organisation, two senders, one real send", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "kunal@fr.example", name: "Kunal", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "fr.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "otp", name: "OTP", fromEmail: "otp@fr.example", fromName: "MFR", hourlyLimit: 1000, dailyLimit: 10000 })).body.id;
  S.mod2 = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "news", name: "News", fromEmail: "news@fr.example", fromName: "MFR", hourlyLimit: 1000, dailyLimit: 10000 })).body.id;

  const empty = (await call("GET", `/orgs/${S.org}/reports/delivery`, S.admin)).body;
  assert.equal(empty.totals.made, 0); assert.equal(empty.rates.bounce, null); assert.equal(empty.enoughData, false); assert.deepEqual(empty.warnings, []);

  const key = (await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "k" })).body.key;
  const sent = await fetch(base + "/send", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ to: "real@yahoo.example", content: { subject: "Hello", html: "<p>Hi</p>" }, vars: {}, idempotency_key: "report-0001" }) });
  assert.equal(sent.status, 202, await sent.text());
  while (await delivery.tick());
  const r = (await call("GET", `/orgs/${S.org}/reports/delivery`, S.admin)).body;
  assert.equal(r.totals.accepted, 1, "the relay took the real send"); assert.equal(r.handedOver, 1);
  assert.deepEqual(r.byDomain.map((x: any) => [x.domain, x.handed_over]), [["yahoo.example", 1]]);
});

test("totals, rates and warnings from recorded outcomes", async () => {
  await record(180, "accepted");
  await record(8, "bounced", { domain: "old.example", response: "550 5.1.1 <x@old.example>: Recipient address rejected: User unknown" });
  await record(3, "failed", { domain: "old.example", response: "554 5.7.1 Service unavailable; client host blocked" });
  await record(1, "complained");
  await record(2, "queued");
  await record(4, "suppressed");
  const r = (await call("GET", `/orgs/${S.org}/reports/delivery?days=7`, S.admin)).body;
  assert.deepEqual(r.totals, { made: 199, accepted: 181, bounced: 8, complained: 1, failed: 3, waiting: 2, suppressed: 4, cancelled: 0 });
  assert.equal(r.handedOver, 190);
  assert.ok(Math.abs(r.rates.bounce - 11 / 193) < 1e-9, String(r.rates.bounce));
  assert.ok(Math.abs(r.rates.complaint - 1 / 190) < 1e-9);
  assert.equal(r.enoughData, true);
  assert.deepEqual(r.warnings.map((w: any) => w.level), ["danger", "danger"], "0.53% complaints and 5.7% bounces are both past the danger lines");
  assert.match(r.warnings[0].message, /0\.53%/);
  assert.deepEqual(r.reasons.map((x: any) => [x.code, x.n]), [["5.1.1", 8], ["5.7.1", 3]]);
  assert.match(r.reasons[0].example, /User unknown/);
  assert.equal(r.byDomain.find((x: any) => x.domain === "old.example").bounced, 8);
  assert.deepEqual(r.sources, [{ source: "transactional", n: 199 }]);
});

test("days, time zone, sender filter", async () => {
  await record(5, "accepted", { ago: "20 days" });
  await record(7, "accepted", { module: S.mod2 });
  assert.equal((await call("GET", `/orgs/${S.org}/reports/delivery?days=7`, S.admin)).body.totals.made, 206);
  assert.equal((await call("GET", `/orgs/${S.org}/reports/delivery?days=30`, S.admin)).body.totals.made, 211);
  const only2 = (await call("GET", `/orgs/${S.org}/reports/delivery?moduleId=${S.mod2}`, S.admin)).body;
  assert.equal(only2.totals.made, 7); assert.equal(only2.enoughData, false); assert.deepEqual(only2.warnings, []);

  // A message sent at 20:00 UTC falls on the next day in India.
  await db.query("UPDATE messages SET created_at = date_trunc('day', now() - interval '3 days') + interval '20 hours' WHERE module_id = $1", [S.mod2]);
  const utc = (await call("GET", `/orgs/${S.org}/reports/delivery?moduleId=${S.mod2}&tz=UTC`, S.admin)).body.daily;
  const ist = (await call("GET", `/orgs/${S.org}/reports/delivery?moduleId=${S.mod2}&tz=Asia/Kolkata`, S.admin)).body.daily;
  assert.equal(utc.length, 1); assert.equal(ist.length, 1);
  assert.equal(new Date(ist[0].day).getTime() - new Date(utc[0].day).getTime(), 86_400_000);
  assert.equal(ist[0].handed_over, 7);

  assert.equal((await call("GET", `/orgs/${S.org}/reports/delivery?days=0`, S.admin)).status, 400);
  assert.equal((await call("GET", `/orgs/${S.org}/reports/delivery?days=366`, S.admin)).status, 400);
  assert.equal((await call("GET", `/orgs/${S.org}/reports/delivery?tz=Mars/Base`, S.admin)).status, 400);
});

test("only members can read the report", async () => {
  const other = (await call("POST", "/auth/register", undefined, { email: "x@other.example", name: "X", password: "a long enough passphrase" })).body.token;
  assert.ok([403, 404].includes((await call("GET", `/orgs/${S.org}/reports/delivery`, other)).status));
  assert.equal((await call("GET", `/orgs/${S.org}/reports/delivery`)).status, 401);
});
