/**
 * Browser test of live billing against a Cloud API (SAMPMAIL_PRODUCT=cloud with SELLER_* set): a new organisation is on
 * the Business trial, enters GST billing details, chooses Business, gets a GST invoice it can open, and sees it paid
 * once a payment is recorded. A bad GSTIN is refused.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-billing.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now();
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };

const meta = await (await fetch(`${API}/v1/meta`)).json();
if (!meta.billing) fail("the API must run as SampMail Cloud (SAMPMAIL_PRODUCT=cloud)");

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
// The invoice on its own, the way it prints: its HTML opened in a page of its own.
const docShot = async (pg, n) => { const html = await pg.$eval("#invoice-frame", (e) => e.srcdoc); const q = await pg.context().newPage(); await q.setViewportSize({ width: 960, height: 900 }); await q.setContent(html); await q.screenshot({ path: `${OUT}/${n}.png`, fullPage: true }); await q.close(); };
const shot = async (n, full = true) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Acme Retail ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");

await p.goto(base + "#billing"); await p.waitForSelector("text=Business (trial)");
await p.waitForSelector("text=14 days left in your free trial");
await shot("01-billing-trial");

// Choosing a plan needs billing details first.
await p.click("text=Choose Business"); await p.waitForSelector("text=Add your billing details first");
if (!(await p.isDisabled("form[aria-label='Choose Business'] button:has-text('Confirm')"))) fail("Confirm should wait for billing details");
await p.click("form >> text=Add billing details");

await p.fill("#bd-name", "Acme Retail Pvt Ltd"); await p.fill("#bd-gstin", "27AAPFU0939F1ZX");
await p.fill("#bd-address", "12 MG Road\nPune 411001"); await p.fill("#bd-email", "accounts@acme.example");
await p.click("text=Save billing details"); await p.waitForTimeout(1200);
if (!(await p.textContent("form")).match(/check/i)) fail("a wrong GSTIN check character should be refused");
await p.fill("#bd-gstin", "27AAPFU0939F1ZV");
if ((await p.inputValue("#bd-state")) !== "27") fail("state should follow the GSTIN");
await p.click("text=Save billing details"); await p.waitForSelector("text=Billing details saved");
await shot("02-billing-details");

await p.click("role=tab[name='Plan and usage']"); await p.click("text=Choose Business");
await p.fill("#b-seats", "5"); await p.waitForSelector("text=/₹745 a month plus 18% GST\\. Billed yearly: ₹8,940 for 12 months/");
await shot("03-choose-business");
await p.click("form[aria-label='Choose Business'] button:has-text('Confirm')");
await p.waitForSelector("[role=tab][aria-selected=true]:has-text('Invoices')");
await p.waitForSelector("text=₹10,549.20"); await p.waitForSelector("text=/Due /");
await shot("04-invoices");

await p.click("button.mono"); await p.waitForSelector("#invoice-frame");
const f = p.frameLocator("#invoice-frame");
await f.locator("text=Tax invoice").waitFor();
const inv = await f.locator("body").innerText();
for (const s of ["Acme Retail Pvt Ltd", "27AAPFU0939F1ZV", "07AAACB5343E1Z3", "IGST 18%", "₹1,609.20", "₹10,549.20", "998315", "Place of supply: Maharashtra"]) if (!inv.includes(s)) fail(`invoice is missing ${s}`);
await shot("05-invoice");
await docShot(p, "05b-invoice-document");

// Record the payment the way the platform team would, then the plan shows active and the invoice paid.
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE invoices SET status = 'paid', paid_at = now(), payment_ref = 'UTR123456' WHERE org_id = (SELECT id FROM organisations WHERE name = $1)", [`Acme Retail ${RUN}`]);
await db.end();
await p.click("text=Invoices >> nth=-1"); await p.click("role=tab[name='Plan and usage']");
await p.click("button[aria-label=Refresh]"); await p.waitForSelector("text=5 seats · ₹745 a month plus 18% GST, billed yearly");
await shot("06-plan-active");
await p.click("role=tab[name='Invoices']"); await p.waitForSelector("text=/Paid /");
await p.click("button.mono"); await f.locator(".stamp").waitFor();
await docShot(p, "07-invoice-paid");

if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live billing: ok");
