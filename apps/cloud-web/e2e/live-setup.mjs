/**
 * Browser test of Magic Setup (plain words → a plan → real changes), Business Blueprints, the industry workspace on
 * Home, and the Safe Playground (a practice organisation whose mail is captured, not sent).
 *   WEB_URL=… DATABASE_URL=… node e2e/live-setup.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
p.on("dialog", (d) => d.accept());
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
const shot = async (n, full = false) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");

// Magic Setup: plain words become a plan of real steps.
await p.goto(base + "#setup"); await p.waitForSelector("h1:has-text('Magic Setup')");
await p.fill("#magic-text", `Set up ${DOMAIN} with mailboxes for Anita, Ravi and Meena and a support inbox.`);
await p.click("text=Make a plan"); await p.waitForSelector("role=region[name='Your plan']");
for (const who of ["Anita", "Ravi", "Meena"]) await p.waitForSelector(`text=Mailbox for ${who}`);
await shot("s1-magic-plan");
await p.click("text=Run the ticked steps");
// The domain is connected first; mailboxes wait for its DNS. No DNS here, so mark it verified, then run the rest.
for (let i = 0; i < 60 && !(await db.query("SELECT 1 FROM domains WHERE name = $1", [DOMAIN])).rowCount; i++) await p.waitForTimeout(500);
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.waitForTimeout(1500);
if (await p.locator("button:has-text('Run the ticked steps'):not([disabled])").count()) await p.click("text=Run the ticked steps");
for (let i = 0; i < 60 && (await db.query("SELECT 1 FROM mailboxes WHERE address LIKE $1", [`%@${DOMAIN}`])).rowCount < 3; i++) await p.waitForTimeout(500);
const boxes = (await db.query("SELECT address FROM mailboxes WHERE address LIKE $1 ORDER BY address", [`%@${DOMAIN}`])).rows.map((r) => r.address);
for (const who of ["anita", "meena", "ravi"]) if (!boxes.includes(`${who}@${DOMAIN}`)) fail(`mailbox ${who} not created: ${boxes}`);
await shot("s2-magic-done", true);

// Business Blueprints, and the industry workspace they set.
await p.click("role=tab[name='Business Blueprints']"); await p.waitForSelector("text=Market research");
await shot("s3-blueprints", true);
await p.locator("article, section, div").filter({ hasText: /^Market research/ }).first();
await p.click(":nth-match(:text('Use this blueprint'), 1)"); await p.waitForSelector("role=region[name='Your plan'] >> text=workspace");
await p.click("text=Run the ticked steps");
for (let i = 0; i < 60 && !(await db.query("SELECT industry FROM organisations WHERE name = $1", [`Frequent Research ${RUN}`])).rows[0]?.industry; i++) await p.waitForTimeout(500);
await shot("s3b-blueprint-run", true);
await p.goto(base + "#"); await p.waitForSelector("h2:has-text('workspace')");
await p.locator("h2:has-text('workspace')").first().evaluate((e) => e.scrollIntoView({ block: "center" }));
await shot("s4-industry-workspace");

// Safe Playground: a practice organisation, a practice domain, mail captured instead of sent.
await p.goto(base + "#playground"); await p.waitForSelector("h1:has-text('Safe Playground')");
await shot("s5-playground");
await p.click("text=Open a practice organisation");
await p.waitForSelector("text=Practice organisation.", { timeout: 30000 });
await shot("s6-practice-home");
await p.goto(base + "#domains"); await p.fill("#new-domain", "realcompany.com"); await p.click("text=Add domain");
await p.waitForSelector("text=ending in .example or .test");
await p.goto(base + "#playground"); await p.waitForSelector("text=Your practice organisations");
await p.waitForSelector("text=open now");
if (errs.length) fail("browser errors: " + errs.join(" | "));
console.log("live-setup: ok");
await db.end(); await b.close();
