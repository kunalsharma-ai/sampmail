/**
 * MTA-STS and TLS-RPT end to end: DNS records and checks for a domain, the policy served at
 * mta-sts.<domain>/.well-known/mta-sts.txt by Host header, the on-demand-TLS ask endpoint, changing the mode (new
 * policy id), and TLS reports posted as JSON and gzip, stored once, shown per domain and only to its organisation.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const config: Config = {
  databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [], relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com", "mx2.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com",
    mtaStsHost: "mta-sts.mail.example.com", tlsRptRua: "https://api.mail.example.com/v1/tls-reports" },
};
const dns = new FakeDns();
let base = "", root = "", close: () => Promise<void>, db: pg.Client;
const S: Record<string, any> = {};

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  root = (await app.getUrl()).replace("[::1]", "127.0.0.1");
  base = root + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
/** fetch() won't send a custom Host header, so the policy is fetched with node:http. */
const policy = (host: string) => new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
  const u = new URL(root);
  request({ host: u.hostname, port: u.port, path: "/.well-known/mta-sts.txt", headers: { host } }, (res) => {
    let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode!, type: String(res.headers["content-type"]), body: b }));
  }).on("error", reject).end();
});
const report = (domain: string, id: string, ok: number, bad: number) => ({
  "organization-name": "Example Mail Inc.", "date-range": { "start-datetime": "2026-12-08T00:00:00Z", "end-datetime": "2026-12-08T23:59:59Z" },
  "contact-info": "smtp-tls-reporting@example.net", "report-id": id,
  policies: [{
    policy: { "policy-type": "sts", "policy-string": ["version: STSv1", "mode: enforce", "mx: mx1.mail.example.com", "max_age: 604800"], "policy-domain": domain, "mx-host": ["mx1.mail.example.com"] },
    summary: { "total-successful-session-count": ok, "total-failure-session-count": bad },
    "failure-details": bad ? [{ "result-type": "certificate-expired", "sending-mta-ip": "198.51.100.7", "receiving-mx-hostname": "mx1.mail.example.com", "failed-session-count": bad }] : [],
  }, {
    policy: { "policy-type": "sts", "policy-domain": "unknown.example" }, summary: { "total-successful-session-count": 5, "total-failure-session-count": 0 },
  }],
});

test("a domain gets MTA-STS and TLS-RPT records, and checks warn until they're published", async () => {
  S.owner = (await call("POST", "/auth/register", undefined, { email: "owner@acme.example", name: "Owner", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "acme.example" })).body;
  S.domain = d.id;
  assert.equal(d.mtaSts.mode, "testing");
  const recs = d.records.filter((r: any) => r.purpose === "mta_sts" || r.purpose === "tls_rpt");
  assert.deepEqual(recs.map((r: any) => [r.type, r.host]), [["TXT", "_mta-sts.acme.example"], ["CNAME", "mta-sts.acme.example"], ["TXT", "_smtp._tls.acme.example"]]);
  assert.equal(recs[0].value, `v=STSv1; id=${d.mtaSts.id}`);
  assert.equal(recs[1].value, "mta-sts.mail.example.com");
  assert.equal(recs[2].value, "v=TLSRPTv1; rua=https://api.mail.example.com/v1/tls-reports");

  const own = d.records.find((r: any) => r.purpose === "ownership");
  dns.txt.set(own.host, [[own.value]]);
  let c = (await call("POST", `/orgs/${S.org}/domains/${S.domain}/check`, S.owner)).body;
  assert.equal(c.verified, true, "MTA-STS warnings don't block verification");
  assert.equal(c.lastCheck.find((x: any) => x.id === "mta_sts").status, "warn");
  assert.equal(c.lastCheck.find((x: any) => x.id === "tls_rpt").status, "warn");

  dns.txt.set("_mta-sts.acme.example", [[recs[0].value]]);
  dns.txt.set("_smtp._tls.acme.example", [["v=TLSRPTv1; ", "rua=https://api.mail.example.com/v1/tls-reports"]]);
  c = (await call("POST", `/orgs/${S.org}/domains/${S.domain}/check`, S.owner)).body;
  assert.equal(c.lastCheck.find((x: any) => x.id === "mta_sts").status, "pass");
  assert.equal(c.lastCheck.find((x: any) => x.id === "tls_rpt").status, "pass");
});

