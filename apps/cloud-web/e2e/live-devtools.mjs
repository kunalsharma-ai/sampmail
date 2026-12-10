/**
 * Browser test of the Developer Centre against a running Core API (see live-flow.mjs for setup): preflight scanner
 * and rendering lab, end-to-end trace, transactional simulator, failed webhook replay and SLA monitoring.
 * Needs the API with an SMTP relay (e2e/smtp-sink.mjs on 2525) and WEBHOOK_ALLOW_PRIVATE=true; marks its own fresh
 * domain verified through DATABASE_URL (test shortcut only).
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-devtools.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const pg = require("pg");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });

const RUN = Date.now();
const DOMAIN = `app${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const API = (process.env.API_URL ?? "http://127.0.0.1:4100") + "/v1";
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

// The app's webhook endpoint: down at first, fixed later.
let hookStatus = 500;
const hooks = createServer((req, res) => { req.resume(); req.on("end", () => { res.statusCode = hookStatus; res.end(); }); });
await new Promise((r) => hooks.listen(0, "127.0.0.1", r));

const call = async (method, path, token, body) => {
  const r = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); return t ? JSON.parse(t) : null;
};

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.waitForSelector("text=Sign in");
await p.evaluate(() => localStorage.setItem("sampmail.prefs.v1", JSON.stringify({ mode: "expert" })));
await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal"); await p.fill("#email", `kunal+${RUN}@frequentresearch.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Frequent Research >> nth=0");
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const org = (await call("GET", "/me", token)).organisations[0].id;
const dom = await call("POST", `/orgs/${org}/domains`, token, { name: DOMAIN });
await db.query("UPDATE domains SET verified_at = now(), last_check = $2, last_checked_at = now() WHERE id = $1",
  [dom.id, JSON.stringify([{ id: "spf", status: "pass", message: "SPF includes SampMail.", found: [] }, { id: "dkim", status: "pass", message: "DKIM key published.", found: [] }, { id: "dmarc", status: "warn", message: "DMARC policy is p=none: receivers report but don't act.", found: [] }])]);
const mod = await call("POST", `/orgs/${org}/modules`, token, { slug: "mfr-otp", name: "MyFrequentRewards OTP", fromEmail: `verify@${DOMAIN}`, fromName: "My Frequent Rewards", hourlyLimit: 1000, dailyLimit: 10000 });
await call("PUT", `/orgs/${org}/modules/${mod.id}/templates/otp`, token, { kind: "otp", subject: "Your code is {{code}}", html: "<p>Your MyFrequentRewards code is <b>{{code}}</b>. It expires in 5 minutes.</p>", text: "Your code is {{code}}." });
await call("PUT", `/orgs/${org}/modules/${mod.id}/webhook`, token, { url: `http://127.0.0.1:${hooks.address().port}/sampmail` });
const key = (await call("POST", `/orgs/${org}/modules/${mod.id}/keys`, token, { name: "MFR production" })).key;
for (let i = 0; i < 4; i++) await call("POST", "/send", key, { to: `member${i}@example.net`, template: "otp", vars: { code: `48291${i}` }, idempotency_key: `otp-${RUN}-${i}` });
await p.waitForTimeout(4000);

// Preflight and rendering lab.
await p.goto(base + "#developer"); await p.waitForSelector("text=Preflight scanner");
await p.fill("#pf-html", `<html><body><table width="600" style="border-radius:12px;background-image:url(https://example.com/bg.png)"><tr><td style="display:flex;padding:24px">
<h1>Big summer sale!!!</h1><img src="http://cdn.example.com/hero.png"><p>Hi {{name}}, act now: limited time special promotion.</p>
<a href="https://bit.ly/3xYz">Shop now</a> <a href="https://shop-login.example.net/">www.frequentresearch.com</a></td></tr></table></body></html>`);
await p.fill("#pf-subject", "BIG SUMMER SALE!!!");
await p.click("[role=radio]:has-text('Campaign (bulk)')");
await p.selectOption("#pf-module", mod.id);
await p.click("text=Check this email"); await p.waitForSelector("text=Fix before sending");
await shot("d1-preflight");
await p.click("[role=radio]:has-text('Outlook for Windows')");
await p.locator("text=Rendering lab").scrollIntoViewIfNeeded(); await shot("d2-rendering-lab");

// Trace.
await p.click("[role=tab]:has-text('Trace a message')");
await p.fill("#trace-q", `otp-${RUN}-0`); await p.click("button:has-text('Find')");
await p.waitForSelector("text=Handed to a mail server after"); await shot("d3-trace");

// Simulator.
await p.click("[role=tab]:has-text('Simulator')"); await p.waitForSelector("text=Hard bounce");
await p.click("text=Hard bounce"); await p.click("text=Run simulation");
await p.waitForSelector("text=bounced", { timeout: 15000 }); await p.waitForTimeout(2500); await shot("d4-simulator");

// Replay: the endpoint was down; mark those calls as given up on, fix the endpoint, replay.
await db.query("UPDATE webhook_deliveries SET status = 'failed' WHERE module_id = $1 AND status = 'pending' AND sandbox_message_id IS NULL", [mod.id]);
await p.click("[role=tab]:has-text('Replay failures')"); await p.waitForSelector("text=Webhook calls");
await p.waitForSelector("td:has-text('message.accepted')"); await shot("d5-replay-failed");
hookStatus = 200;
await p.click("text=Replay failed webhook calls"); await p.waitForSelector("text=queued again");
await p.waitForTimeout(5000);
await p.click("[role=radio]:has-text('Delivered')"); await p.waitForSelector("text=replayed 1×");
await p.locator("button:has-text('Attempts') >> nth=0").click(); await p.waitForSelector("text=HTTP 200");
await shot("d6-replayed");

// SLA monitoring: the worker checks every minute.
await p.click("[role=tab]:has-text('SLA monitoring')"); await p.waitForSelector("text=Add an objective");
await p.fill("#sla-name", "OTP codes handed over in 10 s"); await p.selectOption("#sla-module", mod.id); await p.fill("#sla-min", "1"); await p.fill("#sla-alerts", "oncall@frequentresearch.example");
await p.click("text=Add objective"); await p.waitForSelector("article[aria-label='OTP codes handed over in 10 s']");
await p.selectOption("#sla-metric", "webhook_success"); await p.fill("#sla-name", "Webhooks answered"); await p.fill("#sla-target", "99"); await p.click("text=Add objective");
await p.waitForSelector("article[aria-label='Webhooks answered']");
await p.waitForTimeout(65_000); await p.click("[role=tab]:has-text('Trace a message')"); await p.click("[role=tab]:has-text('SLA monitoring')");
await p.waitForSelector("text=Meeting target"); await shot("d7-sla");

await b.close(); hooks.close(); await db.end();
if (errs.length) { console.error("Page errors:", errs); process.exit(1); }
console.log("Developer Centre: all steps passed");
