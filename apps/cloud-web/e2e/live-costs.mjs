/**
 * Browser test of Cost intelligence (Billing → Cost intelligence) against a Cloud API (SAMPMAIL_PRODUCT=cloud):
 * a paid plan with spare seats, an idle mailbox, two applications sending, and the suggestions they lead to.
 *   WEB_URL=… API_URL=… DATABASE_URL=… node e2e/live-costs.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `acme${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/", API = (process.env.API_URL ?? "http://127.0.0.1:4000") + "/v1";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const meta = await (await fetch(API + "/meta")).json();
if (!meta.billing) fail("the API must run as SampMail Cloud (SAMPMAIL_PRODUCT=cloud)");

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message));
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@acme.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Acme Retail ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
const org = (await db.query("SELECT id FROM organisations WHERE name = $1", [`Acme Retail ${RUN}`])).rows[0].id;
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const call = async (method, path, body) => (await fetch(API + path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) })).json();

const d = await call("POST", `/orgs/${org}/domains`, { name: DOMAIN });
await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.id]);
for (const l of ["anita", "ravi", "meena"]) await call("POST", `/orgs/${org}/mailboxes`, { domainId: d.id, localPart: l, name: l, password: "a long mailbox passphrase", quotaMb: 1024 });
await db.query("UPDATE mailboxes SET created_at = now() - interval '45 days' WHERE address = $1", [`ravi@${DOMAIN}`]);
const mk = async (b) => { const r = await call("POST", `/orgs/${org}/modules`, b); if (!r.id) fail("module: " + JSON.stringify(r)); return r.id; };
const shop = await mk({ slug: "shop", name: "Online shop", fromEmail: `orders@${DOMAIN}`, fromName: "Acme", hourlyLimit: 100000, dailyLimit: 100000 });
const otp = await mk({ slug: "otp", name: "Login codes", fromEmail: `otp@${DOMAIN}`, fromName: "Acme", hourlyLimit: 100000, dailyLimit: 100000 });
const news = await mk({ slug: "news", name: "Newsletter", fromEmail: `news@${DOMAIN}`, fromName: "Acme", hourlyLimit: 100000, dailyLimit: 100000 });
await db.query(`UPDATE subscriptions SET status = 'active', plan_id = 'business', seats = 10, billing_cycle = 'monthly', current_period_start = now() - interval '12 days', current_period_end = now() + interval '18 days' WHERE org_id = $1`, [org]);
await db.query(`INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, created_at)
  SELECT $1, CASE WHEN g % 10 < 6 THEN $2::uuid WHEN g % 10 < 9 THEN $3::uuid ELSE $4::uuid END, 'x', 'p' || g || '@people.example', 's', 'h', 't', $5 || g,
         CASE WHEN g % 40 = 0 THEN 'bounced' ELSE 'accepted' END, now() - (g % 12) * interval '1 day' FROM generate_series(1, 9000) g`, [org, shop, otp, news, `cost-${RUN}-`]);
for (const [i, n] of [[1, 6200], [2, 7400], [3, 8100], [4, 6900], [5, 7700]]) await db.query(`INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, created_at)
  SELECT $1, $2, 'x', 'h' || g || '@people.example', 's', 'h', 't', $3 || g, 'accepted', date_trunc('month', now()) - make_interval(months => $4) + interval '3 days' FROM generate_series(1, $5::int) g`, [org, shop, `hist-${RUN}-${i}-`, i, n]);

await p.goto(base + "#billing"); await p.click("role=tab[name='Cost intelligence']");
await p.waitForSelector("[data-testid=costs] >> text=Suggestions");
await p.waitForSelector("text=paid seats without a mailbox");
await p.waitForSelector("text=Yearly billing costs less");
await p.waitForSelector(`text=ravi@${DOMAIN}`);
await p.waitForSelector("text=On course to run out of sends");
await p.waitForSelector("role=region[name='Cost by application'] >> text=Online shop");
await p.waitForTimeout(600); await p.screenshot({ path: `${OUT}/c1-costs.png`, fullPage: true });
if (errs.length) fail(errs.join(" | "));
console.log("live-costs: ok");
await db.end(); await b.close();
