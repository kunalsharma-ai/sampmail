/**
 * Browser test of add-ons against a Cloud API (SAMPMAIL_PRODUCT=cloud, SELLER_* set, ops@sampmail.example in
 * PLATFORM_ADMIN_EMAILS): a customer on Pro buys extra sends (invoiced now for the rest of the period, allowance goes up)
 * and a dedicated IP, then reduces the sends (waits for renewal). The platform admin changes an add-on price and records
 * the IP, which the customer then sees.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-addons.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), ADMIN = "ops@sampmail.example";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

const meta = await (await fetch(`${API}/v1/meta`)).json();
if (!meta.billing) fail("the API must run as SampMail Cloud (SAMPMAIL_PRODUCT=cloud)");
// Start from the approved add-on prices.
await db.query("UPDATE addon_prices SET price_paise = 15000, price_usd_cents = 200, active = true WHERE kind = 'sends'");

const b = await chromium.launch({ args: ["--no-sandbox"] });
const page = async () => {
  const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
  p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
  return p;
};
const errs = [];
const shot = async (p, n, full = true) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const signUp = async (p, name, email, org) => {
  await p.goto(base); await p.click("text=New to SampMail? Create an account");
  await p.fill("#name", name); await p.fill("#email", email); await p.fill("#password", "a long enough passphrase");
  await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
  await p.fill("#org", org); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
};

// The customer: India, Pro for 5 people, yearly.
const c = await page();
await signUp(c, "Riya Kapoor", `riya+${RUN}@riya.example`, `Riya Stores ${RUN}`);
await c.goto(base + "#billing"); await c.waitForSelector("text=Business (trial)");
await c.waitForSelector("section[aria-label='Add-ons'] >> text=Add-ons go with a paid plan.");
await c.click("role=tab[name='Billing details']");
await c.fill("#bd-name", "Riya Stores Pvt Ltd"); await c.fill("#bd-gstin", "27AAPFU0939F1ZV");
await c.fill("#bd-address", "4 FC Road\nPune 411004"); await c.fill("#bd-email", "accounts@riya.example");
await c.click("text=Save billing details"); await c.waitForSelector("text=Billing details saved");
await c.click("role=tab[name='Plan and usage']"); await c.click("text=Choose Pro");
if ((await c.inputValue("#b-seats")) !== "5") fail("Pro starts at 5 seats");
await c.click("form[aria-label='Choose Pro'] button:has-text('Confirm')");
await c.waitForSelector("[role=tab][aria-selected=true]:has-text('Invoices')");
await c.click("role=tab[name='Plan and usage']");
const addons = "section[aria-label='Add-ons']";
await c.waitForSelector(`${addons} >> text=Extra sends`);
await c.waitForSelector("text=/0 of 50,000/");
await shot(c, "01-addons");

// Two packs of 10,000 sends: charged now for the rest of the yearly period.
await c.click("button[aria-label='More: Extra sends']"); await c.click("button[aria-label='More: Extra sends']");
await c.waitForSelector(`${addons} >> text=/\\+₹300 a month/`);
await shot(c, "02-addons-adding", false);
await c.click(`[data-addon=sends] >> button:has-text('Add')`);
await c.waitForSelector("text=/Extra sends: 2 now\\. Invoice .* covers the rest of this period/");
await c.waitForSelector("text=/0 of 70,000/");
const inv = (await db.query(
  `SELECT i.subtotal_paise FROM invoices i JOIN organisations o ON o.id = i.org_id
    WHERE o.name = $1 AND i.lines->0->>'description' LIKE 'Extra sends%'`, [`Riya Stores ${RUN}`])).rows[0];
if (!inv) fail("no add-on invoice");
if (Math.abs(inv.subtotal_paise - 2 * 15000 * 12) > 200) fail(`add-on invoice should be about ₹3,600 for the year, got ${inv.subtotal_paise}`);

// A dedicated IP (Pro and up).
await c.click("button[aria-label='More: Dedicated sending IP']");
await c.click(`[data-addon=ip] >> button:has-text('Add')`);
await c.waitForSelector("text=Our hosting team is setting it up");

// Fewer sends waits for the renewal.
await c.click("button[aria-label='Fewer: Extra sends']");
await c.waitForSelector(`${addons} >> text=/Goes down on/`);
await c.click(`[data-addon=sends] >> button:has-text('Reduce')`);
await c.waitForSelector(`${addons} >> text=/Going down to 1 on/`);
await c.waitForSelector("text=/0 of 70,000/");
await shot(c, "03-addons-bought");

// The platform admin.
await db.query("DELETE FROM users WHERE email = $1", [ADMIN]);
const a = await page();
await signUp(a, "Platform Ops", ADMIN, `SampMail Ops ${RUN}`);
await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [ADMIN]);
await a.goto(base + "#admin"); await a.waitForSelector("text=Turn on two-step sign-in (MFA)").catch(() => {});
await a.click("button[aria-label=Refresh]"); await a.waitForSelector("text=Monthly recurring revenue");
await a.click("role=tab[name='Plans and prices']");
await a.waitForSelector("form[aria-label='Extra sends add-on']");
await a.fill("#ap-sends", "140"); await a.click("form[aria-label='Extra sends add-on'] >> button:has-text('Save')");
await a.waitForSelector("text=Extra sends saved.");
if ((await db.query("SELECT price_paise FROM addon_prices WHERE kind = 'sends'")).rows[0].price_paise !== 14000) fail("add-on price not saved");
const ipRow = `section[aria-label='Dedicated IPs']`;
await a.waitForSelector(`${ipRow} >> text=Riya Stores ${RUN}`);
await a.fill(`input[aria-label='IP addresses for Riya Stores ${RUN}']`, "not-an-ip");
await a.click(`${ipRow} >> div:has-text('Riya Stores ${RUN}') >> button:has-text('Save')`);
await a.waitForSelector(`${ipRow} >> [role=alert]`);
await a.fill(`input[aria-label='IP addresses for Riya Stores ${RUN}']`, "203.0.113.10");
await a.click(`${ipRow} >> div:has-text('Riya Stores ${RUN}') >> button:has-text('Save')`);
await a.waitForSelector(`text=IPs saved for Riya Stores ${RUN}.`);
await a.locator("section[aria-label='Add-on prices']").scrollIntoViewIfNeeded();
await shot(a, "04-admin-addons");

await c.click("button[aria-label=Refresh]");
await c.waitForSelector(`${addons} >> text=203.0.113.10`);
await c.waitForSelector(`${addons} >> text=₹140`);
await c.locator(addons).screenshot({ path: `${OUT}/05-customer-ip.png` });

await db.query("UPDATE addon_prices SET price_paise = 15000 WHERE kind = 'sends'");
await b.close(); await db.end();
if (errs.length) fail(`page errors: ${errs.join(" | ")}`);
console.log("live add-ons: ok");
