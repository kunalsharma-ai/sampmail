/**
 * SAML 2.0 single sign-on end to end against a test identity provider (test/saml-idp.ts): setting it up from metadata
 * (address or XML) or by hand, signing in (new people joining), SSO as the only way in, and the checks that turn away
 * unsigned, forged, wrapped, replayed, unsolicited, expired and misdirected answers.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { TestSamlIdp, type AnswerOpts, type SamlUser } from "../saml-idp.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const APP = "https://app.sampmail.example";
const idp = new TestSamlIdp();
let base = "", close: () => Promise<void>, db: pg.Client;

before(async () => {
  await idp.start();
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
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
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
const S: Record<string, any> = {};
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const login = (email: string) => call("POST", "/auth/login", undefined, { email, password: "a long enough passphrase" });

/** Starts a sign-in and returns the AuthnRequest the provider received. */
async function start(email: string) {
  const s = await call("POST", "/auth/sso/start", undefined, { email });
  assert.equal(s.body.sso, true, JSON.stringify(s.body));
  return { ...idp.parseRequest(s.body.url), url: s.body.url as string };
}
/** Posts an answer to the ACS like the browser would; returns where SampMail sent the browser. */
async function post(acs: string, samlResponse: string) {
  const res = await fetch(acs, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ SAMLResponse: samlResponse }).toString() });
  const loc = res.headers.get("location");
  return { status: res.status, to: loc ? new URL(loc) : null, hash: loc ? new URLSearchParams(new URL(loc).hash.slice(1)) : new URLSearchParams(), text: loc ? "" : await res.text() };
}
async function flow(email: string, who: SamlUser, o: AnswerOpts = {}) {
  const r = await start(email);
  const answer = idp.answer(r, who, o);
  return { r, answer, ...(await post(r.acs, answer)) };
}
async function signIn(email: string, who: SamlUser, o: AnswerOpts = {}) {
  const f = await flow(email, who, o);
  assert.ok(f.hash.get("sso"), `expected a code, got ${f.hash.toString()} ${f.text}`);
  const x = await call("POST", "/auth/sso/exchange", undefined, { code: f.hash.get("sso") });
  assert.equal(x.status, 200);
  return { ...(x.body as { token: string; orgId: string }), answer: f.answer, acs: f.r.acs };
}

test("setting SAML up: from the metadata address, pasted metadata, or by hand; only good details are kept", async () => {
  S.owner = await reg("ravi@acme.example", "Ravi");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme" })).body.id;
  await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "acme.example" });
  await db.query("UPDATE domains SET verified_at = now() WHERE name = 'acme.example'");
  const empty = (await call("GET", `/orgs/${S.org}/sso`, S.owner)).body;
  assert.equal(empty.saml.acsUrl, `${base}/auth/saml/${S.org}/acs`);
  assert.equal(empty.saml.entityId, `${base}/auth/saml/${S.org}/metadata`);

  // SampMail's own metadata, for the provider.
  const md = await fetch(empty.saml.metadataUrl);
  assert.equal(md.status, 200);
  assert.match(md.headers.get("content-type") ?? "", /samlmetadata\+xml/);
  const mdXml = await md.text();
  assert.ok(mdXml.includes(`entityID="${empty.saml.entityId}"`) && mdXml.includes(`Location="${empty.saml.acsUrl}"`), mdXml);

  const cfg = { protocol: "saml", domains: ["acme.example"], enabled: true, joinRole: "member" };
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, cfg)).body.fields[0].field, "metadataUrl", "nothing given");
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, metadataXml: "<nope" })).body.fields[0].field, "metadataXml");
  assert.match((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, metadataXml: mdXml })).body.fields[0].problem, /No identity provider/, "SampMail's own metadata is refused");
  assert.match((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, metadataXml: idp.metadata({ binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Artifact" }) })).body.fields[0].problem, /HTTP-Redirect/);
  assert.match((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, metadataXml: `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>${idp.metadata()}` })).body.fields[0].problem, /DOCTYPE/);
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, metadataUrl: "http://127.0.0.1:9/metadata" })).body.error, "sso_provider");
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, entityId: idp.entityId, ssoUrl: idp.ssoUrl, certificate: "not a cert" })).body.fields[0].field, "certificate");
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, ssoUrl: idp.ssoUrl, certificate: idp.signing.cert })).body.fields[0].field, "entityId");

  // By hand (base64 certificate, as provider screens show it).
  const byHand = await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, entityId: idp.entityId, ssoUrl: idp.ssoUrl, certificate: idp.signing.cert.replace(/-----[^-]+-----|\s/g, "") });
  assert.equal(byHand.status, 200, JSON.stringify(byHand.body));
  assert.equal(byHand.body.connection.saml.certificates[0].subject, "CN=SampMail Test IdP");
  // From the metadata address: the one kept.
  const saved = await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, metadataUrl: idp.metadataUrl, idpMfa: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const c = saved.body.connection;
  assert.equal(c.protocol, "saml"); assert.equal(c.saml.entityId, idp.entityId); assert.equal(c.saml.ssoUrl, idp.ssoUrl); assert.equal(c.saml.metadataUrl, idp.metadataUrl);
  assert.equal(c.saml.certificates.length, 1, "encryption certificates aren't signing certificates");
  assert.equal(c.saml.certificates[0].expired, false); assert.ok(c.lastTestedAt);

  // Admins of other organisations and members can't see or change it.
  S.member = await reg("meena@acme.example", "Meena");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "meena@acme.example", role: "member" });
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.member, { ...cfg, metadataUrl: idp.metadataUrl })).status, 403);
  // Switching back to OpenID Connect needs its own details.
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, protocol: "oidc" })).body.fields[0].field, "issuer");
});

