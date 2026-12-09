/**
 * Two API servers on one database, as in a multi-server deployment behind a load balancer: background work is shared
 * without doubles (each email goes out once, even with both delivery workers racing), and with REDIS_URL the sign-in
 * lock counts wrong passwords across both servers. Without TEST_REDIS_URL the Redis parts are skipped.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import { RedisThrottle } from "../../src/common/throttle.js";
import { Redis } from "ioredis";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const redisUrl = process.env.TEST_REDIS_URL;
const received: string[] = [];
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, _s, cb) {
    let raw = ""; stream.on("data", (c) => (raw += c));
    stream.on("end", () => { received.push(/^Subject: (.*)$/m.exec(raw)?.[1] ?? "?"); cb(); });
  },
});
type Node = { base: string; close: () => Promise<void>; worker: DeliveryWorker };
const nodes: Node[] = [];
let db: pg.Client;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  // A throwaway Redis, like the database: emptied first.
  if (redisUrl) { const r = new Redis(redisUrl); await r.flushdb(); r.disconnect(); }
  for (let i = 0; i < 2; i++) {
    const config: Config = {
      databaseUrl: url, secretKey: Buffer.alloc(32, 5), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
      mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
      relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
      bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, redisUrl: redisUrl ?? null,
    };
    const app = await createApp(config, new FakeDns());
    await app.listen(0, "127.0.0.1");
    nodes.push({ base: (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1", close: () => app.close(), worker: app.get(DeliveryWorker) });
  }
});
after(async () => { for (const n of nodes) await n.close(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(node: number, method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(nodes[node].base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

test("health shows which throttle store each server uses", async () => {
  const h = await (await fetch(nodes[0].base.replace("/v1", "/health"))).json();
  assert.equal(h.throttle, redisUrl ? "redis" : "memory");
  if (redisUrl) assert.equal(h.redis, "ok");
});

test("both servers' delivery workers share the queue: every email goes out exactly once", async () => {
  const admin = (await call(0, "POST", "/auth/register", undefined, { email: "ops@acme.example", name: "Ops", password: "a long enough passphrase" })).body.token;
  const org = (await call(1, "POST", "/orgs", admin, { name: "Acme" })).body.id;
  await call(0, "POST", `/orgs/${org}/domains`, admin, { name: "acme.example" });
  await db.query("UPDATE domains SET verified_at = now()");
  const mod = (await call(1, "POST", `/orgs/${org}/modules`, admin, { slug: "app", name: "App", fromName: "Acme", fromEmail: "hello@acme.example", hourlyLimit: 1000, dailyLimit: 10000 })).body.id;
  const key = (await call(0, "POST", `/orgs/${org}/modules/${mod}/keys`, admin, { name: "app" })).body.key;
  const N = 60;
  const sent = await Promise.all(Array.from({ length: N }, (_, i) => call(i % 2, "POST", "/send", key, { to: `p${i}@people.example`, content: { subject: `Message ${i}`, html: `<p>${i}</p>` }, vars: {}, idempotency_key: `multi-node-${i}` })));
  assert.ok(sent.every((s) => s.status === 202), JSON.stringify(sent.find((s) => s.status !== 202)));
  // Both workers take small batches at the same moment, over and over, until the queue is empty.
  for (let round = 0; round < 40 && received.length < N; round++) await Promise.all(nodes.map((n) => n.worker.tick(4)));
  assert.equal(received.length, N, "each message delivered once");
  assert.equal(new Set(received).size, N, "no message delivered twice");
  const st = (await db.query("SELECT status, count(*)::int AS n FROM messages GROUP BY status")).rows;
  assert.deepEqual(st, [{ status: "accepted", n: N }], "all handed to the relay");
});

test("with Redis, wrong passwords on either server count towards one lock", { skip: !redisUrl && "set TEST_REDIS_URL to test the shared lock" }, async () => {
  await call(0, "POST", "/auth/register", undefined, { email: "shared@acme.example", name: "Shared", password: "a long enough passphrase" });
  for (let i = 0; i < 10; i++) assert.equal((await call(i % 2, "POST", "/auth/login", undefined, { email: "shared@acme.example", password: "wrong password!!" })).status, 401);
  // Five wrong tries on each server: either server now refuses, even with the right password.
  for (const n of [0, 1]) {
    const r = await call(n, "POST", "/auth/login", undefined, { email: "shared@acme.example", password: "a long enough passphrase" });
    assert.equal(r.status, 429); assert.equal(r.body.error, "too_many_attempts");
  }
  const r = new Redis(redisUrl!); await r.del("sampmail:throttle:login:shared@acme.example"); r.disconnect();
  const ok = await call(1, "POST", "/auth/login", undefined, { email: "shared@acme.example", password: "a long enough passphrase" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test("if Redis stops answering, sign-in still works and is still limited on each server", { skip: !redisUrl && "set TEST_REDIS_URL" }, async () => {
  const t = new RedisThrottle("redis://127.0.0.1:1");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await t.healthy(), false);
  for (let i = 0; i < 3; i++) assert.equal(await t.hit("k", 60_000), i + 1, "counted in memory instead");
  assert.equal(await t.count("k"), 3);
  await t.onModuleDestroy();
});

test("invalid API keys from one network are cut off", async () => {
  for (let i = 0; i < 50; i++) await call(i % 2, "POST", "/send", "smk_guess" + i, { to: "a@b.example", content: { subject: "x", html: "x" }, vars: {}, idempotency_key: `guess-${i}-x` });
  const r = await call(0, "POST", "/send", "smk_guess", { to: "a@b.example", content: { subject: "x", html: "x" }, vars: {}, idempotency_key: "guess-final" });
  if (redisUrl) assert.equal(r.status, 429, "shared count across both servers");
  else assert.equal(r.status, 401, "each server counts its own 25");
});
