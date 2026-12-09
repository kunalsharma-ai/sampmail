/**
 * Single sign-on end to end against a test OpenID Connect provider (test/oidc-provider.ts): setting it up on verified
 * domains only, signing in (new people joining, invitations, existing accounts), the provider's second step counting
 * as MFA only in its own organisation, SSO as the only way in, and the checks that stop wrong domains, replays,
 * tampered tokens and expired sign-ins.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { TestIdp } from "../oidc-provider.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const APP = "https://app.sampmail.example";
const idp = new TestIdp("sampmail-acme", "acme-client-secret-123");
let base = "", close: () => Promise<void>, db: pg.Client;

before(async () => {
  await idp.start();
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  // The API's public address is only known once it listens; the callback URL is built from it.
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 4), port: 0, product: "core", sessionHours: 12, corsOrigins: [APP],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1", ssoAllowHttp: true,
  };
  const app = await createApp(config, new FakeDns());
  await app.listen(0, "127.0.0.1");
  const root = (await app.getUrl()).replace("[::1]", "127.0.0.1");
  config.publicApiUrl = root;
  base = root + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await idp.stop(); });

async function call(method: string, path: string, token?: string, body?: unknown, origin: string | null = APP) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(origin ? { origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const login = (email: string) => call("POST", "/auth/login", undefined, { email, password: "a long enough passphrase" });

/** Walks the browser's redirects: start → provider → API callback → web app. Returns the web app's hash. */
async function ssoFlow(email: string, who: typeof idp.next) {
  idp.next = who;
  const s = await call("POST", "/auth/sso/start", undefined, { email });
  assert.equal(s.body.sso, true, JSON.stringify(s.body));
  const atIdp = await fetch(s.body.url, { redirect: "manual" });
  assert.equal(atIdp.status, 302, await atIdp.clone().text());
  const cb = await fetch(atIdp.headers.get("location")!, { redirect: "manual" });
  assert.equal(cb.status, 302);
  const to = new URL(cb.headers.get("location")!);
  assert.equal(to.origin, APP);
  return { hash: new URLSearchParams(to.hash.slice(1)), start: s.body, callback: atIdp.headers.get("location")! };
}
async function ssoSignIn(email: string, who: typeof idp.next) {
  const { hash } = await ssoFlow(email, who);
  assert.ok(hash.get("sso"), `expected a code, got ${hash.toString()}`);
  const x = await call("POST", "/auth/sso/exchange", undefined, { code: hash.get("sso") });
  assert.equal(x.status, 200);
  return x.body as { token: string; orgId: string };
}

test("setting up SSO: owners and admins, verified domains only, and the provider is checked", async () => {
  S.owner = await reg("ravi@acme.example", "Ravi");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme" })).body.id;
  for (const d of ["acme.example", "acme-labs.example"]) await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: d });
  await db.query("UPDATE domains SET verified_at = now() WHERE name = 'acme.example'");
  const empty = (await call("GET", `/orgs/${S.org}/sso`, S.owner)).body;
  assert.equal(empty.connection, null); assert.equal(empty.available, true);
  assert.match(empty.callbackUrl, /\/v1\/auth\/sso\/callback$/); assert.deepEqual(empty.verifiedDomains, ["acme.example"]);

  const cfg = { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, domains: ["acme.example"], enabled: true, idpMfa: true, joinRole: "member" };
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, domains: ["acme-labs.example"] })).body.fields[0].field, "domains", "unverified domain");
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, domains: ["gmail.com"] })).status, 400, "someone else's domain");
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, issuer: "http://127.0.0.1:9" })).body.error, "sso_provider", "provider must answer");
  const { clientSecret: _, ...noSecret } = cfg;
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, noSecret)).body.fields[0].field, "clientSecret");
  const saved = await call("PUT", `/orgs/${S.org}/sso`, S.owner, cfg);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.connection.enabled, true); assert.ok(saved.body.connection.lastTestedAt);
  assert.equal(JSON.stringify(saved.body).includes(idp.clientSecret), false, "the secret is never returned");
  const row = (await db.query("SELECT client_secret_enc FROM sso_connections")).rows[0];
  assert.ok(!row.client_secret_enc.includes(idp.clientSecret), "stored encrypted");

  S.member = await reg("meena@acme.example", "Meena");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "meena@acme.example", role: "member" });
  assert.equal((await call("GET", `/orgs/${S.org}/sso`, S.member)).status, 403);
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.member, cfg)).status, 403);
});

