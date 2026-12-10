/**
 * Load test for the send API and the delivery worker. Sends TOTAL messages with CONCURRENCY requests in flight
 * through POST /v1/send, reports request latency (p50/p95/p99) and throughput, then (with DATABASE_URL) waits until
 * the worker has handed every message to the relay and reports delivery throughput. Exits 1 when a limit is broken.
 *   API_URL=… KEY=smk_… TOTAL=2000 CONCURRENCY=50 [DATABASE_URL=…] [MAX_P95_MS=500] [MAX_ERROR_RATE=0]
 *   [DELIVERY_TIMEOUT_S=300] node tools/load/send-load.mjs
 * Point it only at a test system: every request is a real message to <n>@TO_DOMAIN (default load-sink.example).
 */
import { createRequire } from "node:module";
import { resolve } from "node:path";
const API = (process.env.API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "") + "/v1";
const KEY = process.env.KEY ?? (() => { throw new Error("Set KEY to a module API key (tools/load/setup.mjs makes one)."); })();
const TOTAL = Number(process.env.TOTAL ?? 1000), CONC = Number(process.env.CONCURRENCY ?? 25);
const MAX_P95 = Number(process.env.MAX_P95_MS ?? 500), MAX_ERR = Number(process.env.MAX_ERROR_RATE ?? 0);
const TO = process.env.TO_DOMAIN ?? "load-sink.example", RUN = Date.now().toString(36);

const lat = [], errors = {}, ids = [];
let next = 0;
const t0 = performance.now();
async function one(i) {
  const s = performance.now();
  try {
    const r = await fetch(`${API}/send`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ to: `u${i}@${TO}`, template: "otp", vars: { code: String(100000 + (i % 900000)) }, idempotency_key: `load-${RUN}-${i}` }) });
    const body = await r.json().catch(() => ({}));
    if (r.status === 202) ids.push(body.id); else errors[r.status] = (errors[r.status] ?? 0) + 1;
  } catch (e) { errors[e.code ?? "network"] = (errors[e.code ?? "network"] ?? 0) + 1; }
  lat.push(performance.now() - s);
}
await Promise.all(Array.from({ length: CONC }, async () => { while (next < TOTAL) await one(next++); }));
const secs = (performance.now() - t0) / 1000;
lat.sort((a, b) => a - b);
const pct = (p) => Math.round(lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))]);
const failed = Object.values(errors).reduce((a, b) => a + b, 0);
const report = { requests: TOTAL, concurrency: CONC, accepted: ids.length, errors, seconds: +secs.toFixed(2), requestsPerSecond: +(TOTAL / secs).toFixed(1), latencyMs: { p50: pct(50), p95: pct(95), p99: pct(99), max: Math.round(lat.at(-1)) } };

if (process.env.DATABASE_URL && ids.length) {
  const pg = createRequire(resolve("services/core-api/package.json"))("pg");
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const d0 = performance.now(), limit = Number(process.env.DELIVERY_TIMEOUT_S ?? 300) * 1000;
  let done = 0, st = {};
  while (performance.now() - d0 < limit) {
    st = Object.fromEntries((await db.query("SELECT status, count(*)::int AS n FROM messages WHERE id = ANY($1) GROUP BY status", [ids])).rows.map((r) => [r.status, r.n]));
    done = (st.accepted ?? 0) + (st.failed ?? 0) + (st.expired ?? 0);
    if (done >= ids.length) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  await db.end();
  const ds = (performance.now() - d0) / 1000;
  report.delivery = { statuses: st, handedOver: st.accepted ?? 0, seconds: +ds.toFixed(1), messagesPerSecond: +((st.accepted ?? 0) / Math.max(ds, 0.001)).toFixed(1), finished: done >= ids.length };
}
console.log(JSON.stringify(report, null, 2));
const problems = [];
if (report.latencyMs.p95 > MAX_P95) problems.push(`p95 ${report.latencyMs.p95} ms > ${MAX_P95} ms`);
if (failed / TOTAL > MAX_ERR) problems.push(`${failed} of ${TOTAL} requests failed`);
if (report.delivery && !report.delivery.finished) problems.push("not every message was handed to the relay in time");
if (report.delivery && report.delivery.handedOver < ids.length) problems.push(`${ids.length - report.delivery.handedOver} messages weren't accepted by the relay`);
if (problems.length) { console.error("LOAD TEST FAILED: " + problems.join("; ")); process.exit(1); }
console.log("load test passed");
