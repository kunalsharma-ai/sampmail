/**
 * End-to-end: the real API on a real PostgreSQL database (TEST_DATABASE_URL), with in-memory DNS.
 * The database's public schema is dropped and recreated, so point this only at a throwaway database.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { base32Decode, hotp, stepAt } from "../../src/crypto/totp.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const config: Config = {
  databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: ["https://app.sampmail.example"], relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
};
const dns = new FakeDns();
let base = "";
let close: () => Promise<void>;
let db: pg.Client;

before(async () => {
  db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const S: Record<string, any> = {};

test("health check reaches the database", async () => {
  const r = await fetch(base.replace("/v1", "") + "/health");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, service: "sampmail-core-api", throttle: "memory", redis: null });
});

test("CORS allows only the configured web app origin", async () => {
  const pre = (origin: string) => fetch(base + "/me", { method: "OPTIONS", headers: { origin, "access-control-request-method": "GET", "access-control-request-headers": "authorization" } });
  assert.equal((await pre("https://app.sampmail.example")).headers.get("access-control-allow-origin"), "https://app.sampmail.example");
  assert.equal((await pre("https://evil.example")).headers.get("access-control-allow-origin"), null);
  const methods = (await pre("https://app.sampmail.example")).headers.get("access-control-allow-methods") ?? "";
  for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) assert.ok(methods.includes(m), `${m} allowed for the web app (templates and webhooks use PUT)`);
});

test("registration validates input and refuses duplicates", async () => {
  const bad = await call("POST", "/auth/register", undefined, { email: "not-an-email", name: "", password: "short" });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.fields.map((f: any) => f.field).sort(), ["email", "name", "password"]);

  const a = await call("POST", "/auth/register", undefined, { email: "Kunal@Example.IN", name: "Kunal", password: "a long enough passphrase" });
  assert.equal(a.status, 201);
  assert.equal(a.body.user.email, "kunal@example.in");
  assert.match(a.body.token, /^sms_/);
  S.alice = a.body.token;

  const dup = await call("POST", "/auth/register", undefined, { email: "kunal@example.in", name: "K", password: "another long passphrase" });
  assert.equal(dup.status, 409);

  const b = await call("POST", "/auth/register", undefined, { email: "priya@example.in", name: "Priya", password: "priya's long passphrase" });
  S.bob = b.body.token; S.bobId = b.body.user.id;
});

test("sign-in rejects wrong passwords and doesn't reveal which emails exist", async () => {
  const wrong = await call("POST", "/auth/login", undefined, { email: "kunal@example.in", password: "wrong password here" });
  const none = await call("POST", "/auth/login", undefined, { email: "nobody@example.in", password: "wrong password here" });
  assert.equal(wrong.status, 401); assert.equal(none.status, 401);
  assert.equal(wrong.body.message, none.body.message);
  const ok = await call("POST", "/auth/login", undefined, { email: "KUNAL@example.in", password: "a long enough passphrase" });
  assert.equal(ok.status, 200); assert.equal(ok.body.mfaRequired, false);
});

test("endpoints need a session", async () => {
  assert.equal((await call("GET", "/me")).status, 401);
  assert.equal((await call("GET", "/me", "sms_forged")).status, 401);
});

test("organisations: create, access control and roles", async () => {
  const o = await call("POST", "/orgs", S.alice, { name: "Frequent Research" });
  assert.equal(o.status, 201); assert.equal(o.body.slug, "frequent-research"); assert.equal(o.body.role, "owner");
  S.org = o.body.id;

  assert.equal((await call("POST", "/orgs", S.bob, { name: "Frequent Research" })).status, 409, "slug taken");
  assert.equal((await call("GET", `/orgs/${S.org}`, S.bob)).status, 404, "non-members can't see the org");

  assert.equal((await call("POST", `/orgs/${S.org}/members`, S.alice, { email: "ghost@example.in", role: "member" })).status, 404);
  const add = await call("POST", `/orgs/${S.org}/members`, S.alice, { email: "PRIYA@example.in", role: "member" });
  assert.equal(add.status, 201);
  assert.equal((await call("POST", `/orgs/${S.org}/members`, S.alice, { email: "priya@example.in", role: "member" })).status, 409);

  assert.equal((await call("GET", `/orgs/${S.org}`, S.bob)).body.role, "member");
  assert.equal((await call("POST", `/orgs/${S.org}/members`, S.bob, { email: "kunal@example.in", role: "admin" })).status, 403, "members can't add members");
  assert.equal((await call("POST", `/orgs/${S.org}/domains`, S.bob, { name: "bob.example" })).status, 403, "members can't add domains");

  const me = await call("GET", "/me", S.alice);
  const aliceId = me.body.id;
  const demote = await call("PATCH", `/orgs/${S.org}/members/${aliceId}`, S.alice, { role: "admin" });
  assert.equal(demote.status, 400); assert.equal(demote.body.error, "last_owner");

  assert.equal((await call("PATCH", `/orgs/${S.org}/members/${S.bobId}`, S.alice, { role: "developer" })).body.role, "developer");
  assert.equal((await call("GET", `/orgs/${S.org}/members`, S.bob)).body.length, 2);
});

test("domains: add, publish records, live checks and verification", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/domains`, S.alice, { name: "not a domain" })).status, 400);
  const d = await call("POST", `/orgs/${S.org}/domains`, S.bob, { name: "https://MyFrequentRewards.example/" });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal(d.body.name, "myfrequentrewards.example");
  assert.equal(d.body.verified, false);
  assert.equal(JSON.stringify(d.body).includes("PRIVATE"), false, "private key is never returned");
  S.domain = d.body.id; S.records = d.body.records;

  const row = (await db.query("SELECT dkim_private_enc FROM domains WHERE id = $1", [S.domain])).rows[0];
  assert.match(row.dkim_private_enc, /^v1\./, "DKIM private key is encrypted at rest");

  const empty = await call("POST", `/orgs/${S.org}/domains/${S.domain}/check`, S.bob);
  assert.equal(empty.status, 200);
  assert.ok(empty.body.lastCheck.every((c: any) => c.status !== "pass"));
  assert.equal(empty.body.verified, false);

  for (const r of S.records) {
    if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
    else dns.mx.set(r.host, [{ exchange: r.value, priority: r.priority }]);
  }
  const full = await call("POST", `/orgs/${S.org}/domains/${S.domain}/check`, S.bob);
  assert.deepEqual(full.body.lastCheck.map((c: any) => c.status), ["pass", "pass", "pass", "pass", "pass"]);
  assert.equal(full.body.verified, true);

  // Ownership stays proved even if the TXT record is later removed.
  dns.txt.delete(`_sampmail.myfrequentrewards.example`);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${S.domain}/check`, S.bob)).body.verified, true);

  const other = await call("POST", "/orgs", S.bob, { name: "Bob Co" });
  assert.equal((await call("POST", `/orgs/${other.body.id}/domains`, S.bob, { name: "myfrequentrewards.example" })).status, 409);
  assert.equal((await call("GET", `/orgs/${other.body.id}/domains/${S.domain}`, S.bob)).status, 404, "can't read another org's domain");
  assert.equal((await call("GET", `/orgs/${S.org}/domains`, S.alice)).body.length, 1);
});

test("MFA: setup, enable, sign-in with a code, replay refused", async () => {
  const setup = await call("POST", "/auth/mfa/setup", S.alice);
  assert.equal(setup.status, 200);
  const key = base32Decode(setup.body.secret);
  const now = stepAt(Date.now() / 1000);

  assert.equal((await call("POST", "/auth/mfa/enable", S.alice, { code: "000000" === hotp(key, now) ? "111111" : "000000" })).status, 401);
  assert.equal((await call("POST", "/auth/mfa/enable", S.alice, { code: hotp(key, now) })).status, 200);
  assert.equal((await call("GET", "/me", S.alice)).body.mfaEnabled, true);

  const login = await call("POST", "/auth/login", undefined, { email: "kunal@example.in", password: "a long enough passphrase" });
  assert.equal(login.body.mfaRequired, true);
  const pending = login.body.token;
  const blocked = await call("GET", "/me", pending);
  assert.equal(blocked.status, 401); assert.equal(blocked.body.error, "mfa_required");

  const next = hotp(key, stepAt(Date.now() / 1000) + 1);
  assert.equal((await call("POST", "/auth/mfa/verify", pending, { code: next })).status, 200);
  assert.equal((await call("GET", "/me", pending)).status, 200, "session is now fully signed in");

  const again = await call("POST", "/auth/login", undefined, { email: "kunal@example.in", password: "a long enough passphrase" });
  assert.equal((await call("POST", "/auth/mfa/verify", again.body.token, { code: next })).status, 401, "a used code can't be replayed");
  S.alicePendingId = again.body.token;
});

test("organisations can require MFA for every member", async () => {
  assert.equal((await call("PATCH", `/orgs/${S.org}`, S.bob, { requireMfa: true })).status, 403, "developers can't change settings");
  const r = await call("PATCH", `/orgs/${S.org}`, S.alice, { requireMfa: true });
  assert.equal(r.status, 200); assert.equal(r.body.require_mfa, true);
  const b = await call("GET", `/orgs/${S.org}`, S.bob);
  assert.equal(b.status, 403); assert.equal(b.body.error, "mfa_required_by_org");
});

test("audit log records actions, is append-only, and detects forged rows", async () => {
  const log = await call("GET", `/orgs/${S.org}/audit`, S.alice);
  assert.equal(log.status, 200);
  const actions = log.body.map((e: any) => e.action);
  for (const a of ["org.created", "member.added", "member.role_changed", "domain.added", "domain.verified", "org.updated"]) assert.ok(actions.includes(a), a);
  assert.deepEqual((await call("GET", `/orgs/${S.org}/audit/verify`, S.alice)).body, { intact: true });

  await assert.rejects(db.query("UPDATE audit_events SET action = 'nothing' WHERE org_id = $1", [S.org]), /append-only/);
  await assert.rejects(db.query("DELETE FROM audit_events WHERE org_id = $1", [S.org]), /append-only/);

  const forged = await db.query("INSERT INTO audit_events (org_id, action, hash) VALUES ($1, 'member.added', '\\x00') RETURNING id", [S.org]);
  const v = await call("GET", `/orgs/${S.org}/audit/verify`, S.alice);
  assert.deepEqual(v.body, { intact: false, firstBrokenEvent: String(forged.rows[0].id) });
});

test("sessions: list, revoke and sign out", async () => {
  const list = await call("GET", "/auth/sessions", S.alice);
  assert.ok(list.body.length >= 2);
  assert.equal(list.body.filter((s: any) => s.current).length, 1);
  const other = list.body.find((s: any) => !s.current && s.state === "active");
  assert.equal((await call("DELETE", `/auth/sessions/${other.id}`, S.alice)).status, 200);
  assert.equal((await call("DELETE", `/auth/sessions/${other.id}`, S.alice)).status, 404);
  assert.equal((await call("POST", "/auth/logout", S.alice)).status, 200);
  assert.equal((await call("GET", "/me", S.alice)).status, 401);
});

test("repeated wrong passwords lock sign-in for that email", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await call("POST", "/auth/login", undefined, { email: "priya@example.in", password: "wrong password " + i })).status, 401);
  const locked = await call("POST", "/auth/login", undefined, { email: "priya@example.in", password: "priya's long passphrase" });
  assert.equal(locked.status, 429);
});
