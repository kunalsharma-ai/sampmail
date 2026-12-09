/**
 * Passkeys end to end with a software authenticator (test/soft-authenticator.ts): adding them, usernameless sign-in,
 * using one instead of the authenticator code, organisations that require two-step sign-in, and the checks that stop
 * wrong sites, replays, unverified people, mismatched accounts and disabled accounts.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { SoftPasskey } from "../soft-authenticator.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false, onData(s, _x, cb) { s.resume(); s.on("end", () => cb()); } });
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 9), port: 0, product: "core", sessionHours: 12, corsOrigins: [APP, "http://10.0.0.5:3000"],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1",
    seller: { legalName: "Frequent Research Fieldwork Solutions Pvt Ltd", gstin: "07AAACB5343E1Z3", address: "New Delhi 110001", stateCode: "07", email: "billing@sampmail.example", invoicePrefix: "SM" },
    platformAdmins: ["ops@sampmail.example"],
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

const APP = "https://app.sampmail.example";
async function call(method: string, path: string, token?: string, body?: unknown, origin: string | null = APP) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(origin ? { origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const add = async (token: string, key: SoftPasskey, name = "Laptop") => {
  const o = (await call("POST", "/auth/passkeys/options", token)).body;
  return call("POST", "/auth/passkeys", token, { challengeId: o.challengeId, name, response: key.create(o.options) });
};
const signIn = async (key: SoftPasskey, over: Parameters<SoftPasskey["get"]>[1] = {}) => {
  const o = (await call("POST", "/auth/passkey/options")).body;
  return call("POST", "/auth/passkey", undefined, { challengeId: o.challengeId, response: key.get(o.options, over) });
};

test("adding a passkey, only from SampMail's own web app", async () => {
  S.anita = await reg("anita@acme.example", "Anita");
  assert.equal((await call("POST", "/auth/passkeys/options", S.anita, undefined, "https://evil.example")).body.error, "passkey_origin");
  assert.equal((await call("POST", "/auth/passkeys/options", S.anita, undefined, null)).body.error, "passkey_origin");
  assert.equal((await call("POST", "/auth/passkeys/options", S.anita, undefined, "http://10.0.0.5:3000")).body.error, "passkey_origin", "no IP addresses");
  S.key = new SoftPasskey(APP);
  const o = (await call("POST", "/auth/passkeys/options", S.anita)).body;
  assert.equal(o.options.rp.id, "app.sampmail.example"); assert.equal(o.options.authenticatorSelection.residentKey, "required");
  // A response made for another site is refused, and a challenge works once.
  const bad = await call("POST", "/auth/passkeys", S.anita, { challengeId: o.challengeId, name: "Laptop", response: new SoftPasskey(APP).create(o.options, { origin: "https://evil.example" }) });
  assert.equal(bad.body.error, "passkey_invalid");
  assert.equal((await call("POST", "/auth/passkeys", S.anita, { challengeId: o.challengeId, name: "Laptop", response: S.key.create(o.options) })).body.error, "passkey_expired");
  const r = await add(S.anita, S.key);
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.rp_id, "app.sampmail.example");
  const list = (await call("GET", "/auth/passkeys", S.anita)).body;
  assert.equal(list.length, 1); assert.equal(list[0].name, "Laptop");
  const again = (await call("POST", "/auth/passkeys/options", S.anita)).body;
  assert.deepEqual(again.options.excludeCredentials.map((c: any) => c.id), [S.key.credentialId], "the same device isn't added twice");
  const me = (await call("GET", "/me", S.anita)).body;
  assert.equal(me.passkeys, 1); assert.equal(me.mfaEnabled, false); assert.equal(me.signedInWith, "password");
});

test("signing in with a passkey, no email or password", async () => {
  const r = await signIn(S.key);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.mfaRequired, false);
  const me = (await call("GET", "/me", r.body.token)).body;
  assert.equal(me.email, "anita@acme.example"); assert.equal(me.signedInWith, "passkey");
  assert.equal((await db.query("SELECT auth_method FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = 'anita@acme.example' ORDER BY s.created_at DESC LIMIT 1")).rows[0].auth_method, "passkey");
  const a = (await db.query("SELECT detail FROM audit_events WHERE action = 'auth.signed_in' ORDER BY id DESC LIMIT 1")).rows[0].detail;
  assert.equal(a.method, "passkey");
  assert.equal(Number((await db.query("SELECT counter FROM passkeys WHERE credential_id = $1", [S.key.credentialId])).rows[0].counter), S.key.counter);
});

test("refused: unverified person, someone else's account handle, unknown passkey, wrong site, replayed challenge", async () => {
  assert.equal((await signIn(S.key, { flags: 0x01 })).body.error, "passkey_failed", "the screen lock must be used");
  assert.equal((await signIn(S.key, { userHandle: Buffer.alloc(16, 7).toString("base64url") })).body.error, "passkey_failed");
  assert.equal((await signIn(new SoftPasskey(APP))).body.error, "passkey_failed");
  assert.equal((await signIn(S.key, { origin: "https://evil.example" })).body.error, "passkey_failed");
  const o = (await call("POST", "/auth/passkey/options")).body;
  assert.equal((await call("POST", "/auth/passkey", undefined, { challengeId: o.challengeId, response: S.key.get(o.options) })).status, 200);
  assert.equal((await call("POST", "/auth/passkey", undefined, { challengeId: o.challengeId, response: S.key.get(o.options) })).body.error, "passkey_expired");
});

test("a passkey instead of the authenticator code", async () => {
  S.raj = await reg("raj@acme.example", "Raj");
  S.rajKey = new SoftPasskey(APP);
  assert.equal((await add(S.raj, S.rajKey, "Phone")).status, 201);
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'raj@acme.example'");
  const login = (await call("POST", "/auth/login", undefined, { email: "raj@acme.example", password: "a long enough passphrase" })).body;
  assert.equal(login.mfaRequired, true);
  assert.equal((await call("GET", "/me", login.token)).status, 401);
  const o = (await call("POST", "/auth/mfa/passkey/options", login.token)).body;
  assert.deepEqual(o.options.allowCredentials.map((c: any) => c.id), [S.rajKey.credentialId]);
  // Anita's passkey can't finish Raj's sign-in.
  const wrong = await call("POST", "/auth/mfa/passkey", login.token, { challengeId: o.challengeId, response: S.key.get(o.options) });
  assert.equal(wrong.body.error, "passkey_failed");
  const o2 = (await call("POST", "/auth/mfa/passkey/options", login.token)).body;
  assert.equal((await call("POST", "/auth/mfa/passkey", login.token, { challengeId: o2.challengeId, response: S.rajKey.get(o2.options) })).status, 200);
  assert.equal((await call("GET", "/me", login.token)).body.signedInWith, "passkey");
  // Someone with no passkey here is told to use the code.
  const u = await reg("lee@acme.example", "Lee");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'lee@acme.example'");
  const l2 = (await call("POST", "/auth/login", undefined, { email: "lee@acme.example", password: "a long enough passphrase" })).body;
  assert.equal((await call("POST", "/auth/mfa/passkey/options", l2.token)).body.error, "no_passkey");
  void u;
});

test("organisations that require two-step sign-in accept passkey sessions", async () => {
  S.org = (await call("POST", "/orgs", S.raj, { name: "Acme" })).body.id;
  await call("POST", `/orgs/${S.org}/members`, S.raj, { email: "anita@acme.example", role: "member" });
  const raj2 = (await signIn(S.rajKey)).body.token;
  assert.equal((await call("PATCH", `/orgs/${S.org}`, raj2, { requireMfa: true })).status, 200);
  assert.equal((await call("GET", `/orgs/${S.org}`, S.anita)).body.error, "mfa_required_by_org", "Anita's password session isn't enough");
  const passkeySession = (await signIn(S.key)).body.token;
  assert.equal((await call("GET", `/orgs/${S.org}`, passkeySession)).status, 200);
});

test("removing a passkey or disabling the account stops it working", async () => {
  await db.query("UPDATE users SET disabled_at = now() WHERE email = 'raj@acme.example'");
  assert.equal((await signIn(S.rajKey)).body.error, "passkey_failed");
  await db.query("UPDATE users SET disabled_at = NULL WHERE email = 'raj@acme.example'");
  const id = (await call("GET", "/auth/passkeys", S.anita)).body[0].id;
  assert.equal((await call("DELETE", `/auth/passkeys/${id}`, S.raj)).status, 404, "only your own");
  assert.equal((await call("DELETE", `/auth/passkeys/${id}`, S.anita)).status, 200);
  assert.equal((await signIn(S.key)).body.error, "passkey_failed");
  const acts = (await db.query("SELECT action FROM audit_events WHERE action LIKE 'passkey.%' ORDER BY id")).rows.map((r) => r.action);
  assert.deepEqual(acts, ["passkey.added", "passkey.added", "passkey.removed"]);
});
