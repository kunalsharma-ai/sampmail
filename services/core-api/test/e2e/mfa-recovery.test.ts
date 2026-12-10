/**
 * Two-step sign-in recovery: one-time recovery codes (given when MFA is turned on, replaced on request, each works once,
 * also in a password reset), and resetting someone's two-step sign-in by an organisation admin (members of that
 * organisation only, owners by owners, audited, sessions ended) or by SampMail's platform team (any account).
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
  databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [], relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
  platformAdmins: ["root@sampmail.example"],
};
let base = "", close: () => Promise<void>, db: pg.Client;
before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, new FakeDns());
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const PW = "a long enough passphrase";
const S: Record<string, any> = {};
const keys: Record<string, Buffer> = {};
const used: Record<string, number> = {};
/** A fresh TOTP code for the account: enabling used the previous step, then the current one, then the next. */
const code = (email: string) => { used[email] = (used[email] ?? -1) + 1; return hotp(keys[email], stepAt(Date.now() / 1000) + used[email]); };

async function account(email: string) {
  const token = (await call("POST", "/auth/register", undefined, { email, name: email.split("@")[0], password: PW })).body.token as string;
  const id = (await db.query("SELECT id FROM users WHERE email = $1", [email])).rows[0].id as string;
  return { token, id };
}
async function withMfa(email: string) {
  const a = await account(email);
  const setup = await call("POST", "/auth/mfa/setup", a.token);
  keys[email] = base32Decode(setup.body.secret);
  const on = await call("POST", "/auth/mfa/enable", a.token, { code: hotp(keys[email], stepAt(Date.now() / 1000) - 1) });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  return { ...a, codes: on.body.recoveryCodes as string[] };
}
async function signIn(email: string, second?: string) {
  const l = await call("POST", "/auth/login", undefined, { email, password: PW });
  if (!l.body.mfaRequired) return { token: l.body.token as string, verify: null };
  return { token: l.body.token as string, verify: second ? await call("POST", "/auth/mfa/verify", l.body.token, { code: second }) : null };
}

test("turning MFA on gives ten one-time recovery codes; each works once in place of a code", async () => {
  const a = await withMfa("asha@shop.example");
  S.asha = a;
  assert.equal(a.codes.length, 10);
  assert.ok(a.codes.every((c) => /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/.test(c)), "readable format without look-alike characters");
  assert.equal(new Set(a.codes).size, 10);
  const stored = (await db.query("SELECT code_hash FROM mfa_recovery_codes WHERE user_id = $1", [a.id])).rows.map((r) => r.code_hash);
  assert.equal(stored.length, 10);
  assert.ok(stored.every((h) => Buffer.isBuffer(h) && h.length === 32), "only SHA-256 hashes are stored");
  assert.equal((await call("GET", "/me", a.token)).body.recoveryCodesLeft, 10);

  // Lower case and without the dash is fine.
  const s = await signIn("asha@shop.example", a.codes[0].replace("-", "").toLowerCase());
  assert.equal(s.verify!.status, 200, JSON.stringify(s.verify!.body));
  assert.equal((await call("GET", "/me", s.token)).body.recoveryCodesLeft, 9);
  const again = await signIn("asha@shop.example", a.codes[0]);
  assert.equal(again.verify!.status, 401, "a used code doesn't work twice");
  const bad = await signIn("asha@shop.example", "AAAAA-BBBBB");
  assert.equal(bad.verify!.status, 401);
  const audit = (await db.query("SELECT detail FROM audit_events WHERE action = 'auth.recovery_code_used' AND actor_id = $1", [a.id])).rows;
  assert.deepEqual(audit.map((r) => r.detail.left), [9]);
});

