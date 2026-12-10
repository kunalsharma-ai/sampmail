/**
 * Browser test of the live Super Admin against a Cloud API with PLATFORM_ADMIN_EMAILS=ops@sampmail.example and
 * e2e/smtp-sink.mjs: a customer sends real emails; the platform admin sees them in the overview, finds the customer,
 * suspends it (its sending is refused) and restores it, confirms a price, adds, retires and deletes a plan, switches
 * a feature off for everyone and on again, records a bank payment, approves a reseller,
 * and disables then re-enables a person. Turning on MFA for the admin is done in the database here (the MFA set-up
 * flow has its own test, live-flow.mjs).
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-admin.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `adm${RUN}.example`, ADMIN = "ops@sampmail.example";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const until = async (fn, what, ms = 40_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 500)); } fail(`timed out: ${what}`); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const call = async (method, path, body, auth) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };

// A customer with a verified domain and a sender, and three real emails through the relay.
const cust = (await call("POST", "/auth/register", { email: `owner+${RUN}@${DOMAIN}`, name: "Meera Iyer", password: "a long enough passphrase" })).body.token;
const org = (await call("POST", "/orgs", { name: `Meera Foods ${RUN}` }, cust)).body.id;
await call("POST", `/orgs/${org}/domains`, { name: DOMAIN }, cust);
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const mod = (await call("POST", `/orgs/${org}/modules`, { slug: "orders", name: "Orders", fromEmail: `orders@${DOMAIN}`, fromName: "Meera Foods", hourlyLimit: 100, dailyLimit: 1000 }, cust)).body;
const key = (await call("POST", `/orgs/${org}/modules/${mod.id}/keys`, { name: "shop" }, cust)).body.key;
const send = (i) => call("POST", "/send", { to: `buyer${i}@gmail.com`, content: { subject: "Your order", html: "<p>Thanks</p>" }, vars: {}, idempotency_key: `adm-${RUN}-${i}` }, key);
for (let i = 0; i < 3; i++) if ((await send(i)).status !== 202) fail("send");
await until(async () => (await db.query("SELECT count(*)::int n FROM messages WHERE module_id = $1 AND status = 'accepted'", [mod.id])).rows[0].n === 3, "3 accepted");
// A reseller application waiting for approval.
await call("POST", `/orgs/${org}/reseller`, { brandName: `Meera Mail ${RUN}`, brandColour: "#E7C58B", supportEmail: `help@${DOMAIN}` }, cust);

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
const shot = async (n, full = true) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
p.on("dialog", (d) => void d.accept(d.type() === "prompt" ? "Duplicate" : undefined));

// The platform admin (a fresh account each run).
await db.query("DELETE FROM users WHERE email = $1", [ADMIN]);
await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Platform Ops"); await p.fill("#email", ADMIN); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `SampMail Ops ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#admin"); await p.waitForSelector("text=mfa", { state: "detached" }).catch(() => {});
await p.waitForSelector("text=Turn on two-step sign-in (MFA)");
await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [ADMIN]);
await p.click("button[aria-label=Refresh]");
await p.waitForSelector("text=Emails, last 24 hours");
await p.waitForSelector("text=Monthly recurring revenue");
await p.waitForSelector(`section[aria-label='Busiest senders'] >> text=Meera Foods ${RUN}`);
await shot("01-overview");

// Find and suspend the customer.
await p.click("role=tab[name='Organisations']");
await p.fill("input[aria-label=Search]", DOMAIN); await p.click("form[role=search] >> text=Search");
await p.waitForSelector(`text=owner+${RUN}@${DOMAIN}`);
await p.click(`button:has-text('Meera Foods ${RUN}')`);
await p.waitForSelector("text=Recent activity"); await p.waitForSelector(`text=orders@${DOMAIN}`);
await p.fill("#pa-reason", "phishing reports"); await p.click("text=Suspend organisation");
await p.waitForSelector("text=Nothing is sent; queued emails are held.");
const r = await send(9);
if (r.status !== 402 || !/phishing reports/.test(r.body.message)) fail("suspended customer could still send: " + JSON.stringify(r.body));
await shot("02-org-suspended");
await p.click("text=Restore"); await p.waitForSelector("text=Suspend organisation");
if ((await send(10)).status !== 202) fail("restored customer can't send");
await p.fill("#pa-days", "7"); await p.click("button:has-text('Extend trial')"); await p.waitForSelector("text=Trial extended.");

// Change the reseller prices in both lists (then put them back for other tests).
await p.click("role=tab[name='Plans and prices']");
const biz = "form[aria-label='Business plan']";
await p.fill(`${biz} >> #pr-business`, "260"); await p.click(`${biz} >> text=Save Business`); await p.waitForSelector("text=The reseller price can't be above the list price.");
await p.fill(`${biz} >> #pr-business`, "95"); await p.fill(`${biz} >> #pru-business`, "6");
await p.click(`${biz} >> text=Save Business`); await p.waitForSelector("text=The reseller price can't be above the list price.");
if ((await p.inputValue(`${biz} >> #pu-business`)) !== "4.99") fail("US$ list price not shown");
await p.fill(`${biz} >> #pru-business`, "3.19");
await p.click(`${biz} >> text=Save Business`); await p.waitForSelector("text=Business saved.");
const saved = (await db.query("SELECT reseller_price_paise, reseller_price_usd_cents FROM plans WHERE id = 'business'")).rows[0];
if (saved.reseller_price_paise !== 9500 || saved.reseller_price_usd_cents !== 319) fail("prices not saved " + JSON.stringify(saved));
await shot("03-prices");
await db.query("UPDATE plans SET reseller_price_paise = 9900, reseller_price_usd_cents = 329 WHERE id = 'business'");

// Add a plan with some features left out, see customers offered it, then delete it.
await db.query("DELETE FROM plans WHERE id = 'growth-e2e'");
await p.click("text=New plan");
const np = "form[aria-label='New plan']";
await p.fill(`${np} >> #pi-new`, "growth-e2e"); await p.fill(`${np} >> #pn-new`, "Growth"); await p.fill(`${np} >> #pd-new`, "For growing teams");
await p.fill(`${np} >> #pp-new`, "149"); await p.fill(`${np} >> #pr-new`, "99"); await p.fill(`${np} >> #pu-new`, "4.49"); await p.fill(`${np} >> #pq-new`, "30"); await p.fill(`${np} >> #ps-new`, "20000");
await p.click(`${np} >> button[aria-label='AI assistant in Growth']`); await p.click(`${np} >> button[aria-label='Single sign-on in Growth']`);
await p.waitForSelector(`${np} >> text=Features in this plan (6 of 8)`);
await shot("03b-new-plan");
await p.click(`${np} >> text=Create plan`); await p.waitForSelector("text=Growth created.");
const growth = (await call("GET", "/plans")).body.find((x) => x.id === "growth-e2e");
if (!growth || growth.price_paise !== 14900 || growth.price_usd_cents !== 449 || growth.features.ai !== false || growth.features.sso !== false || growth.features.campaigns !== true) fail("new plan not offered as set: " + JSON.stringify(growth));
const gf = "form[aria-label='Growth plan']";
await p.click(`${gf} >> button[aria-label='Retire this plan']`); await p.click(`${gf} >> text=Save Growth`); await p.waitForSelector("text=Growth saved.");
if ((await call("GET", "/plans")).body.some((x) => x.id === "growth-e2e")) fail("retired plan still offered");
await p.click(`${gf} >> text=Delete`); await p.click(`${gf} >> button.tone-danger:has-text('Delete')`); await p.waitForSelector("text=Growth deleted.");

// Switch Campaigns off for everyone (with a confirmation), see it stop, and switch it back on.
await p.click("role=tab[name='Features']");
await p.waitForSelector("text=12 of 12 on");
await p.click("button[aria-label='Campaigns: on']"); await p.click("text=Turn off");
await p.waitForSelector("text=Campaigns switched off for everyone.");
await p.waitForSelector("text=11 of 12 on");
if ((await call("GET", "/meta")).body.features.campaigns !== false) fail("campaigns switch not saved");
await new Promise((r) => setTimeout(r, 5_500));
if ((await call("GET", `/orgs/${org}/campaigns`, undefined, cust)).status !== 503) fail("campaigns still work while switched off");
await shot("03c-features");
await p.click("button[aria-label='Campaigns: off']"); await p.waitForSelector("text=Campaigns switched on for everyone.");

// Record a bank payment for one open invoice, if any are waiting.
await p.click("role=tab[name='Unpaid invoices']");
await p.waitForSelector("section[aria-label='Unpaid invoices']");
const first = await p.$("section[aria-label='Unpaid invoices'] tbody tr");
if (first) {
  const number = (await first.$eval("td.mono", (e) => e.textContent)).trim();
  await first.$eval("input", (e) => e.scrollIntoView());
  await (await first.$("input")).fill(`UTR${RUN}`.slice(0, 20));
  await (await first.$("text=Record payment")).click();
  await p.waitForSelector(`text=${number} recorded as paid.`);
  const st = (await db.query("SELECT status, payment_ref FROM invoices WHERE number = $1", [number])).rows[0];
  if (st.status !== "paid") fail("invoice not paid");
}
await shot("04-invoices");

// Approve the reseller application.
await p.click("role=tab[name^='Resellers']");
const row = `tr:has-text('Meera Mail ${RUN}')`;
await p.click(`${row} >> text=Approve`); await p.waitForSelector(`${row} >> text=Approved`);
await shot("05-resellers");

// Disable and re-enable the customer's owner.
await p.click("role=tab[name='People']");
await p.fill("input[aria-label=Search]", `owner+${RUN}`); await p.click("form[role=search] >> text=Search");
await p.click(`tr:has-text('owner+${RUN}') >> text=Disable`); await p.waitForSelector(`tr:has-text('owner+${RUN}') >> text=Disabled`);
if ((await call("GET", "/me", undefined, cust)).status !== 401) fail("disabled person still signed in");
await shot("06-people");
await p.click(`tr:has-text('owner+${RUN}') >> text=Enable`); await p.waitForSelector(`text=can sign in again`);

// Someone who isn't on the platform team sees neither the menu item nor the data.
const q = await (await b.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
await q.goto(base); await q.fill("#email", `owner+${RUN}@${DOMAIN}`); await q.fill("#password", "a long enough passphrase"); await q.click("button[type=submit]");
await q.waitForSelector("text=Sign out"); await q.goto(base + "#admin"); await q.waitForSelector("text=Only SampMail's platform team can open this.");

await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live admin: ok");
