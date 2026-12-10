/**
 * Browser test of SMS and WhatsApp with the communication wallet, against a Cloud API whose WhatsApp Graph URL and
 * SMS gateway are local stand-ins started here:
 *   API env: SAMPMAIL_PRODUCT=cloud WHATSAPP_GRAPH_URL=http://127.0.0.1:8795 WEBHOOK_ALLOW_PRIVATE=true
 *   WEB_URL=… API_URL=… DATABASE_URL=… node e2e/live-messaging.mjs
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now();
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/", API = (process.env.API_URL ?? "http://127.0.0.1:4000") + "/v1";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };

let n = 0; const got = [];
const stub = (port, reply) => new Promise((r) => createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { got.push({ port, url: req.url, body: b }); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply())); }); }).listen(port, "127.0.0.1", r));
await stub(8795, () => ({ messaging_product: "whatsapp", messages: [{ id: `wamid.HBgM${++n}` }] }));
await stub(8796, () => ({ type: "success", data: { request_id: `msg91-${++n}` } }));

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
p.on("dialog", (d) => d.accept());
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
const shot = async (name, full = true) => { await p.waitForTimeout(700); await p.screenshot({ path: `${OUT}/${name}.png`, fullPage: full }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@acme.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Acme Retail ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
const org = (await db.query("SELECT id FROM organisations WHERE name = $1", [`Acme Retail ${RUN}`])).rows[0].id;
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
await fetch(`${API}/orgs/${org}/billing/profile`, { method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ legalName: "Acme Retail Pvt Ltd", address: "12 MG Road, New Delhi 110001", stateCode: "07", email: "accounts@acme.example" }) });

// A stand-in first: it keeps messages and says so.
await p.goto(base + "#messaging"); await p.click("text=Professional").catch(() => null);
await p.goto(base + "#messaging"); await p.waitForSelector("h1:has-text('SMS and WhatsApp')");
await p.click("role=radio[name='Stand-in for testing']"); await p.fill("#ch-name", "Practice SMS"); await p.click("text=Add channel");
await p.waitForSelector("text=Stand-in: nothing is sent");
const practice = p.locator("role=form[name='Send with Practice SMS']");
await practice.locator("[aria-label=To]").fill("+919812345678"); await practice.locator("[aria-label=Message]").fill("Your code is 4821"); await practice.locator("text=Send").click();
await p.waitForSelector("text=kept (stand-in)");

// Real providers (stand-ins on this machine): WhatsApp Cloud API and an SMS gateway.
await p.click("role=radio[name='WhatsApp Cloud API']"); await p.fill("#ch-name", "Acme WhatsApp"); await p.fill("#ch-pnid", "106540352242922");
await p.fill("#ch-token", "EAAG-test-access-token-123456"); await p.fill("#ch-secret", "app-secret-abc123"); await p.click("text=Add channel");
await p.waitForSelector("role=region[name='Channel Acme WhatsApp']");
await p.click("role=radio[name='SMS gateway']"); await p.fill("#ch-name", "MSG91"); await p.fill("#ch-url", "http://127.0.0.1:8796/api/v5/flow");
await p.fill("#ch-sender", "ACMERT"); await p.fill("#ch-auth", "authkey: secret-123"); await p.click("text=Add channel");
await p.waitForSelector("role=region[name='Channel MSG91']");
await p.locator("role=region[name='Channel MSG91'] >> text=Use for applications").click();
await p.waitForSelector("role=region[name='Channel MSG91'] >> text=Used by applications");

// Empty wallet: refused with a clear reason.
const sms = p.locator("role=form[name='Send with MSG91']");
await sms.locator("[aria-label=To]").fill("+919812345678"); await sms.locator("[aria-label=Message]").fill("Order 1042 is on its way"); await sms.locator("text=Send").click();
await p.waitForSelector("text=The communication wallet has ₹0.00");

// Top up in Billing → Wallet; the platform team confirms the bank transfer (done here in the database).
await p.goto(base + "#billing"); await p.click("role=tab[name=Wallet]"); await p.waitForSelector("[data-testid=wallet]");
await p.fill("[aria-label=Amount]", "500"); await p.click("text=Create invoice"); await p.waitForSelector("text=Waiting for payment");
const inv = (await db.query("SELECT invoice_id FROM wallet_topups WHERE org_id = $1", [org])).rows[0].invoice_id;
await db.query("BEGIN");
await db.query("UPDATE invoices SET status = 'paid', paid_at = now(), payment_ref = 'UTR998877 (bank transfer)' WHERE id = $1", [inv]);
await db.query("UPDATE wallet_topups SET credited_at = now() WHERE invoice_id = $1", [inv]);
await db.query("INSERT INTO wallet_ledger (org_id, kind, amount_minor, currency, description, ref) VALUES ($1, 'topup', 50000, 'INR', 'Wallet top-up', 'UTR998877 (bank transfer)')", [org]);
await db.query("COMMIT");

await p.goto(base + "#messaging"); await p.waitForSelector("text=₹500.00");
await sms.locator("[aria-label=To]").fill("+919812345678"); await sms.locator("[aria-label=Message]").fill("Order 1042 is on its way"); await sms.locator("text=Send").click();
await p.waitForSelector("text=Queued to send.");
const wa = p.locator("role=form[name='Send with Acme WhatsApp']");
await wa.locator("[aria-label=To]").fill("+919812345678"); await wa.locator("[aria-label='Template name']").fill("order_update"); await wa.locator("[aria-label='Template values']").fill("Priya, 1042"); await wa.locator("text=Send").click();
await p.waitForSelector("text=Queued to send.");
for (let i = 0; i < 30 && (await db.query("SELECT count(*)::int AS n FROM channel_messages WHERE org_id = $1 AND status = 'sent'", [org])).rows[0].n < 2; i++) await p.waitForTimeout(500);
await p.click("role=button[name=Refresh]"); await p.waitForSelector("role=region[name='Recent messages'] >> text=Template: order_update");
await p.waitForFunction(() => [...document.querySelectorAll("[aria-label='Recent messages'] .chip")].filter((e) => e.textContent === "sent").length >= 2, null, { timeout: 15000 });
if (!got.some((g) => g.port === 8795 && g.url === "/106540352242922/messages")) fail("WhatsApp request");
if (!got.some((g) => g.port === 8796 && JSON.parse(g.body).mobile === "919812345678")) fail("SMS request");
await shot("m1-messaging");
await p.goto(base + "#billing"); await p.click("role=tab[name=Wallet]"); await p.waitForSelector("text=−₹0.90");
await shot("m2-wallet");
if (errs.length) fail(errs.join(" | "));
console.log("live-messaging: ok");
await db.end(); await b.close(); process.exit(0);