test("new recovery codes need a current code and replace the old set", async () => {
  const a = S.asha;
  assert.equal((await call("POST", "/auth/mfa/recovery-codes", a.token, { code: "000000" === code("asha@shop.example") ? "111111" : "000000" })).status, 401);
  const r = await call("POST", "/auth/mfa/recovery-codes", a.token, { code: code("asha@shop.example") });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.recoveryCodes.length, 10);
  assert.equal((await signIn("asha@shop.example", a.codes[1])).verify!.status, 401, "old codes stopped working");
  assert.equal((await signIn("asha@shop.example", r.body.recoveryCodes[0])).verify!.status, 200);
  S.ashaCodes = r.body.recoveryCodes;
  const plain = await account("nomfa@shop.example");
  assert.equal((await call("POST", "/auth/mfa/recovery-codes", plain.token, { code: "123456" })).body.error, "mfa_off");
});

test("an organisation admin can reset a member's two-step sign-in, within limits", async () => {
  const owner = await withMfa("owner@shop.example");
  S.owner = owner;
  S.org = (await call("POST", "/orgs", owner.token, { name: "Shop" })).body.id;
  const admin = await account("admin@shop.example");
  const ravi = await withMfa("ravi@shop.example");
  const co = await withMfa("co-owner@shop.example");
  const elsewhere = await withMfa("multi@shop.example");
  for (const [u, role] of [[admin, "admin"], [ravi, "member"], [co, "owner"], [elsewhere, "member"]] as const)
    await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [S.org, u.id, role]);
  const other = (await call("POST", "/orgs", elsewhere.token, { name: "Other" })).body.id;
  assert.ok(other);
  const reset = (who: string, id: string) => call("POST", `/orgs/${S.org}/members/${id}/mfa-reset`, who);

  assert.equal((await reset(ravi.token, co.id)).status, 403, "members can't");
  assert.equal((await reset(admin.token, ravi.id)).body.error, "mfa_required", "the admin needs MFA too");
  await db.query("UPDATE users SET totp_enabled = true WHERE id = $1", [admin.id]);
  assert.equal((await reset(admin.token, co.id)).status, 403, "only an owner resets an owner");
  const multi = await reset(owner.token, elsewhere.id);
  assert.equal(multi.body.error, "other_organisations", "someone in other organisations goes to SampMail support");
  assert.equal((await reset(owner.token, owner.id)).body.error, "self");

  const ravis = await signIn("ravi@shop.example", code("ravi@shop.example"));
  assert.equal(ravis.verify!.status, 200);
  const r = await reset(admin.token, ravi.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call("GET", "/me", ravis.token)).status, 401, "every session ended");
  const u = (await db.query("SELECT totp_enabled, totp_secret_enc FROM users WHERE id = $1", [ravi.id])).rows[0];
  assert.deepEqual(u, { totp_enabled: false, totp_secret_enc: null });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM mfa_recovery_codes WHERE user_id = $1", [ravi.id])).rows[0].n, 0);
  const now = await signIn("ravi@shop.example");
  assert.equal((await call("GET", "/me", now.token)).body.mfaEnabled, false, "they sign in with the password and can set MFA up again");
  const a = (await db.query("SELECT actor_id, target FROM audit_events WHERE org_id = $1 AND action = 'member.mfa_reset'", [S.org])).rows;
  assert.deepEqual(a, [{ actor_id: admin.id, target: "ravi@shop.example" }]);
  assert.equal((await reset(admin.token, ravi.id)).body.error, "mfa_off");
  S.multi = elsewhere; S.other = other;
});

test("SampMail's platform team can reset anyone, and each organisation's audit log shows it", async () => {
  const root = await withMfa("root@sampmail.example");
  const staffless = await withMfa("nobody@sampmail.example");
  assert.equal((await call("POST", `/platform/users/${S.multi.id}/mfa-reset`, staffless.token)).status, 403);
  const r = await call("POST", `/platform/users/${S.multi.id}/mfa-reset`, root.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await db.query("SELECT totp_enabled FROM users WHERE id = $1", [S.multi.id])).rows[0].totp_enabled, false);
  const orgs = (await db.query("SELECT org_id FROM audit_events WHERE action = 'member.mfa_reset' AND target = 'multi@shop.example' ORDER BY org_id")).rows.map((x) => x.org_id);
  assert.deepEqual(orgs.sort(), [S.org, S.other].sort());
  assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'platform.mfa_reset'")).rows[0].n, 1);
});
