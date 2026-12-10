/**
 * Browser test of resellers against a Cloud API (SAMPMAIL_PRODUCT=cloud with SELLER_* set, and CORS_ORIGINS allowing
 * both http://127.0.0.1:8766 and http://localhost:8766): apply in Billing → Reseller, get approved, add a client with
 * an invited owner, change its seats, open the client as its reseller, and see the brand on the reseller's address.
 * Approval and the reseller's web address are set in the database here: approval needs a platform admin with MFA,
 * and a real web address needs DNS, so "localhost" stands in for it.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-reseller.mjs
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

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
const shot = async (n, full = true) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Anita Rao"); await p.fill("#email", `anita+${RUN}@partner.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Partner IT ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const orgId = (await db.query("SELECT id FROM organisations WHERE name = $1", [`Partner IT ${RUN}`])).rows[0].id;
const call = async (method, path, body) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };

// Apply.
await p.goto(base + "#billing"); await p.click("role=tab[name='Reseller']");
await p.waitForSelector("text=Resell SampMail under your brand"); await p.waitForSelector("text=₹199");
await p.fill("#rs-name", "Partner Mail"); await p.fill("#rs-colour", "#0F9D58"); await p.fill("#rs-support", "help@partner.example");
await p.fill("#rs-host", "https://nope"); await p.click("text=Apply to resell"); await p.waitForSelector("text=Enter a web address like mail.yourcompany.in");
await p.fill("#rs-host", `mail${RUN}.partner.example`);
await shot("01-apply");
await p.click("text=Apply to resell"); await p.waitForSelector("text=waiting for approval by the SampMail team");
await shot("02-pending");

// The platform team approves it (stand-in), and the reseller's own plan is paid for.
await db.query("UPDATE resellers SET portal_host = NULL WHERE portal_host = 'localhost'"); // an earlier run's stand-in
await db.query("UPDATE resellers SET status = 'active', decided_at = now(), portal_host = 'localhost', min_seats = 6 WHERE org_id = $1", [orgId]);
const prof = await call("PUT", `/orgs/${orgId}/billing/profile`, { legalName: "Partner IT Services LLP", gstin: "27AAPFU0939F1ZV", address: "4 FC Road, Pune 411004", stateCode: "27", email: "accounts@partner.example" });
if (prof.status !== 200) fail("profile " + JSON.stringify(prof.body));
const ch = await call("POST", `/orgs/${orgId}/billing/subscription`, { planId: "starter", seats: 2 });
if (ch.status !== 200) fail("plan " + JSON.stringify(ch.body));

await p.click("button[aria-label=Refresh]"); await p.click("role=tab[name='Plan and usage']"); await p.click("role=tab[name='Reseller']");
await p.waitForSelector("text=No clients yet.");
await p.click("text=Add client");
await p.fill("#cl-name", "Shree Clinics"); await p.fill("#cl-owner", `dr+${RUN}@shree.example`); await p.selectOption("#cl-plan", "business");
await p.fill("#cl-seats", "4"); await p.fill("#cl-price", "299");
// Below the reseller minimum (6 seats here) a client is at list price.
await p.waitForSelector("text=Your cost: ₹596 a month at list price");
await shot("03-add-client");
await p.click("text=Create client");
await p.waitForSelector("section[aria-label=Clients] >> text=Shree Clinics");
// Without SampMail's own email set up on this server the invitation link is shown to pass on.
if (await p.isVisible("text=Send the invitation yourself")) await p.click("text=Done");
await p.waitForSelector(`text=Invited: dr+${RUN}@shree.example`);
await p.waitForSelector("text=₹1,196"); // 4 × ₹299 the reseller charges
await p.waitForSelector("text=2 more seats for wholesale prices");
await shot("04-clients");

await p.click("section[aria-label=Clients] >> text=Change"); await p.fill("#ce-seats", "6");
await p.click("form[aria-label='Change Shree Clinics'] >> text=Save");
await p.waitForSelector("text=Business, 6 seats");
await p.waitForSelector("text=Wholesale prices apply");
await p.waitForSelector("text=Margin before tax");
await shot("05-clients-changed");

const invs = (await call("GET", `/orgs/${orgId}/billing/invoices`)).body;
const inv = (await call("GET", `/orgs/${orgId}/billing/invoices/${invs[0].id}`)).body;
if (!/^Client Shree Clinics: Business plan, 4 users × ₹149\.00 per month \(list price: below the reseller minimum\)/.test(inv.lines[0].description)) fail("client invoice line: " + inv.lines[0].description);
// Reaching the minimum makes 6 seats at wholesale cheaper than 4 at list price, so the change applies now with no extra invoice.
if (invs.length !== 2) fail(`expected 2 invoices (own plan, client), got ${invs.length}`);

// Open the client as its reseller.
await p.click("section[aria-label=Clients] >> text=Open");
await p.waitForFunction(() => document.querySelector("select[aria-label=Organisation]")?.selectedOptions[0]?.textContent === "Shree Clinics (client)");
await p.goto(base + "#billing"); await p.waitForSelector("text=Your plan is provided by");
if (await p.isVisible("role=tab[name='Invoices']")) fail("clients have no SampMail invoices");
await shot("06-client-billing");

// The reseller's own address shows its brand.
const q = await (await b.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
await q.goto(base.replace("127.0.0.1", "localhost"));
await q.waitForSelector("b:has-text('Partner Mail')");
await q.waitForSelector("text=Ask help@partner.example for an invitation");
const accent = await q.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim());
if (accent.toUpperCase() !== "#0F9D58") fail("accent " + accent);
await q.waitForTimeout(600); await q.screenshot({ path: `${OUT}/07-branded-sign-in.png` });

await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live reseller: ok");