test("signing in: a new person joins with the chosen role, and the session counts as MFA only here", async () => {
  // Not set up for this domain: the web app falls back to password sign-in.
  assert.deepEqual((await call("POST", "/auth/sso/start", undefined, { email: "x@other.example" })).body, { sso: false });
  assert.equal((await call("POST", "/auth/sso/start", undefined, { email: "x@acme.example" }, "https://evil.example")).body.error, "sso_origin");

  const s = await call("POST", "/auth/sso/start", undefined, { email: "Asha@acme.example" });
  assert.equal(s.body.organisation, "Acme");
  const u = new URL(s.body.url);
  assert.equal(u.origin, idp.issuer); assert.equal(u.searchParams.get("code_challenge_method"), "S256"); assert.equal(u.searchParams.get("login_hint"), "Asha@acme.example");
  assert.ok(u.searchParams.get("state") && u.searchParams.get("nonce"));

  const r = await ssoSignIn("asha@acme.example", { sub: "u-asha", email: "Asha@Acme.example", name: "Asha Iyer", email_verified: true });
  assert.equal(r.orgId, S.org);
  const me = (await call("GET", "/me", r.token)).body;
  assert.equal(me.email, "asha@acme.example"); assert.equal(me.name, "Asha Iyer"); assert.equal(me.signedInWith, "sso");
  assert.equal(me.organisations[0].role, "member");
  S.asha = r.token;
  // No password was made for her.
  assert.equal((await call("POST", "/auth/login", undefined, { email: "asha@acme.example", password: "!sso" })).status, 401);

  // The organisation requires MFA; the provider's second step counts here, but not in another organisation.
  await db.query("UPDATE organisations SET require_mfa = true WHERE id = $1", [S.org]);
  assert.equal((await call("GET", `/orgs/${S.org}/members`, S.asha)).status, 200);
  const other = (await call("POST", "/orgs", S.asha, { name: "Asha's side project" })).body.id;
  await db.query("UPDATE organisations SET require_mfa = true WHERE id = $1", [other]);
  assert.equal((await call("GET", `/orgs/${other}/members`, S.asha)).body.error, "mfa_required_by_org");
  await db.query("UPDATE organisations SET require_mfa = false");
  // Exchange codes work once.
  const again = await ssoFlow("asha@acme.example", { sub: "u-asha", email: "asha@acme.example", email_verified: true });
  assert.equal((await call("POST", "/auth/sso/exchange", undefined, { code: again.hash.get("sso") })).status, 200);
  assert.equal((await call("POST", "/auth/sso/exchange", undefined, { code: again.hash.get("sso") })).body.error, "sso_expired");
  // So do the provider's answers: replaying the callback is refused.
  const replay = await fetch(again.callback, { redirect: "manual" });
  assert.equal(replay.status, 400, "used sign-ins are forgotten, so there's nowhere to send the browser but an expiry note");
});

