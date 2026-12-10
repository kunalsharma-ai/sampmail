/**
 * Browser test of roles in the live web app: an owner sees the 15 built-in roles, creates a custom role with the
 * permission switches, invites someone with it, limits a Module Admin to one module, and the limited person's
 * screens show only what their role allows. Then a super admin adds a Finance Admin to the platform team.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-roles.mjs
 * The API needs PLATFORM_ADMIN_EMAILS=ops@sampmail.example and CORS for the web address.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `roles${RUN}.example`, PW = "a long enough passphrase";
const fail = (m) => { throw new Error(m); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const call = async (method, path, body, auth) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };
const reg = async (email, name) => (await call("POST", "/auth/register", { email, name, password: PW })).body.token;

// The owner's organisation with a verified domain, two modules and a Module Admin.
const owner = `owner+${RUN}@${DOMAIN}`;
const ot = await reg(owner, "Kavya Rao");
const org = (await call("POST", "/orgs", { name: `Rao Analytics ${RUN}` }, ot)).body.id;
await call("POST", `/orgs/${org}/domains`, { name: DOMAIN }, ot);
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const m1 = (await call("POST", `/orgs/${org}/modules`, { slug: "surveys", name: "Surveys", fromEmail: `surveys@${DOMAIN}`, fromName: "Rao", hourlyLimit: 100, dailyLimit: 1000 }, ot)).body;
await call("POST", `/orgs/${org}/modules`, { slug: "payouts", name: "Payouts", fromEmail: `payouts@${DOMAIN}`, fromName: "Rao", hourlyLimit: 100, dailyLimit: 1000 }, ot);
const modAdmin = `mods+${RUN}@${DOMAIN}`;
const mt = await reg(modAdmin, "Imran Shaikh");
if ((await call("POST", `/orgs/${org}/members`, { email: modAdmin, role: "module_admin" }, ot)).status !== 201) fail("add module admin");

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
const shot = async (n, full = true) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const signIn = async (email) => {
  await p.goto(base); await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); }); await p.goto(base);
  await p.fill("#email", email); await p.fill("#password", PW); await p.click("button[type=submit]");
  try { await p.waitForSelector("text=Sign out", { timeout: 15000 }); } catch (e) { await shot("debug-signin"); throw e; }
};

await signIn(owner);
await p.goto(base + "#settings"); await p.waitForSelector("#roles-h");
for (const label of ["Organisation Admin", "Finance Admin", "Module Admin", "Domain Admin", "Mailbox Admin", "Campaign Manager", "AI Administrator", "Security Administrator", "Compliance Officer", "Support Executive", "Infrastructure Admin", "Reseller Admin"]) {
  await p.waitForSelector(`#roles-h >> xpath=../.. >> b:text-is("${label}")`);
}
// A custom role made with the switches.
await p.click("text=New custom role");
await p.fill("#role-name", "Deliverability desk"); await p.fill("#role-desc", "Watches bounces and suppressions");
await p.click("role=switch[name='Sending modules, API keys, app templates and webhooks']");
await p.click("role=switch[name='Take addresses off the suppression list']");
await p.click("role=switch[name='Read the audit log']");
await shot("01-custom-role-editor");
await p.click("text=Create role"); await p.waitForSelector("text=Role Deliverability desk created.");
// Invite someone with it.
await p.fill("#inv-email", `desk+${RUN}@${DOMAIN}`);
const val = await p.$eval("#inv-role", (s) => [...s.options].find((o) => o.text.startsWith("Deliverability desk"))?.value);
await p.selectOption("#inv-role", val); await p.click("button:has-text('Invite')");
await p.waitForSelector(`text=desk+${RUN}@${DOMAIN}`);
// Limit the Module Admin to Surveys.
await p.click("button[aria-label='Limit what Imran Shaikh can manage']");
await p.waitForSelector("role=dialog >> text=Surveys");
await p.check("role=dialog >> label:has-text('Surveys') >> input");
await shot("02-limit-module-admin");
await p.click("text=Save limits"); await p.waitForSelector("text=Imran Shaikh is now limited to what you picked.");
await p.waitForSelector("text=Limited");
await shot("03-team-roles");
const scopes = (await call("GET", `/orgs/${org}/members/${(await call("GET", "/me", undefined, mt)).body.id}/scopes`, undefined, ot)).body;
if (scopes.length !== 1 || scopes[0].id !== m1.id) fail("scope not saved: " + JSON.stringify(scopes));

// The limited Module Admin: Surveys works, Payouts is refused with a clear reason.
const payouts = (await call("GET", `/orgs/${org}/modules`, undefined, mt)).body.find((m) => m.slug === "payouts");
const refused = await call("POST", `/orgs/${org}/modules/${payouts.id}/keys`, { name: "x" }, mt);
if (refused.status !== 403) fail("scope not enforced");
if ((await call("POST", `/orgs/${org}/modules/${m1.id}/keys`, { name: "x" }, mt)).status !== 201) fail("in-scope module refused");
await signIn(modAdmin);
await p.waitForSelector("text=Module Admin");
await shot("04-module-admin-signed-in", false);

// Platform team: the super admin adds a Finance Admin.
const ADMIN = "ops@sampmail.example";
await db.query("DELETE FROM users WHERE email = $1", [ADMIN]);
await call("POST", "/orgs", { name: `SampMail Ops ${RUN}` }, await reg(ADMIN, "Platform Ops"));
const fin = `finance+${RUN}@sampmail.example`; await reg(fin, "Nisha Kapoor");
await signIn(ADMIN);
// MFA on in the database after signing in (the MFA set-up flow has its own test, live-flow.mjs).
await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [ADMIN]);
await p.goto(base + "#admin"); await p.waitForSelector("role=tab[name='Platform team']");
await p.click("role=tab[name='Platform team']");
await p.fill("#staff-email", fin); await p.selectOption("#staff-role", "finance_admin");
await p.click("text=Add or change"); await p.waitForSelector(`text=${fin} is now Finance Admin.`);
await p.waitForSelector("span.chip:text-is(\"Core Super Admin\")");
await shot("05-platform-team");

if (errs.length) fail("browser errors: " + errs.join("\n"));
await b.close(); await db.end();
console.log("live-roles: ok");
