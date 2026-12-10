/**
 * Personal-data rights and retention: exporting and erasing one person's data in an organisation (permission + MFA,
 * logged by hash only, suppression kept, queued mail stopped, audit chain intact), retention of sent-mail content and
 * records, and a person exporting and deleting their own account.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { PrivacyWorker, subjectHash } from "../../src/privacy/privacy.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const config: Config = {
  databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [], relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
};
let base = "", close: () => Promise<void>, db: pg.Client, worker: PrivacyWorker;
const S: Record<string, any> = {};
before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, new FakeDns());
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(PrivacyWorker);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const PW = "a long enough passphrase";
const reg = async (email: string) => (await call("POST", "/auth/register", undefined, { email, name: email.split("@")[0], password: PW })).body.token as string;
const send = (to: string, n: number) => call("POST", "/send", S.key, { to, content: { subject: `Order ${n} for Priya`, html: `<p>Hello Priya, order ${n}</p>` }, idempotency_key: `privacy-test-${n}` });

test("setup: an organisation that has mailed, listed and automated one person", async () => {
  S.owner = await reg("owner@shop.example");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Shop" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "shop.example" })).body.id;
  await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d]);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "orders", name: "Orders", fromName: "Shop", fromEmail: "orders@shop.example", hourlyLimit: 100, dailyLimit: 100 })).body.id;
  S.key = (await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.owner, { name: "k" })).body.key;
  for (const n of [1, 2, 3]) assert.equal((await send("priya@person.example", n)).status, 202);
  assert.equal((await send("other@person.example", 9)).status, 202);
  // Two delivered, one still queued.
  await db.query("UPDATE messages SET status = 'accepted', relay_response = '250 ok for priya@person.example' WHERE subject IN ('Order 1 for Priya', 'Order 2 for Priya')");
  const c = (await db.query("INSERT INTO contacts (org_id, email, name, attributes) VALUES ($1, 'priya@person.example', 'Priya', '{\"city\":\"Pune\"}') RETURNING id", [S.org])).rows[0].id;
  const l = (await db.query("INSERT INTO contact_lists (org_id, name) VALUES ($1, 'Newsletter') RETURNING id", [S.org])).rows[0].id;
  await db.query("INSERT INTO list_members (list_id, contact_id, source) VALUES ($1, $2, 'signup form')", [l, c]);
});

test("exporting or erasing needs the compliance permission and MFA; retention settings are validated", async () => {
  const member = await reg("member@shop.example");
  const uid = (await db.query("SELECT id FROM users WHERE email = 'member@shop.example'")).rows[0].id;
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')", [S.org, uid]);
  S.member = member;
  assert.equal((await call("POST", `/orgs/${S.org}/privacy/export`, member, { email: "priya@person.example" })).status, 403);
  assert.equal((await call("POST", `/orgs/${S.org}/privacy/export`, S.owner, { email: "priya@person.example" })).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'owner@shop.example'");
  const bad = await call("PUT", `/orgs/${S.org}/privacy/retention`, S.owner, { messageBodyDays: 60, messageRecordDays: 40 });
  assert.equal(bad.status, 400); assert.equal(bad.body.fields[0].field, "messageRecordDays");
  const ok = await call("PUT", `/orgs/${S.org}/privacy/retention`, S.owner, { messageBodyDays: 30, messageRecordDays: 365 });
  assert.equal(ok.status, 200); assert.equal(ok.body.messageBodyDays, 30);
});

test("export gives everything held about the person", async () => {
  const r = await call("POST", `/orgs/${S.org}/privacy/export`, S.owner, { email: "Priya@Person.example" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.contact.name, "Priya"); assert.equal(r.body.contact.attributes.city, "Pune");
  assert.deepEqual(r.body.lists.map((x: any) => [x.list, x.source]), [["Newsletter", "signup form"]]);
  assert.equal(r.body.messages.length, 3);
  assert.ok(r.body.messages.every((m: any) => m.html.includes("Priya") && Array.isArray(m.events)));
});

test("erasure removes the person, anonymises sent records, stops queued mail and keeps them suppressed", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/privacy/erase`, S.owner, { email: "priya@person.example", confirm: "yes" })).status, 400);
  const r = await call("POST", `/orgs/${S.org}/privacy/erase`, S.owner, { email: "priya@person.example", confirm: "ERASE" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.contacts, r.body.messagesAnonymised, r.body.queuedStopped], [1, 3, 1]);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM contacts WHERE email = 'priya@person.example'")).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM list_members")).rows[0].n, 0);
  const msgs = (await db.query("SELECT to_email, subject, html, text_body, relay_response, status FROM messages WHERE module_id = $1 AND to_email <> 'other@person.example'", [S.mod])).rows;
  assert.equal(msgs.length, 3);
  for (const m of msgs) { assert.match(m.to_email, /^erased-[0-9a-f]{16}@erased\.invalid$/); assert.equal(m.subject + m.html + m.text_body, ""); assert.equal(m.relay_response, null); }
  assert.deepEqual(msgs.map((m) => m.status).sort(), ["accepted", "accepted", "suppressed"]);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM message_events e JOIN messages m ON m.id = e.message_id WHERE m.to_email LIKE 'erased-%' AND e.detail IS NOT NULL")).rows[0].n, 0);
  // Nobody else's data touched.
  assert.equal((await db.query("SELECT subject FROM messages WHERE to_email = 'other@person.example'")).rows[0].subject, "Order 9 for Priya");
  // Kept: a suppression, so the person isn't emailed again.
  assert.equal((await db.query("SELECT reason FROM suppressions WHERE email = 'priya@person.example'")).rows[0].reason, "erasure");
  const again = await send("priya@person.example", 4);
  assert.equal(again.body.status, "suppressed");
  // The log keeps a hash, never the address; the audit chain still verifies.
  const s = await call("GET", `/orgs/${S.org}/privacy`, S.owner);
  assert.deepEqual(s.body.requests.map((x: any) => x.kind), ["erase", "export"]);
  assert.equal(s.body.requests[0].subject_hash, subjectHash("priya@person.example"));
  assert.ok(!JSON.stringify(s.body.requests).includes("priya@"));
  assert.equal((await call("GET", `/orgs/${S.org}/audit/verify`, S.owner)).body.intact, true);
});

test("retention clears old content and deletes old records, never mail still waiting to go", async () => {
  for (const n of [11, 12, 13]) assert.equal((await send(`r${n}@person.example`, n)).status, 202);
  await db.query("UPDATE messages SET status = 'accepted', created_at = now() - interval '40 days' WHERE subject = 'Order 11 for Priya'");
  await db.query("UPDATE messages SET status = 'accepted', created_at = now() - interval '400 days' WHERE subject = 'Order 12 for Priya'");
  await db.query("UPDATE messages SET created_at = now() - interval '400 days' WHERE subject = 'Order 13 for Priya'"); // still queued
  await db.query("INSERT INTO sessions (user_id, token_hash, state, ip, expires_at) SELECT id, '\\x01'::bytea, 'active', '10.1.2.3', now() - interval '100 days' FROM users WHERE email = 'owner@shop.example'");
  const out = await worker.sweep();
  assert.ok(out.bodiesCleared >= 1 && out.recordsDeleted === 1 && out.sessionsDeleted === 1, JSON.stringify(out));
  const left = (await db.query("SELECT subject, html FROM messages WHERE subject IN ('Order 11 for Priya', 'Order 12 for Priya', 'Order 13 for Priya') ORDER BY subject")).rows;
  assert.deepEqual(left.map((m) => [m.subject, m.html === ""]), [["Order 11 for Priya", true], ["Order 13 for Priya", false]]);
});

test("a person exports and deletes their own account; the only owner can't", async () => {
  const ex = await call("GET", "/me/export", S.member);
  assert.equal(ex.status, 200);
  assert.equal(ex.body.account.email, "member@shop.example");
  assert.equal(ex.body.organisations[0].organisation, "Shop");
  assert.ok(ex.body.sessions.length >= 1 && !("password_hash" in ex.body.account));
  assert.equal((await call("POST", "/me/delete", S.member, { confirmEmail: "nope@x.example", password: PW })).status, 400);
  assert.equal((await call("POST", "/me/delete", S.member, { confirmEmail: "member@shop.example", password: "wrong password!!" })).body.error, "wrong_password");
  const owner = await call("POST", "/me/delete", S.owner, { confirmEmail: "owner@shop.example", password: PW });
  assert.equal(owner.body.error, "sole_owner"); assert.deepEqual(owner.body.organisations, ["Shop"]);
  assert.equal((await call("POST", "/me/delete", S.member, { confirmEmail: "member@shop.example", password: PW })).status, 200);
  assert.equal((await call("GET", "/me", S.member)).status, 401, "sessions end with the account");
  assert.equal((await call("POST", "/auth/login", undefined, { email: "member@shop.example", password: PW })).status, 401);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = 'member@shop.example'")).rows[0].n, 0);
  assert.equal((await call("GET", `/orgs/${S.org}/audit/verify`, S.owner)).body.intact, true);
  assert.equal((await db.query("SELECT kind FROM privacy_requests WHERE org_id IS NULL ORDER BY created_at")).rows.map((r) => r.kind).join(","), "account_export,account_delete");
});
