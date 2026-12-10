/**
 * Prometheus metrics: off without METRICS_TOKEN, refused without the token, and with it a scrape shows requests
 * under their route pattern (never raw ids), the mail queue, relays, pools, servers and database connections.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { heartbeat } from "../../src/common/metrics.js";
import type { Config } from "../../src/config.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const TOKEN = "metrics-test-token-" + randomBytes(8).toString("hex");
const config = (metricsToken: string | null): Config => ({
  databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [], relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" }, metricsToken,
});
let on = "", off = "", closers: (() => Promise<void>)[] = [];

before(async () => {
  const db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;"); await db.end();
  await migrate(url);
  for (const [tok, set] of [[null, (u: string) => { off = u; }], [TOKEN, (u: string) => { on = u; }]] as const) {
    const app = await createApp(config(tok));
    await app.listen(0, "127.0.0.1");
    set((await app.getUrl()).replace("[::1]", "127.0.0.1"));
    closers.push(() => app.close());
  }
});
after(async () => { for (const c of closers) await c(); });

test("metrics are off without METRICS_TOKEN and need the token when on", async () => {
  assert.equal((await fetch(off + "/metrics")).status, 404);
  assert.equal((await fetch(on + "/metrics")).status, 401);
  assert.equal((await fetch(on + "/metrics", { headers: { authorization: "Bearer wrong-token-of-enough-length" } })).status, 401);
});

test("a scrape shows routes as patterns, the queue, relays, pools, servers, the database and worker heartbeats", async () => {
  const id = randomUUID();
  assert.equal((await fetch(`${on}/v1/orgs/${id}`)).status, 401);
  assert.equal((await fetch(`${on}/health`)).status, 200);
  heartbeat("delivery");
  const r = await fetch(on + "/metrics", { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /text\/plain/);
  const text = await r.text();
  assert.match(text, /sampmail_http_requests_total\{method="GET",route="\/v1\/orgs\/:orgId",status="401"\} 1/);
  assert.match(text, /sampmail_http_requests_total\{method="GET",route="\/health",status="200"\} 1/);
  assert.ok(!text.includes(id), "raw ids never become labels");
  for (const line of ["sampmail_mail_queue_due 0", "sampmail_mail_queue_lag_seconds 0", "sampmail_relays_down 0", 'sampmail_pool_ips{status="listed"} 0',
    'sampmail_mail_servers{status="failed"} 0', 'sampmail_messages_last_hour{status="bounced"} 0', "sampmail_webhooks_pending 0", 'sampmail_db_pool_connections{state="waiting"} 0']) {
    assert.ok(text.includes(line), `missing ${line}`);
  }
  assert.match(text, /sampmail_worker_last_run_timestamp_seconds\{worker="delivery"\} \d/);
  assert.match(text, /sampmail_process_resident_memory_bytes \d/);
  assert.match(text, /sampmail_http_request_duration_seconds_bucket\{le="0.1",method="GET",route="\/health"\} 1/);
});

test("the API describes itself at /v1/openapi.json", async () => {
  const r = await fetch(on + "/v1/openapi.json");
  assert.equal(r.status, 200);
  const doc = await r.json();
  assert.equal(doc.openapi, "3.1.0");
  assert.ok(doc.paths["/v1/send"].post.requestBody);
  assert.ok(doc.paths["/metrics"].get);
});
