/**
 * Browser test of the Marketplace: browse and preview, add an email design and an automation (arrives as a draft),
 * review, share a design, and approve it as the platform team (API run with PLATFORM_ADMIN_EMAILS=ops@sampmail.example).
 *   WEB_URL=… API_URL=… DATABASE_URL=… node e2e/live-marketplace.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/", API = (process.env.API_URL ?? "http://127.0.0.1:4000") + "/v1";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
p.on("dialog", (d) => d.accept());
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
const shot = async (n, full = false) => { await p.waitForTimeout(700); await p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
const org = (await db.query("SELECT id FROM organisations WHERE name = $1", [`Frequent Research ${RUN}`])).rows[0].id;
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const call = async (method, path, body) => (await fetch(API + path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) })).json();
const d = await call("POST", `/orgs/${org}/domains`, { name: DOMAIN });
await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.id]);
await call("POST", `/orgs/${org}/modules`, { slug: "shop", name: "Online shop", fromEmail: `shop@${DOMAIN}`, fromName: "FR", hourlyLimit: 1000, dailyLimit: 10000 });

await p.goto(base + "#marketplace"); await p.waitForSelector("h1:has-text('Marketplace')");
await p.waitForSelector("role=button[name='Welcome email, Email design']");
await shot("k1-marketplace", true);

await p.click("role=button[name='Survey invitation, Email design']");
await p.waitForSelector("iframe[title='Preview of Survey invitation']");
await shot("k2-preview");
await p.click("text=Add to my organisation"); await p.waitForSelector("h1:has-text('Templates'), h1:has-text('Template')");
if (!(await db.query("SELECT 1 FROM design_templates WHERE org_id = $1 AND name = 'Survey invitation'", [org])).rowCount) fail("design not added");

await p.goto(base + "#marketplace"); await p.click("role=button[name='Automations']").catch(() => p.click("text=Automations"));
await p.click("role=button[name='Abandoned cart, Automation']"); await p.waitForSelector("text=Wait 1 hours");
await p.click("text=Add to my organisation");
for (let i = 0; i < 20 && !(await db.query("SELECT 1 FROM automations WHERE org_id = $1 AND status = 'draft'", [org])).rowCount; i++) await p.waitForTimeout(300);
if (!(await db.query("SELECT 1 FROM automations WHERE org_id = $1 AND status = 'draft' AND event_name = 'cart.abandoned'", [org])).rowCount) fail("automation not added as draft");

await p.goto(base + "#marketplace"); await p.click("role=button[name='Survey invitation, Email design']");
await p.click("text=Review it"); await p.selectOption("[aria-label=Rating]", "5"); await p.fill("[aria-label='Your review']", "Panellists liked it.");
await p.click("text=Post review"); await p.waitForSelector("text=Thanks for the review.");

// Share a design, then approve it as the platform team.
await p.click("role=tab[name='Share yours']"); await p.waitForSelector("role=form[name=Publish]");
await p.fill("#pub-title", `FR panel invite ${RUN}`); await p.fill("#pub-summary", "How we invite panellists to a new survey."); await p.selectOption("#pub-cat", "Market research");
await p.click("text=Send for review"); await p.waitForSelector("text=In review");
await shot("k3-share", true);
await ctx.clearCookies(); await p.evaluate(() => sessionStorage.clear());
await db.query("DELETE FROM users WHERE email = 'ops@sampmail.example' AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id)").catch(() => null);
const reg = await (await fetch(API + "/auth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "ops@sampmail.example", name: "Ops", password: "a long enough passphrase" }) })).json();
const ops = reg.token ?? (await (await fetch(API + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "ops@sampmail.example", password: "a long enough passphrase" }) })).json()).token;
await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
const queue = await (await fetch(API + "/platform/marketplace", { headers: { authorization: `Bearer ${ops}` } })).json();
const mine = queue.find((l) => l.title === `FR panel invite ${RUN}`) ?? fail("not in the review queue: " + JSON.stringify(queue).slice(0, 200));
await fetch(`${API}/platform/marketplace/${mine.id}/decision`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ops}` }, body: JSON.stringify({ approve: true }) });
await p.evaluate((t) => sessionStorage.setItem("sampmail.session", t), token);
await p.goto(base + "#marketplace"); await p.reload(); await p.fill("[aria-label='Search the marketplace']", `FR panel invite ${RUN}`);
await p.waitForSelector(`role=button[name='FR panel invite ${RUN}, Email design'] >> text=Community`);
if (errs.length) fail(errs.join(" | "));
console.log("live-marketplace: ok");
await db.end(); await b.close();