test("who can come in: invitations, no auto-join, existing accounts, other domains and disabled accounts", async () => {
  await call("PUT", `/orgs/${S.org}/sso`, S.owner, { issuer: idp.issuer, clientId: idp.clientId, domains: ["acme.example"], enabled: true, idpMfa: false, joinRole: null });
  const stranger = await ssoFlow("new@acme.example", { sub: "u-new", email: "new@acme.example", email_verified: true });
  assert.equal(stranger.hash.get("sso_error"), "not_invited");
  await call("POST", `/orgs/${S.org}/invitations`, S.owner, { email: "dev@acme.example", role: "developer" });
  const dev = await ssoSignIn("dev@acme.example", { sub: "u-dev", email: "dev@acme.example", email_verified: true });
  assert.equal((await call("GET", "/me", dev.token)).body.organisations[0].role, "developer");
  assert.equal((await db.query("SELECT accepted_at FROM invitations WHERE email = 'dev@acme.example'")).rows[0].accepted_at !== null, true);
  // Existing account, already a member: same account, no new one.
  const meena = await ssoSignIn("meena@acme.example", { sub: "u-meena", email: "meena@acme.example", email_verified: true });
  assert.equal((await call("GET", "/me", meena.token)).body.name, "Meena");
  // The provider can't sign people into addresses the organisation doesn't own.
  assert.equal((await ssoFlow("x@acme.example", { sub: "u-x", email: "boss@gmail.com", email_verified: true })).hash.get("sso_error"), "domain");
  assert.equal((await ssoFlow("x@acme.example", { sub: "u-x", email: "y@acme.example", email_verified: false })).hash.get("sso_error"), "unverified_email");
  // Microsoft Entra ID style: no email claim, the sign-in name instead.
  const entra = await ssoSignIn("meena@acme.example", { sub: "u-meena", preferred_username: "meena@acme.example" });
  assert.equal((await call("GET", "/me", entra.token)).body.email, "meena@acme.example");
  await db.query("UPDATE users SET disabled_at = now() WHERE email = 'dev@acme.example'");
  assert.equal((await ssoFlow("dev@acme.example", { sub: "u-dev", email: "dev@acme.example" })).hash.get("sso_error"), "disabled");
  const audit = (await db.query("SELECT detail->>'reason' AS r FROM audit_events WHERE action = 'sso.failed' ORDER BY id")).rows.map((x) => x.r);
  assert.ok(["not_invited", "domain", "unverified_email", "disabled"].every((r) => audit.includes(r)), audit.join(","));
});

test("tampered or refused answers from the provider are turned away", async () => {
  for (const tamper of [{ nonce: "other" }, { aud: "someone-else" }, { iss: "https://evil.example" }, { expired: true }]) {
    idp.next = { sub: "u-meena", email: "meena@acme.example", email_verified: true };
    const s = await call("POST", "/auth/sso/start", undefined, { email: "meena@acme.example" });
    const atIdp = await fetch(s.body.url, { redirect: "manual" });
    idp.tamper = tamper;
    const cb = await fetch(atIdp.headers.get("location")!, { redirect: "manual" });
    assert.equal(new URL(cb.headers.get("location")!).hash, "#sso_error=provider", JSON.stringify(tamper));
  }
  idp.deny = true;
  assert.equal((await ssoFlow("meena@acme.example", null)).hash.get("sso_error"), "denied");
  idp.deny = false;
  // A made-up state never reaches anyone's account.
  const bogus = await fetch(`${base}/auth/sso/callback?code=abc&state=made-up`, { redirect: "manual" });
  assert.equal(bogus.status, 400);
});

test("SSO as the only way in: passwords refused except for owners; turning it off", async () => {
  const cfg = { issuer: idp.issuer, clientId: idp.clientId, domains: ["acme.example"], enabled: true, enforce: true, idpMfa: false, joinRole: "member" };
  S.admin = await reg("admin@acme.example", "Adi");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "admin@acme.example", role: "admin" });
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.admin, cfg)).status, 403, "only owners enforce");
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, cfg)).body.connection.enforce, true);
  const refused = await login("meena@acme.example");
  assert.equal(refused.status, 403); assert.equal(refused.body.error, "sso_required"); assert.match(refused.body.message, /Acme/);
  assert.equal((await login("ravi@acme.example")).status, 200, "owners keep their password for when the provider is down");
  // People on other domains are unaffected.
  await reg("guest@other.example", "Guest");
  assert.equal((await login("guest@other.example")).status, 200);
  assert.equal((await call("DELETE", `/orgs/${S.org}/sso`, S.admin)).status, 403);
  assert.equal((await call("DELETE", `/orgs/${S.org}/sso`, S.owner)).status, 200);
  assert.equal((await login("meena@acme.example")).status, 200);
  assert.deepEqual((await call("POST", "/auth/sso/start", undefined, { email: "meena@acme.example" })).body, { sso: false });
  const actions = (await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action LIKE 'sso.%'", [S.org])).rows.map((r) => r.action);
  assert.ok(actions.includes("sso.saved") && actions.includes("sso.removed") && actions.includes("sso.joined"));
});
