/**
 * Browser test of single sign-on against the test OpenID Connect provider in services/core-api/test/oidc-provider.ts:
 * an owner sets SSO up in Settings, a new colleague signs in through the provider's page and joins, and once SSO is
 * the only way in, a password sign-in is sent to SSO instead.
 *   node services/core-api/dist/test/oidc-provider.js 8791 sampmail-web web-secret-123   (the provider)
 *   API with PUBLIC_API_URL and SSO_ALLOW_HTTP_ISSUERS=true
 *   WEB_URL=http://localhost:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=… IDP_URL=http://127.0.0.1:8791 node e2e/live-sso.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `acme${RUN}.example`;
const base = process.env.WEB_URL ?? "http://localhost:8766/";
const API = (process.env.API_URL ?? "http://127.0.0.1:4100") + "/v1";
const IDP = process.env.IDP_URL ?? "http://127.0.0.1:8791";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const call = async (method, path, token, body) => {
  const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null); if (!r.ok) fail(`${method} ${path}: ${r.status} ${JSON.stringify(j)}`); return j;
};
const PW = "a long enough passphrase";

// The owner, organisation and a verified domain (no DNS here, so the domain is marked verified directly).
const owner = (await call("POST", "/auth/register", null, { email: `ravi@${DOMAIN}`, name: "Ravi Menon", password: PW })).token;
const org = (await call("POST", "/orgs", owner, { name: `Acme ${RUN}` })).id;
await call("POST", `/orgs/${org}/domains`, owner, { name: DOMAIN });
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await call("POST", "/auth/register", null, { email: `meena@${DOMAIN}`, name: "Meena", password: PW });
await call("POST", `/orgs/${org}/members`, owner, { email: `meena@${DOMAIN}`, role: "member" });

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => void d.accept());
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const signInPassword = async (email) => { await p.fill("#email", email); await p.fill("#password", PW); await p.click("form button[type=submit]"); };

// 1. The owner sets SSO up.
await p.goto(base); await signInPassword(`ravi@${DOMAIN}`); await p.waitForSelector("text=Sign out");
await p.goto(base + "#settings"); await p.waitForSelector("h2:has-text('Single sign-on')");
if (!(await p.textContent("#sso-callback")).endsWith("/v1/auth/sso/callback")) fail("redirect URI shown");
await p.fill("#sso-issuer", IDP); await p.fill("#sso-client", "sampmail-web"); await p.fill("#sso-secret", "wrong-secret");
await p.click("button:has-text('Save and test')"); await p.waitForSelector("text=SampMail reached your provider");
await p.locator("#sso-h").scrollIntoViewIfNeeded();
await shot("01-sso-settings");
// The provider was reachable, but the secret is wrong: sign-in would fail at the provider. Fix it.
await p.fill("#sso-secret", "web-secret-123"); await p.click("button:has-text('Save and test')"); await p.waitForTimeout(800);

// 2. A new colleague signs in through the provider and joins as a member.
await p.click("text=Sign out"); await p.waitForSelector("text=Sign in with SSO");
await p.click("text=Sign in with SSO"); await p.fill("#sso-email", `asha@${DOMAIN}`);
await shot("02-sso-start");
await p.click("button:has-text('Continue')"); await p.waitForURL(`${IDP}/authorize**`);
await p.fill("#idp-name", "Asha Iyer");
await shot("03-provider-page");
await p.click("button:has-text('Sign in')");
await p.waitForSelector("text=Sign out");
if (p.url().includes("sso=")) fail("the one-time code should be cleared from the address");
const asha = await db.query("SELECT u.name, m.role FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = $1", [`asha@${DOMAIN}`]);
if (asha.rows[0]?.role !== "member" || asha.rows[0]?.name !== "Asha Iyer") fail("Asha should have joined as a member");
await p.goto(base + "#settings"); await p.waitForSelector("h2:has-text('Where you')");
await shot("04-signed-in-with-sso");

// 3. SSO becomes the only way in: Meena's password sign-in goes to SSO instead.
await call("PUT", `/orgs/${org}/sso`, owner, { issuer: IDP, clientId: "sampmail-web", domains: [DOMAIN], enabled: true, enforce: true, idpMfa: true, joinRole: "member" });
await p.click("text=Sign out"); await p.waitForSelector("#password");
await signInPassword(`meena@${DOMAIN}`);
await p.waitForSelector("text=signs you in through its own sign-in page");
if ((await p.inputValue("#sso-email")) !== `meena@${DOMAIN}`) fail("email kept");
await shot("05-sso-required");

// 4. A sign-in the provider refuses comes back with a plain explanation.
await p.click("text=Sign in with a password");
await p.goto(`${base}#sso_error=denied`); await p.reload();
await p.waitForSelector("text=didn't let you in");

if (errs.length) fail(`page errors: ${errs.join(" | ")}`);
await b.close(); await db.end();
console.log("live sso: ok");
