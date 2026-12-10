/**
 * Browser test of IP pools on the Mail Servers screen (platform team): creates a pool, adds addresses on two
 * deployed servers (rows written straight to the database; the wizard has its own test), pauses one, and checks an
 * organisation sees the pool and can pick it for a module.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-pools.mjs
 * The API needs PLATFORM_ADMIN_EMAILS=ops@sampmail.example.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const pg = require("pg");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
const RUN = Date.now(), PW = "a long enough passphrase", ADMIN = "ops@sampmail.example";
const fail = (m) => { throw new Error(m); };
const call = async (method, path, body, auth) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };
const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await db.query("DELETE FROM users WHERE email = $1", [ADMIN]);
await db.query("DELETE FROM ip_pools; DELETE FROM mail_servers WHERE hostname LIKE '%.pools.example'");
const tok = (await call("POST", "/auth/register", { email: ADMIN, name: "Platform Ops", password: PW })).body.token;
const org = (await call("POST", "/orgs", { name: `SampMail Ops ${RUN}` }, tok)).body.id;
const dom = (await call("POST", `/orgs/${org}/domains`, { name: `ops${RUN}.example` }, tok)).body;
await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [dom.id]);
await call("POST", `/orgs/${org}/modules`, { slug: "mfr-otp", name: "MyFrequentRewards OTP", fromName: "MFR", fromEmail: `verify@ops${RUN}.example`, hourlyLimit: 1000, dailyLimit: 10000 }, tok);
for (const [n, ip] of [["mta1", "203.0.113.21"], ["mta2", "203.0.113.22"]]) {
  await db.query(`INSERT INTO mail_servers (name, kind, hosting, region, purpose, hostname, ipv4, ssh_user, ssh_public_key, ssh_private_enc, sizing, security, config, status, deployed_version, deployed_at)
    VALUES ($1, 'shared', 'Hetzner', 'Falkenstein', 'transactional', $2, $3, 'root', 'ssh-ed25519 AAAA', 'x', '{}', '{}', '{}', 'deployed', 1, now())`, [n, `${n}.pools.example`, ip]);
}

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: Number(process.env.SCALE ?? 1) })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("dialog", (d) => d.accept());
const shot = async (n) => { await p.waitForTimeout(500); await p.screenshot({ path: `${OUT}/${n}.png`, fullPage: true }); };
await p.goto(base); await p.fill("#email", ADMIN); await p.fill("#password", PW); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [ADMIN]);
await p.reload(); await p.waitForSelector("text=Sign out"); await p.goto(base + "#servers"); await p.waitForSelector("text=Create mail server");
try { await p.click("role=tab[name='SampMail platform']", { timeout: 15000 }); } catch (e) { await shot("debug"); throw e; } await p.waitForSelector("#pools-h");
await p.fill("#pool-name", "otp-codes"); await p.selectOption("#pool-purpose", "otp"); await p.fill("#pool-desc", "Sign-in codes for every Sampledge product");
await p.click("text=Create pool"); await p.waitForSelector("text=Pool otp-codes created.");
for (const [srv, ip] of [["mta1", "203.0.113.21"], ["mta2", "203.0.113.22"]]) {
  await p.click("[aria-label='Pool otp-codes'] >> text=Add address");
  await p.selectOption("#pool-server", { label: `${srv} (${srv}.pools.example)` }); await p.fill("#pool-ip", ip); await p.fill("#pool-ehlo", `${srv}.pools.example`);
  await p.click("[aria-label='Pool otp-codes'] button:text-is('Add')"); await p.waitForSelector(`text=Deploy ${srv}.pools.example to start sending from ${ip}`);
}
await p.waitForSelector("text=Deploy server to use");
// As if both servers were deployed with the pool (the deploy itself is covered by servers.test.ts).
await db.query("UPDATE pool_ips SET deployed_at = now()");
await p.reload(); await p.waitForSelector("text=Create mail server"); await p.click("role=tab[name='SampMail platform']"); await p.waitForSelector("span.chip:text-is('Sending')");
await p.click("tr:has-text('203.0.113.22') >> text=Pause"); await p.waitForSelector("text=203.0.113.22 paused");
await p.locator("#pools-h").scrollIntoViewIfNeeded(); await shot("p1-platform-pools");

await p.click(`role=tab[name='SampMail Ops ${RUN}']`); await p.waitForSelector("#opools-h");
await p.selectOption("[aria-label='Pool for MyFrequentRewards OTP']", { label: "otp-codes" });
await p.waitForSelector("text=MyFrequentRewards OTP now sends from otp-codes.");
await p.locator("#opools-h").scrollIntoViewIfNeeded(); await shot("p2-org-module-pool");
const m = (await db.query("SELECT pool_id FROM mail_modules WHERE slug = 'mfr-otp' AND org_id = $1", [org])).rows[0];
if (!m.pool_id) fail("module pool not saved");
if (errs.length) fail("page errors: " + errs.join("; "));
await b.close(); await db.end();
console.log("live-pools: ok");