test("the policy is served for verified domains by host name; the ask endpoint agrees", async () => {
  const p = await policy("mta-sts.acme.example");
  assert.equal(p.status, 200);
  assert.match(p.type, /^text\/plain/);
  assert.equal(p.body, "version: STSv1\r\nmode: testing\r\nmx: mx1.mail.example.com\r\nmx: mx2.mail.example.com\r\nmax_age: 604800\r\n");
  assert.equal((await policy("mta-sts.acme.example:443")).status, 200);
  assert.equal((await policy("mta-sts.other.example")).status, 404);
  assert.equal((await policy("acme.example")).status, 404);
  assert.equal((await fetch(`${base}/mta-sts/ask?domain=mta-sts.acme.example`)).status, 200);
  assert.equal((await fetch(`${base}/mta-sts/ask?domain=mta-sts.evil.example`)).status, 404);
});

test("switching to enforce changes the policy and its id; only domain managers can", async () => {
  const before = (await call("GET", `/orgs/${S.org}/domains/${S.domain}`, S.owner)).body.mtaSts.id;
  const r = await call("PUT", `/orgs/${S.org}/domains/${S.domain}/mta-sts`, S.owner, { mode: "enforce", maxAge: 1209600 });
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, "enforce");
  assert.notEqual(r.body.id, before);
  assert.match(r.body.id, /^[A-Za-z0-9]{1,32}$/);
  assert.match((await policy("mta-sts.acme.example")).body, /mode: enforce\r\n.*max_age: 1209600/s);
  const d = (await call("GET", `/orgs/${S.org}/domains/${S.domain}`, S.owner)).body;
  assert.equal(d.records.find((x: any) => x.host === "_mta-sts.acme.example").value, `v=STSv1; id=${r.body.id}`);
  assert.equal((await call("PUT", `/orgs/${S.org}/domains/${S.domain}/mta-sts`, S.owner, { mode: "strict" })).status, 400);

  S.member = (await call("POST", "/auth/register", undefined, { email: "member@acme.example", name: "Member", password: "a long enough passphrase" })).body.token;
  assert.equal((await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "member@acme.example", role: "member" })).status, 201);
  assert.equal((await call("PUT", `/orgs/${S.org}/domains/${S.domain}/mta-sts`, S.member, { mode: "none" })).status, 403);
  const audit = await db.query("SELECT detail FROM audit_events WHERE action = 'domain.mta_sts_changed'");
  assert.equal(audit.rows.length, 1);
});

test("TLS reports arrive as JSON or gzip, are stored once, and show for the domain's organisation only", async () => {
  const post = (body: Buffer, type: string) => fetch(`${base}/tls-reports`, { method: "POST", headers: { "content-type": type }, body: new Uint8Array(body) });
  let r = await post(Buffer.from(JSON.stringify(report("acme.example", "2026-12-08T00:00:00Z_acme", 940, 6))), "application/tlsrpt+json");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, stored: 1 }, "the unknown domain's policy is ignored");
  r = await post(gzipSync(JSON.stringify(report("acme.example", "2026-12-08T00:00:00Z_acme", 940, 6))), "application/tlsrpt+gzip");
  assert.deepEqual(await r.json(), { ok: true, stored: 0 }, "the same report twice is stored once");
  r = await post(gzipSync(JSON.stringify(report("ACME.example.", "second", 60, 0))), "application/tlsrpt+gzip");
  assert.deepEqual(await r.json(), { ok: true, stored: 1 });
  assert.equal((await post(Buffer.from("{not json"), "application/tlsrpt+json")).status, 400);
  assert.equal((await post(Buffer.from(JSON.stringify({ hello: 1 })), "application/json")).status, 400);
  assert.equal((await post(Buffer.from([0x1f, 0x8b, 1, 2, 3]), "application/tlsrpt+gzip")).status, 400);

  const t = await call("GET", `/orgs/${S.org}/domains/${S.domain}/tls-reports`, S.member);
  assert.equal(t.status, 200);
  assert.deepEqual(t.body.totals, { success: 1000, failure: 6, reporters: 1 });
  assert.equal(t.body.reports.length, 2);
  const bad = t.body.reports.find((x: any) => x.failure_count === "6" || x.failure_count === 6);
  assert.equal(bad.failures[0]["result-type"], "certificate-expired");

  const other = (await call("POST", "/auth/register", undefined, { email: "x@other.example", name: "X", password: "a long enough passphrase" })).body.token;
  assert.equal((await call("GET", `/orgs/${S.org}/domains/${S.domain}/tls-reports`, other)).status, 404, "other organisations can't even see it");
});
