/**
 * Browser test of paying invoices: online through a stand-in for Razorpay, UPI from the QR code with the reference
 * confirmed by the platform team, and bank transfer with a rejected reference.
 *   node services/core-api/dist/test/razorpay-stub.js 8792 rzp_test_sampmail test-key-secret   (API and checkout stand-in)
 *   Cloud API with SELLER_*, SELLER_UPI_ID, RAZORPAY_KEY_ID=rzp_test_sampmail, RAZORPAY_KEY_SECRET=test-key-secret,
 *   RAZORPAY_API_URL=http://127.0.0.1:8792, PLATFORM_ADMIN_EMAILS=ops@sampmail.example
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=… node e2e/live-payments.mjs
 * Razorpay's real checkout page can't load here, so the test stands in for checkout.js: it asks the stand-in to pay the
 * order and hands the signed result to SampMail, exactly as the real checkout does.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now();
const UTR = String(RUN).slice(-12).padStart(12, "4");
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const API = (process.env.API_URL ?? "http://127.0.0.1:4100") + "/v1";
const PAY_HELPER = process.env.CHECKOUT_HELPER ?? "http://127.0.0.1:8793";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const call = async (method, path, token, body) => {
  const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null); if (!r.ok) fail(`${method} ${path}: ${r.status} ${JSON.stringify(j)}`); return j;
};
const PW = "a long enough passphrase";

// A customer on a paid plan with three open invoices (starting, then adding seats twice).
const owner = (await call("POST", "/auth/register", null, { email: `accounts+${RUN}@acme.example`, name: "Priya Shah", password: PW })).token;
const org = (await call("POST", "/orgs", owner, { name: `Acme Retail ${RUN}` })).id;
await call("PUT", `/orgs/${org}/billing/profile`, owner, { legalName: "Acme Retail Pvt Ltd", gstin: "27AAPFU0939F1ZV", address: "12 MG Road, Pune 411001", stateCode: "27", email: "accounts@acme.example" });
const inv = [];
for (const seats of [5, 6, 7]) inv.push((await call("POST", `/orgs/${org}/billing/subscription`, owner, { planId: "business", seats })).invoice);

// The platform admin (fresh each run), with MFA marked on.
await db.query("DELETE FROM users WHERE email = 'ops@sampmail.example'");
const ops = (await call("POST", "/auth/register", null, { email: "ops@sampmail.example", name: "Platform Ops", password: PW })).token;
await call("POST", "/orgs", ops, { name: `SampMail Ops ${RUN}` });
await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1360, height: 1000 } });
// Stand-in for Razorpay's checkout.js: "pays" through the stand-in API and calls the handler with the signed result.
await ctx.route("https://checkout.razorpay.com/v1/checkout.js", (r) => r.fulfill({ contentType: "application/javascript", body: `
  window.Razorpay = function (o) { this.o = o; this.on = function () {}; this.open = function () {
    fetch(${JSON.stringify(PAY_HELPER)}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orderId: o.order_id }) })
      .then(function (r) { return r.json(); })
      .then(function (p) { o.handler({ razorpay_order_id: p.orderId, razorpay_payment_id: p.paymentId, razorpay_signature: p.signature }); });
  }; };` }));
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => void d.accept(d.type() === "prompt" ? "No transfer with this reference reached our account." : undefined));
const shot = async (n, full = false) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const asUser = async (token) => {
  for (let i = 0; i < 3; i++) {
    await p.goto(base); await p.evaluate((t) => sessionStorage.setItem("sampmail.session", t), token); await p.reload();
    if (await p.waitForSelector("text=Sign out", { timeout: 8000 }).then(() => true, () => false)) return;
  }
  fail("couldn't sign in with the session");
};
const openInvoice = async (number) => {
  await p.goto(base + "#billing"); await p.reload(); await p.click("[role=tab]:has-text('Invoices')");
  await p.click(`button[aria-label='Pay ${number}']`); await p.waitForSelector("#pay-h");
};

// 1. Online.
await asUser(owner);
await p.goto(base + "#billing"); await p.reload();
await p.click("[role=tab]:has-text('Invoices')");
await p.waitForSelector(`text=${inv[0].number}`);
await shot("01-invoices");
await openInvoice(inv[0].number);
await p.waitForSelector("button:not([role=tab]):has-text('online')");
await shot("02-pay-online");
await p.click("button:not([role=tab]):has-text('online')");
await p.waitForSelector(`text=Invoice ${inv[0].number} is paid`);
if ((await db.query("SELECT status FROM invoices WHERE id = $1", [inv[0].id])).rows[0].status !== "paid") fail("invoice 1 paid online");

// 2. UPI: the QR code, then the reference, which waits for the platform team.
await openInvoice(inv[1].number);
await p.click("[role=tab]:has-text('UPI')");
await p.waitForSelector("img[alt^='UPI QR code']");
await p.waitForSelector("text=frequentresearch@hdfcbank");
await shot("03-pay-upi", true);
await p.fill("#pay-ref", "12345678"); await p.click("button:has-text(\"I've paid\")");
await p.waitForSelector("text=12-digit UPI reference");
await p.fill("#pay-ref", UTR.replace(/(\d{4})/g, "$1 ").trim()); await p.click("button:has-text(\"I've paid\")");
await p.waitForSelector("text=Waiting for confirmation");
await p.waitForSelector("text=You don't need to pay again");
await shot("04-upi-waiting", true);

// 3. Bank transfer with a wrong reference.
await openInvoice(inv[2].number);
await p.click("[role=tab]:has-text('Bank transfer')");
await p.fill("#pay-ref", `WRONG${RUN % 100000}`); await p.fill("#pay-note", "Paid from our ICICI account"); await p.click("button:has-text(\"I've paid\")");
await p.waitForSelector("text=Waiting for confirmation");

// 4. The platform team confirms the UPI payment and rejects the bank one.
await asUser(ops);
await p.goto(base + "#admin"); await p.reload();
await p.click("[role=tab]:has-text('Payments to confirm')");
await p.waitForSelector(`text=${UTR}`);
await shot("05-admin-payments", true);
await p.click(`button[aria-label='Confirm ${UTR}']`);
await p.waitForSelector(`text=${inv[1].number} is paid`);
await p.click(`button[aria-label='Reject WRONG${RUN % 100000}']`);
await p.waitForSelector("text=rejected");
const st = (await db.query("SELECT number, status FROM invoices WHERE id = ANY($1) ORDER BY number", [inv.map((i) => i.id)])).rows.map((r) => r.status);
if (st.join() !== "paid,paid,open") fail(`invoice statuses ${st}`);

// 5. The customer sees why the bank transfer wasn't accepted.
await asUser(owner);
await openInvoice(inv[2].number);
await p.waitForSelector("text=No transfer with this reference reached our account.");
await shot("06-rejected", true);

if (errs.length) fail(`page errors: ${errs.join(" | ")}`);
await b.close(); await db.end();
console.log("live payments: ok");
