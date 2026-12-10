/**
 * IP pools and relay failover: the platform team makes pools and adds server addresses (used only once deployed),
 * the delivery worker marks each message with its pool and hands it to a server that has that pool, fails over
 * when a server doesn't answer, falls back to SMTP_RELAY_HOST, honours a module's own pool and dedicated pools,
 * and blocklisted addresses are taken out of use by themselves. Two local SMTP servers stand in for mail servers'
 * relay ports and one for SMTP_RELAY_HOST.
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
import { PoolsService } from "../../src/servers/pools.js";
import { ServersService } from "../../src/servers/servers.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

type Got = { via: string; to: string; pool: string | null };
const got: Got[] = [];
const sink = (via: string) => new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, session, cb) {
    let raw = ""; stream.on("data", (c) => (raw += c));
    stream.on("end", () => { got.push({ via, to: session.envelope.rcptTo[0].address, pool: /^X-SampMail-Pool: (\S+)/im.exec(raw)?.[1] ?? null }); cb(null); });
  },
});
const sinks = { a: sink("mx-a"), b: sink("mx-b"), env: sink("env") };
const ports: Record<string, number> = {};
const dns = new FakeDns();
let base = "", db: pg.Client, worker: DeliveryWorker, pools: PoolsService, closeApp: () => Promise<void>;
const S: Record<string, any> = {};

before(async () => {
  for (const [k, s] of Object.entries(sinks)) { await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); ports[k] = (s.server.address() as AddressInfo).port; }
  const config: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: ports.env, tls: "none" }, serverRelayTls: "none",
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: true, platformAdmins: ["ops@sampmail.example"],
    serverChecks: { port25Hosts: [], dnsbl: ["bl.test.example"], healthMinutes: 0 },
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(DeliveryWorker); pools = app.get(PoolsService);
  closeApp = async () => { await app.get(ServersService).settle(); await app.close(); };
});
after(async () => { await closeApp?.(); await db?.end(); for (const s of Object.values(sinks)) await new Promise<void>((r) => s.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
/** A deployed sending server whose API relay port is one of the local sinks. */
async function server(name: string, port: number, status = "deployed") {
  return (await db.query(
    `INSERT INTO mail_servers (name, kind, hosting, purpose, hostname, ipv4, ssh_user, ssh_public_key, ssh_private_enc, sizing, security, config, status, relay_port)
     VALUES ($1, 'shared', 'test', 'transactional', $2, '127.0.0.1', 'root', 'ssh-ed25519 AAAA test', 'x', '{}', '{}', '{}', $3, $4) RETURNING id`,
    [name, `${name}.mail.example.com`, status, port])).rows[0].id as string;
}
const OTP = { kind: "otp", subject: "Your code is {{code}}", html: "<p>{{code}}</p>", text: "{{code}}" };
let n = 0;
async function sendAndDeliver(key = S.key) {
  const to = `p${++n}@example.net`;
  const r = await call("POST", "/send", key, { to, template: "otp", vars: { code: "123456" }, idempotency_key: `pool-test-${n}-xxxx` });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await db.query("UPDATE messages SET next_attempt_at = now() WHERE id = $1", [r.body.id]);
  await worker.tick();
  const m = (await db.query("SELECT status, pool, relayed_via FROM messages WHERE id = $1", [r.body.id])).rows[0];
  return { ...m, got: got.find((g) => g.to === to) ?? null, id: r.body.id };
}

test("setup: platform admin, organisation, verified domain, module and key", async () => {
  S.ops = (await call("POST", "/auth/register", undefined, { email: "ops@sampmail.example", name: "Ops", password: "a long enough passphrase" })).body.token;
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  S.admin = (await call("POST", "/auth/register", undefined, { email: "admin@fr.example", name: "Admin", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "fr.example" })).body;
  await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.id]);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "mfr", name: "MFR", fromName: "MFR", fromEmail: "verify@fr.example", hourlyLimit: 1000, dailyLimit: 10000 })).body.id;
  await call("PUT", `/orgs/${S.org}/modules/${S.mod}/templates/otp`, S.admin, OTP);
  S.key = (await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "k" })).body.key;
});

