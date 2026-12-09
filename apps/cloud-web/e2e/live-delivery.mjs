/**
 * Browser test of the live delivery report against a running Core API and e2e/smtp-sink.mjs: send real emails through
 * a module, record some bounces and a spam report the way the bounce handler would, and check the report shows them.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-delivery.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `rep${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const until = async (fn, what, ms = 40_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 500)); } fail(`timed out: ${what}`); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n, full = true) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const orgId = (await db.query("SELECT org_id FROM domains WHERE name = $1", [DOMAIN])).rows[0].org_id;
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const call = async (method, path, body, auth = token) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${auth}` }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };

// Empty state first.
await p.goto(base + "#delivery"); await p.waitForSelector("text=No emails in this period.");

const otp = (await call("POST", `/orgs/${orgId}/modules`, { slug: "otp", name: "MFR OTP", fromEmail: `otp@${DOMAIN}`, fromName: "MFR", hourlyLimit: 5000, dailyLimit: 50000 })).body;
const news = (await call("POST", `/orgs/${orgId}/modules`, { slug: "news", name: "Newsletter", fromEmail: `news@${DOMAIN}`, fromName: "MFR", hourlyLimit: 5000, dailyLimit: 50000 })).body;
const key = (await call("POST", `/orgs/${orgId}/modules/${otp.id}/keys`, { name: "MFR" })).body.key;
// Real sends through the relay.
for (let i = 0; i < 5; i++) {
  const r = await call("POST", "/send", { to: `user${i}@gmail.com`, content: { subject: "Your code", html: "<p>123456</p>" }, vars: {}, idempotency_key: `rep-${RUN}-${i}` }, key);
  if (r.status !== 202) fail("send " + JSON.stringify(r.body));
}
await until(async () => (await db.query("SELECT count(*)::int n FROM messages WHERE module_id = $1 AND status = 'accepted'", [otp.id])).rows[0].n === 5, "5 accepted");
// Earlier outcomes, as the delivery worker and bounce handler leave them.
const rec = (n, status, mod, domain, resp, ago) => db.query(
  `INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, relay_response, created_at)
   SELECT $1, $2, '(content)', 'p' || g || '-' || $3 || '@' || $4, 's', 'h', 't', gen_random_uuid()::text, $3, $5, now() - ($6 || ' hours')::interval - (g % 7 + 1 || ' days')::interval
     FROM generate_series(1, $7) g`, [orgId, mod, status, domain, resp, String(ago), n]);
await rec(400, "accepted", otp.id, "gmail.com", null, 2);
await rec(180, "accepted", news.id, "yahoo.com", null, 3);
await rec(120, "accepted", news.id, "outlook.com", null, 3);
await rec(14, "bounced", news.id, "old-isp.example", "550 5.1.1 <x@old-isp.example>: Recipient address rejected: User unknown", 4);
await rec(3, "failed", news.id, "outlook.com", "550 5.7.606 Access denied, banned sending IP [203.0.113.9]", 5);
await rec(2, "complained", news.id, "yahoo.com", null, 6);
await db.query("INSERT INTO suppressions (org_id, email, reason) SELECT $1, 'p' || g || '@old-isp.example', 'hard_bounce' FROM generate_series(1, 14) g", [orgId]);
await db.end();

await p.reload(); await p.waitForSelector("text=Per day");
const body = async () => (await p.textContent("main")) ?? "";
let t = await body();
for (const want of ["Emails made", "724", "Handed over", "Why emails bounced or failed", "5.1.1", "The address doesn't exist", "5.7.606", "old-isp.example", "Address doesn't exist"]) if (!t.includes(want)) fail(`missing ${want}`);
if (!/Spam complaints are 0\.28%/.test(t)) fail("complaint warning: " + t.slice(0, 600));
await shot("d1-report");

// Only the newsletter sender.
await p.selectOption("#rep-mod", news.id); await p.waitForFunction(() => document.querySelector("main")?.textContent?.includes("319"));
t = await body();
if (!t.includes("Bounce rate")) fail("tiles");
if (t.includes("gmail.com")) fail("filter leaked the OTP sender's domains");
await shot("d2-newsletter");

// The last 24 hours: only the 5 real sends.
await p.selectOption("#rep-mod", ""); await p.selectOption("#rep-days", "1");
await p.waitForSelector("text=Fewer than 100 emails handed over");
await shot("d3-24h", false);

// Mobile.
await p.setViewportSize({ width: 390, height: 844 }); await p.selectOption("#rep-days", "30"); await p.waitForSelector("text=Per day");
await shot("d4-mobile");
if (errs.length) fail("console errors: " + errs.join(" | "));
await b.close();
console.log("live-delivery: ok");
