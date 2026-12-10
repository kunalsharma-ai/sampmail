/**
 * Browser test of worldwide pricing against a Cloud API started with GEOIP_HEADER=x-test-country, SELLER_LUT_ARN set
 * and an EUR rate in fx_rates (FX_RATES_URL=off works offline):
 *  - the public pricing page shows US$ with the euro amount for a visitor from Germany, and rupees for one from India;
 *  - an organisation created from Germany is billed in US dollars: plans in US$ with ≈ €, billing details by country
 *    with a tax ID, and an export invoice in US$ without IGST, carrying the LUT note.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-pricing.mjs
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
const fail = (m) => { throw new Error(m); };

const de = await (await fetch(`${API}/v1/pricing`, { headers: { "x-test-country": "DE" } })).json();
if (de.country !== "DE") fail("start the API with GEOIP_HEADER=x-test-country");
if (!de.local) fail("add an EUR rate to fx_rates (or let the API fetch ECB rates)");

const b = await chromium.launch({ args: ["--no-sandbox"] });
const page = async (country) => {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } });
  // Stand in for the CDN's country header on every API call.
  await ctx.route(`${API}/**`, (r) => r.continue({ headers: { ...r.request().headers(), "x-test-country": country } }));
  const p = await ctx.newPage();
  p.errs = []; p.on("pageerror", (e) => p.errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) p.errs.push(m.text()); });
  return p;
};
// The invoice on its own, the way it prints: its HTML opened in a page of its own.
const docShot = async (pg, n) => { const html = await pg.$eval("#invoice-frame", (e) => e.srcdoc); const q = await pg.context().newPage(); await q.setViewportSize({ width: 960, height: 900 }); await q.setContent(html); await q.screenshot({ path: `${OUT}/${n}.png`, fullPage: true }); await q.close(); };
const shot = async (p, n, full = false) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };

// Public site, visitor from Germany, then from India.
const g = await page("DE");
await g.goto(base + "#site"); await g.waitForSelector("text=Simple pricing");
await g.locator("#site-pricing").scrollIntoViewIfNeeded();
await g.waitForSelector("#site-pricing >> text=US$4.99"); await g.waitForSelector("#site-pricing >> text=US$14.99"); await g.waitForSelector("#site-pricing >> text=/≈ €/");
await g.locator("#site-pricing").screenshot({ path: `${OUT}/01-public-pricing-germany.png` });
await g.click("#site-pricing >> role=radio[name='Monthly']"); await g.waitForSelector("#site-pricing >> text=US$5.99");
await g.click("#site-pricing >> role=radio[name=/Yearly/]");
const i = await page("IN");
await i.goto(base + "#site"); await i.waitForSelector("#site-pricing >> text=₹149");
await i.waitForSelector("#site-pricing >> text=/plus 18% GST/");
await i.locator("#site-pricing").screenshot({ path: `${OUT}/02-public-pricing-india.png` });

// A company in Germany signs up and is billed in US dollars.
const p = g;
await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Lena Vogel"); await p.fill("#email", `lena+${RUN}@berlin.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Vogel GmbH ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#billing"); await p.waitForSelector("text=Business (trial)");
await p.waitForSelector("text=US$4.99"); await p.waitForSelector("text=/≈ €4[.,]59/");
await shot(p, "03-billing-plans-usd", true);

await p.click("text=Choose Business"); await p.click("form >> text=Add billing details");
if ((await p.inputValue("#bd-country")) !== "") fail("a US$ customer picks their country");
await p.fill("#bd-name", "Vogel GmbH"); await p.selectOption("#bd-country", "DE");
if (await p.isVisible("#bd-gstin")) fail("no GSTIN outside India");
await p.fill("#bd-tax", "DE123456789"); await p.fill("#bd-address", "Torstraße 1\n10119 Berlin"); await p.fill("#bd-email", "buchhaltung@vogel.example");
await p.click("text=Save billing details"); await p.waitForSelector("text=Billing details saved");
await shot(p, "04-billing-details-germany");

await p.click("role=tab[name='Plan and usage']"); await p.click("text=Choose Business");
await p.fill("#b-seats", "3"); await p.waitForSelector("text=/US\\$14\\.97 a month no Indian GST/");
await shot(p, "05-choose-business-usd");
await p.click("form[aria-label='Choose Business'] button:has-text('Confirm')");
await p.waitForSelector("[role=tab][aria-selected=true]:has-text('Invoices')");
await p.waitForSelector("text=US$179.64");
await p.click("button.mono"); await p.waitForSelector("#invoice-frame");
const f = p.frameLocator("#invoice-frame"); await f.locator("text=Tax invoice").waitFor();
const inv = await f.locator("body").innerText();
for (const s of ["Vogel GmbH", "Tax ID: DE123456789", "Country: Germany", "Outside India (Germany), export of services", "US$4.99 per month × 12 months", "US$179.64", "Letter of Undertaking", "AD0712250012345"]) if (!inv.includes(s)) fail(`invoice is missing ${s}`);
if (inv.includes("IGST 18%") || inv.includes("CGST")) fail("an export under LUT carries no GST");
if (await p.isVisible("text=/UPI QR/")) fail("UPI is only for rupee invoices");
await shot(p, "06-export-invoice-usd", true);
await docShot(p, "06b-export-invoice-document");

// Once invoiced, the country can't move the account to rupees.
await p.click("text=Invoices >> nth=-1"); await p.click("role=tab[name='Billing details']");
await p.selectOption("#bd-country", "IN"); await p.selectOption("#bd-state", "27");
await p.click("text=Save billing details"); await p.waitForSelector("text=/billed in US dollars/");

for (const x of [g, i]) if (x.errs.length) fail("page errors: " + x.errs.join(" | "));
await b.close();
console.log("live pricing: ok");