test("no servers yet: mail goes to SMTP_RELAY_HOST without a pool", async () => {
  const m = await sendAndDeliver();
  assert.equal(m.status, "accepted"); assert.equal(m.got?.via, "env"); assert.equal(m.got?.pool, null); assert.equal(m.relayed_via, null);
});

test("only the platform team manages pools; addresses are used once deployed", async () => {
  assert.equal((await call("POST", "/platform/pools", S.admin, { name: "otp", purpose: "otp" })).status, 403);
  const p = await call("POST", "/platform/pools", S.ops, { name: "otp", purpose: "otp", description: "Codes only" });
  assert.equal(p.status, 201, JSON.stringify(p.body)); S.otp = p.body.id;
  assert.equal((await call("POST", "/platform/pools", S.ops, { name: "otp", purpose: "otp" })).body.error, "name_taken");
  assert.equal((await call("POST", "/platform/pools", S.ops, { name: "acme", purpose: "dedicated" })).status, 400, "dedicated pools need their organisation");
  S.a = await server("mx-a", ports.a); S.b = await server("mx-b", ports.b);
  const add = await call("POST", `/platform/pools/${S.otp}/ips`, S.ops, { serverId: S.a, ip: "203.0.113.10", ehlo: "mx-a.mail.example.com" });
  assert.equal(add.status, 201); assert.match(add.body.notice, /Deploy mx-a\.mail\.example\.com/);
  assert.equal((await call("POST", `/platform/pools/${S.otp}/ips`, S.ops, { serverId: S.b, ip: "203.0.113.10", ehlo: "mx-b.mail.example.com" })).status, 409, "one address, one pool");
  await call("POST", `/platform/pools/${S.otp}/ips`, S.ops, { serverId: S.b, ip: "203.0.113.11", ehlo: "mx-b.mail.example.com" });
  assert.deepEqual(await pools.poolsForServer(S.a), [{ name: "otp", ip: "203.0.113.10", ehlo: "mx-a.mail.example.com" }], "what the playbook gets");

  // Not deployed yet: the pool has no usable server, so the message goes through any sending server without one.
  const m = await sendAndDeliver();
  assert.equal(m.status, "accepted"); assert.equal(m.got?.pool, null);
  await pools.markDeployed(S.a, ["otp"]); await pools.markDeployed(S.b, ["otp"]);
  const list = (await call("GET", "/platform/pools", S.ops)).body;
  assert.equal(list[0].ips.filter((i: any) => i.in_use).length, 2);
});

test("OTP mail uses the otp pool, spread over its servers, and fails over when one doesn't answer", async () => {
  const seen = new Set<string>();
  // The spread follows each message's (random) id, so send until both servers have had mail, within reason.
  for (let i = 0; i < 40 && (i < 6 || seen.size < 2); i++) {
    const m = await sendAndDeliver();
    assert.equal(m.status, "accepted"); assert.equal(m.pool, "otp"); assert.equal(m.got?.pool, "otp", "Postfix picks the address by this header");
    assert.ok(["mx-a", "mx-b"].includes(m.got!.via)); seen.add(m.got!.via);
  }
  assert.equal(seen.size, 2, "both servers get mail");

  await db.query("UPDATE mail_servers SET relay_port = 1 WHERE id = $1", [S.a]); // nothing listens on port 1
  // Until a message tries the dead server first, nothing is marked down; afterwards every message still lands on mx-b.
  for (let i = 0; i < 40; i++) {
    const m = await sendAndDeliver();
    assert.equal(m.status, "accepted"); assert.equal(m.got?.via, "mx-b");
    if (i >= 3 && (await db.query("SELECT 1 FROM relay_health WHERE target = $1", [S.a])).rowCount) break;
  }
  const h = (await db.query("SELECT failures, down_until > now() AS down FROM relay_health WHERE target = $1", [S.a])).rows[0];
  assert.equal(h.down, true, "the dead relay is skipped for a while");
  const ev = (await db.query("SELECT count(*)::int AS n FROM message_events WHERE type = 'relay_unreachable'")).rows[0].n;
  assert.ok(ev >= 1);
  await db.query("UPDATE mail_servers SET relay_port = $2 WHERE id = $1", [S.a, ports.a]);
  await db.query("DELETE FROM relay_health");
});

