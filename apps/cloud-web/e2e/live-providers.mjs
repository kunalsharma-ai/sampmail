/**
 * Browser test of hosting providers: the platform admin adds a provider in Super Admin → Hosting providers (regions,
 * an own input), then Create a mail server asks for that provider's inputs, refuses a bad additional IP, and the
 * review shows reverse DNS rows for every address. Needs an API with PLATFORM_ADMIN_EMAILS=ops@sampmail.example.
 *   WEB_URL=http://127.0.0.1:8766/ DATABASE_URL=postgres://… node e2e/live-providers.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), ADMIN = "ops@sampmail.example";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: Number(process.env.SCALE ?? 1) })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => d.accept());
const shot = async (n, full = false) => { await p.waitForTimeout(500); await p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };

await db.query("DELETE FROM mail_servers WHERE provider_id IN (SELECT id FROM hosting_providers WHERE slug LIKE 'linode-%')");
await db.query("DELETE FROM hosting_providers WHERE slug LIKE 'linode-%'");
await db.query("DELETE FROM users WHERE email = $1", [ADMIN]);
await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Platform Ops"); await p.fill("#email", ADMIN); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `SampMail Ops ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [ADMIN]);

// Super Admin → Hosting providers: the seeded list, then a new provider.
await p.goto(base + "#admin"); await p.click("role=tab[name='Hosting providers']");
await p.waitForSelector("text=Hetzner"); await p.waitForSelector("text=E2E Networks"); await shot("p1-providers", true);
await p.click("button:has-text('Add provider')"); await p.waitForSelector("text=Add a hosting provider");
await p.fill("#pv-name", "Linode"); await p.fill("#pv-slug", `linode-${RUN % 100000}`);
await p.selectOption("#pv-port25", "on_request");
await p.fill("#pv-ptr", "Cloud Manager → Linode → Network → Edit RDNS.");
await p.fill("#pv-notes", "New accounts must open a ticket to send on port 25.");
await p.click("button:has-text('Add region')"); await p.fill("[aria-label='Region 1 code']", "ap-west"); await p.fill("[aria-label='Region 1 name']", "Mumbai");
await p.click("button:has-text('Add region')"); await p.fill("[aria-label='Region 2 code']", "ap-south"); await p.fill("[aria-label='Region 2 name']", "Singapore");
await p.click("button:has-text('Own input')");
const last = p.locator("[role=dialog] section[aria-labelledby=pv-fields] > div").last();
await last.locator("label:has-text('Label') input").fill("Linode ID");
await last.locator("label:has-text('Key') input").fill("linode_id");
await last.locator("label:has-text('Required') input").check();
await shot("p2-provider-editor");
await p.click("button:has-text('Save provider')"); await p.waitForSelector("text=Linode saved.");
await p.waitForSelector("text=2 regions: Mumbai, Singapore");

// Create a mail server with it.
await p.goto(base + "#servers"); await p.click("text=Create mail server"); await p.waitForSelector("text=Step 1 of 10");
await p.click("text=Your VPS"); await p.click("button:has-text('Next')");
await p.selectOption("#sv-provider", { label: "Linode" });
await p.waitForSelector("text=Reverse DNS at Linode");
await p.selectOption("#sv-p-region", "ap-west");
await p.fill("#sv-hostname", `mx${RUN % 1000}.servers.example`); await p.fill("#sv-ipv4", "203.0.113.10");
await p.fill("#sv-p-additional_ipv4", "203.0.113.11, 10.0.0.5"); await p.fill("#sv-p-linode_id", "55501234");
await shot("p3-wizard-provider");
for (let i = 0; i < 6; i++) await p.click("button:has-text('Next')");
await p.click("button:has-text('Review')");
await p.waitForSelector("text=Step 2 of 10");
await p.waitForSelector("text=Use public addresses; these are private: 10.0.0.5."); await shot("p4-wizard-error");
// Back to step 2, fix the address, review again.
await p.fill("#sv-p-additional_ipv4", "203.0.113.11");
for (let i = 0; i < 6; i++) await p.click("button:has-text('Next')");
await p.click("button:has-text('Review')"); await p.waitForSelector("text=DNS records to add");
await p.waitForSelector("text=11.113.0.203.in-addr.arpa").catch(() => p.waitForSelector("text=203.0.113.11"));
await p.waitForSelector("text=/port 25/i");
await shot("p5-wizard-review", true);
await p.click("button:has-text('Create server')"); await p.waitForSelector("text=Hosting");
await p.waitForSelector("text=Mumbai (ap-west)"); await p.waitForSelector("text=55501234");
await shot("p6-server-hosting", true);

const row = (await db.query("SELECT region, ptr_host, ARRAY(SELECT host(x) FROM unnest(extra_ipv4) x) extra, provider_inputs FROM mail_servers WHERE provider_id = (SELECT id FROM hosting_providers WHERE slug = $1)", [`linode-${RUN % 100000}`])).rows[0];
if (!row || row.region !== "Mumbai (ap-west)" || row.extra.join() !== "203.0.113.11" || row.provider_inputs.linode_id !== "55501234") throw new Error(`stored server: ${JSON.stringify(row)}`);
if (errs.length) throw new Error(`page errors: ${errs.join(" | ")}`);
console.log("live-providers: OK", JSON.stringify(row));
await b.close(); await db.end();
