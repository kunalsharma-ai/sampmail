/**
 * Browser test of SAML single sign-on and SCIM provisioning against the test SAML provider in
 * services/core-api/test/saml-idp.ts: an owner sets SAML up in Settings from the provider's metadata address, a new
 * colleague signs in through the provider's page and joins, the owner makes a provisioning token, the provider pushes
 * a group which the owner gives a role, and a person the provider switches off is signed out.
 *   node services/core-api/dist/test/saml-idp.js 8792   (the provider)
 *   API with PUBLIC_API_URL and SSO_ALLOW_HTTP_ISSUERS=true
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=… IDP_URL=http://127.0.0.1:8792 node e2e/live-saml.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `acme${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const API = (process.env.API_URL ?? "http://127.0.0.1:4100") + "/v1";
const IDP = process.env.IDP_URL ?? "http://127.0.0.1:8792";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const call = async (method, path, token, body) => {
  const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null); if (!r.ok) fail(`${method} ${path}: ${r.status} ${JSON.stringify(j)}`); return j;
};
const scim = async (method, path, token, body) => {
  const r = await fetch(`${API}/scim/v2${path}`, { method, headers: { "content-type": "application/scim+json", authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  const j = r.status === 204 ? null : await r.json(); if (!r.ok) fail(`SCIM ${method} ${path}: ${r.status} ${JSON.stringify(j)}`); return j;
};
const PW = "a long enough passphrase";

const owner = (await call("POST", "/auth/register", null, { email: `ravi@${DOMAIN}`, name: "Ravi Menon", password: PW })).token;
const org = (await call("POST", "/orgs", owner, { name: `Acme ${RUN}` })).id;
await call("POST", `/orgs/${org}/domains`, owner, { name: DOMAIN });
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => void d.accept());
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const signInPassword = async (email) => { await p.fill("#email", email); await p.fill("#password", PW); await p.click("form button[type=submit]"); };

// 1. The owner sets SAML up from the provider's metadata address.
await p.goto(base); await signInPassword(`ravi@${DOMAIN}`); await p.waitForSelector("text=Sign out");
await p.goto(base + "#settings"); await p.waitForSelector("h2:has-text('Single sign-on')");
await p.click("button[role=radio]:has-text('SAML 2.0')");
if (!(await p.textContent("#saml-acs")).endsWith(`/v1/auth/saml/${org}/acs`)) fail("ACS URL shown");
if (!(await p.textContent("#saml-entity")).endsWith(`/v1/auth/saml/${org}/metadata`)) fail("entity ID shown");
await p.fill("#saml-md-url", `${IDP}/nope`);
await p.click("button:has-text('Save and test')"); await p.waitForSelector("text=couldn't read your provider's SAML metadata");
await p.fill("#saml-md-url", `${IDP}/metadata`);
await p.click("button:has-text('Save and test')"); await p.waitForSelector("text=SAML single sign-on is on.");
await p.waitForSelector("text=CN=SampMail Test IdP");
await p.locator("#sso-h").scrollIntoViewIfNeeded();
await shot("01-saml-settings");

// 2. A new colleague signs in through the provider and joins as a member.
await p.click("text=Sign out"); await p.waitForSelector("text=Sign in with SSO");
await p.click("text=Sign in with SSO"); await p.fill("#sso-email", `asha@${DOMAIN}`);
await p.click("button:has-text('Continue')"); await p.waitForURL(`${IDP}/sso**`);
await p.fill("#idp-email", `asha@${DOMAIN}`);
await shot("02-provider-page");
await p.click("#idp-continue");
await p.waitForSelector("text=Sign out");
if (p.url().includes("sso=")) fail("the one-time code should be cleared from the address");
const asha = await db.query("SELECT m.role FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = $1 AND m.org_id = $2", [`asha@${DOMAIN}`, org]);
if (asha.rows[0]?.role !== "member") fail("Asha should have joined as a member");
await shot("03-signed-in-with-saml");

// 3. The owner makes a provisioning token.
await p.click("text=Sign out"); await p.waitForSelector("#password");
await signInPassword(`ravi@${DOMAIN}`); await p.waitForSelector("text=Sign out");
await p.goto(base + "#settings"); await p.waitForSelector("h2:has-text('Provisioning (SCIM)')");
await p.fill("#scim-token-name", "Microsoft Entra ID"); await p.click("button:has-text('Create token')");
await p.waitForSelector("#scim-token");
const token = (await p.textContent("#scim-token")).trim();
if (!token.startsWith("scim_")) fail("token shown once");
await p.locator("#scim-h").scrollIntoViewIfNeeded();
await shot("04-scim-token");

// 4. The provider pushes people and a group; the owner gives the group a role.
const dev = await scim("POST", "/Users", token, { userName: `dev@${DOMAIN}`, name: { givenName: "Dev", familyName: "Patel" }, active: true });
const ashaId = (await scim("GET", `/Users?filter=${encodeURIComponent(`userName eq "asha@${DOMAIN}"`)}`, token)).Resources[0].id;
await scim("POST", "/Groups", token, { displayName: "SampMail Admins", members: [{ value: dev.id }] });
await scim("POST", "/Groups", token, { displayName: "Engineering", members: [{ value: dev.id }, { value: ashaId }] });
await p.click("button:has-text('Done')");
await p.reload(); await p.waitForSelector("text=SampMail Admins");
await p.selectOption("select[aria-label='Role for SampMail Admins']", "admin");
await p.waitForSelector("text=Members of SampMail Admins are now admins");
const devRole = await db.query("SELECT m.role FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = $1 AND m.org_id = $2", [`dev@${DOMAIN}`, org]);
if (devRole.rows[0]?.role !== "admin") fail("Dev should be an admin through the group");
await p.locator("text=Groups from your provider").scrollIntoViewIfNeeded();
await shot("05-scim-groups");

// 5. The provider switches Asha off: she leaves the organisation and her sessions end.
await scim("PATCH", `/Users/${ashaId}`, token, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value: "False" }] });
const left = await db.query("SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.org_id = $2", [`asha@${DOMAIN}`, org]);
if (left.rows[0].n !== 0) fail("Asha should be out of the organisation");
await p.reload(); await p.waitForSelector("text=1 switched off");

if (errs.length) fail(`page errors: ${errs.join(" | ")}`);
await b.close(); await db.end();
console.log("live saml + scim: ok");