test("a paused or blocklisted address is taken out of use; a clean one comes back by itself", async () => {
  const ips = (await call("GET", "/platform/pools", S.ops)).body[0].ips;
  const ipA = ips.find((i: any) => i.server_id === S.a), ipB = ips.find((i: any) => i.server_id === S.b);
  assert.equal((await call("PUT", `/platform/pools/ips/${ipA.id}`, S.ops, { status: "paused", note: "warming down" })).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await sendAndDeliver()).got?.via, "mx-b");

  dns.a.set("11.113.0.203.bl.test.example", ["127.0.0.2"]);
  const changed = await pools.checkBlocklists();
  assert.deepEqual(changed, [{ ip: "203.0.113.11", status: "listed", listedOn: ["bl.test.example"] }]);
  assert.equal((await call("PUT", `/platform/pools/ips/${ipB.id}`, S.ops, { status: "active" })).body.error, "listed", "can't force a listed address back");
  // Every otp address out of use: mail still leaves, through a sending server's own address, without a pool.
  const m = await sendAndDeliver();
  assert.equal(m.status, "accepted"); assert.equal(m.got?.pool, null); assert.equal(m.pool, null);

  dns.a.delete("11.113.0.203.bl.test.example");
  assert.deepEqual(await pools.checkBlocklists(), [{ ip: "203.0.113.11", status: "active", listedOn: [] }]);
  await call("PUT", `/platform/pools/ips/${ipA.id}`, S.ops, { status: "active" });
  assert.equal((await sendAndDeliver()).got?.pool, "otp");
  const audit = (await db.query("SELECT action FROM audit_events WHERE action LIKE 'pool.ip_%' ORDER BY id")).rows.map((r) => r.action);
  assert.deepEqual(audit.filter((a) => a === "pool.ip_listed" || a === "pool.ip_delisted"), ["pool.ip_listed", "pool.ip_delisted"]);
});

test("a dedicated pool wins over shared ones, and a module can pick its own pool", async () => {
  const ded = await call("POST", "/platform/pools", S.ops, { name: "fr-dedicated", purpose: "dedicated", orgId: S.org });
  assert.equal(ded.status, 201);
  await call("POST", `/platform/pools/${ded.body.id}/ips`, S.ops, { serverId: S.b, ip: "198.51.100.20", ehlo: "fr.mail.example.com" });
  await pools.markDeployed(S.b, ["fr-dedicated"]);
  let m = await sendAndDeliver();
  assert.equal(m.got?.pool, "fr-dedicated"); assert.equal(m.got?.via, "mx-b");

  const mine = (await call("GET", `/orgs/${S.org}/pools`, S.admin)).body;
  assert.deepEqual(mine.map((p: any) => [p.name, p.dedicated]).sort(), [["fr-dedicated", true], ["otp", false]]);
  assert.equal((await call("PUT", `/orgs/${S.org}/modules/${S.mod}/pool`, S.admin, { poolId: S.otp })).status, 200);
  m = await sendAndDeliver();
  assert.equal(m.got?.pool, "otp", "the module's own choice comes first");

  const other = (await call("POST", "/auth/register", undefined, { email: "x@other.example", name: "X", password: "a long enough passphrase" })).body.token;
  const otherOrg = (await call("POST", "/orgs", other, { name: "Other" })).body.id;
  assert.deepEqual((await call("GET", `/orgs/${otherOrg}/pools`, other)).body.map((p: any) => p.name), ["otp"], "others don't see a dedicated pool");
  assert.equal((await call("PUT", `/orgs/${S.org}/modules/${S.mod}/pool`, S.admin, { poolId: ded.body.id })).status, 200);
});