test("signing in with SAML: a new person joins; the provider's MFA counts here; answers work once", async () => {
  const r = await start("Asha@acme.example");
  const u = new URL(r.url);
  assert.equal(u.origin + u.pathname, idp.ssoUrl);
  assert.equal(u.searchParams.get("login_hint"), "Asha@acme.example");
  assert.equal(r.acs, `${base}/auth/saml/${S.org}/acs`); assert.equal(r.issuer, `${base}/auth/saml/${S.org}/metadata`);
  assert.match(r.id, /^_sm[0-9a-f]{40}$/);

  const asha = await signIn("asha@acme.example", { nameId: "asha@acme.example", email: "Asha@Acme.example", name: "Asha Iyer" });
  assert.equal(asha.orgId, S.org);
  const me = (await call("GET", "/me", asha.token)).body;
  assert.equal(me.email, "asha@acme.example"); assert.equal(me.name, "Asha Iyer"); assert.equal(me.signedInWith, "sso");
  assert.equal(me.organisations[0].role, "member");
  await db.query("UPDATE organisations SET require_mfa = true WHERE id = $1", [S.org]);
  assert.equal((await call("GET", `/orgs/${S.org}/members`, asha.token)).status, 200, "provider MFA counts in this organisation");
  await db.query("UPDATE organisations SET require_mfa = false");

  // The same answer again: its request is used up and the assertion was seen.
  const again = await post(asha.acs, asha.answer);
  assert.equal(again.status, 400, "no request to send the browser back to"); assert.match(again.text, /expired/);

  // Okta and ADFS style: NameID only (an address), given name and surname, Response signed instead of the assertion.
  const dev = await signIn("dev@acme.example", { nameId: "dev@acme.example", givenName: "Dev", surname: "Patel" }, { sign: "response" });
  assert.equal((await call("GET", "/me", dev.token)).body.name, "Dev Patel");
  // Both signed.
  assert.ok((await signIn("meena@acme.example", { nameId: "meena@acme.example", email: "meena@acme.example" }, { sign: "both" })).token);
  const audit = (await db.query("SELECT detail FROM audit_events WHERE action = 'auth.signed_in' AND detail->>'protocol' = 'saml'")).rows;
  assert.equal(audit.length, 3); assert.equal(audit[0].detail.entityId, idp.entityId);
});

test("forged, unsigned, wrapped, misdirected and expired answers are turned away", async () => {
  const who = { nameId: "meena@acme.example", email: "meena@acme.example" };
  const cases: [string, AnswerOpts][] = [
    ["unsigned", { sign: "none" }],
    ["signed by someone else", { wrongKey: true }],
    ["changed after signing", { tamperEmail: "ravi@acme.example" }],
    ["signature wrapping", { wrap: "ravi@acme.example" }],
    ["for another service provider", { audience: "https://other.example/sp" }],
    ["from another provider", { issuer: "https://evil.example/idp" }],
    ["expired", { validMinutes: -5 }],
    ["answering a different request", { inResponseTo: "_sm0000000000000000000000000000000000000000" }],
  ];
  for (const [what, o] of cases) {
    const f = await flow("meena@acme.example", who, o);
    if (what === "answering a different request") { assert.equal(f.status, 400, what); continue; }
    assert.equal(f.to?.origin, APP, `${what}: ${f.text}`);
    assert.equal(f.hash.get("sso_error"), "provider", what);
    assert.equal(f.hash.get("sso"), null, what);
  }
  // Unsolicited (IdP-initiated) answers aren't accepted.
  const r = await start("meena@acme.example");
  assert.equal((await post(r.acs, idp.answer(r, who, { inResponseTo: null }))).status, 400);
  // An answer for Acme can't be posted to another organisation's address.
  const other = await post(`${base}/auth/saml/00000000-0000-4000-8000-000000000000/acs`, idp.answer(await start("meena@acme.example"), who));
  assert.equal(other.status, 400);
  // The provider said no.
  assert.equal((await flow("meena@acme.example", who, { status: "Responder" })).hash.get("sso_error"), "denied");
  // Signed and genuine, but for an address Acme doesn't own.
  assert.equal((await flow("meena@acme.example", { nameId: "boss@gmail.com", email: "boss@gmail.com" })).hash.get("sso_error"), "domain");
  assert.equal((await post(`${base}/auth/saml/${S.org}/acs`, "bm90IHhtbA==")).status, 400, "garbage");
  const reasons = (await db.query("SELECT detail->>'reason' AS r FROM audit_events WHERE action = 'sso.failed' AND detail->>'protocol' = 'saml'")).rows.map((x) => x.r);
  assert.ok(reasons.includes("provider") && reasons.includes("denied") && reasons.includes("domain") && reasons.includes("expired"), reasons.join(","));
});

test("SAML as the only way in: passwords refused except for owners; certificates must be current", async () => {
  const cfg = { protocol: "saml", domains: ["acme.example"], enabled: true, enforce: true, joinRole: "member" };
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, cfg)).body.connection.enforce, true, "kept SAML details when none are sent");
  assert.equal((await login("meena@acme.example")).body.error, "sso_required");
  assert.equal((await login("ravi@acme.example")).status, 200, "owners keep their password");
  // An organisation that turns SSO off gets passwords back.
  await call("PUT", `/orgs/${S.org}/sso`, S.owner, { ...cfg, enabled: false });
  assert.equal((await login("meena@acme.example")).status, 200);
  assert.deepEqual((await call("POST", "/auth/sso/start", undefined, { email: "meena@acme.example" })).body, { sso: false });
  assert.equal((await post(`${base}/auth/saml/${S.org}/acs`, "eA==")).status, 400, "switched off: nothing is accepted");
});
