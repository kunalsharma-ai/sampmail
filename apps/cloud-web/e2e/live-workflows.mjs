/**
 * Browser test of the workflow builder against a running Core API (AI_BASE_URL pointing at e2e/ai-stub.mjs,
 * workers running) and e2e/smtp-sink.mjs: draft a flow from a description, drag a step in from the palette,
 * re-point a branch, catch a backwards branch, save, switch on, and watch people take different branches.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-workflows.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `flow${RUN}.example`, PEOPLE = `w${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n, full = false) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const orgId = (await db.query("SELECT org_id FROM domains WHERE name = $1", [DOMAIN])).rows[0].org_id;
const H = { "content-type": "application/json", authorization: `Bearer ${token}` };
const mod = await fetch(`${API}/v1/orgs/${orgId}/modules`, { method: "POST", headers: H, body: JSON.stringify({ slug: "flows", name: "Flows", fromEmail: `hello@${DOMAIN}`, fromName: "Frequent Research", hourlyLimit: 1000, dailyLimit: 10000 }) });
if (mod.status !== 201) fail("module " + mod.status);
const list = await (await fetch(`${API}/v1/orgs/${orgId}/lists`, { method: "POST", headers: H, body: JSON.stringify({ name: "Panel members" }) })).json();

// Draft from a description.
await p.goto(base + "#automation"); await p.click("text=Create automation");
await p.fill("#au-describe", "When someone joins “panel members”, welcome them with their first survey, wait 3 days, and if they didn't open it send a reminder. If they did, set stage to engaged.");
await p.click("text=Draft the flow"); await p.waitForSelector("text=Check every step and email before you switch it on.");
if ((await p.inputValue("#au-name")) !== "Panel welcome series") fail("name not drafted");
await p.waitForSelector("[aria-label='Workflow'] >> text=Yes → go to step 5");
await shot("w1-drafted", true);

// Drag an End step from the palette to just after the reminder (between steps 4 and 5).
await p.dragAndDrop("[aria-label='Add End step']", "li[aria-label^='Step 4:']");
await p.waitForSelector("li[aria-label='Step 5: End']");
// The opener branch still points at "Set stage", now step 6.
await p.waitForSelector("[aria-label='Workflow'] >> text=Yes → go to step 6", { timeout: 5000 }).catch(async (e) => { await shot("debug", true); throw e; });
// Moving "Set stage" above the check makes its branch point backwards: flagged, and saving is blocked.
await p.click("[aria-label='Move step 6 up']"); await p.click("[aria-label='Move step 5 up']"); await p.click("[aria-label='Move step 4 up']");
await p.waitForSelector("text=Branches can only go to a later step.");
await shot("w2-backwards-branch", true);
if (await p.isEnabled("button:has-text('Save')")) fail("save should be blocked");
await p.click("[aria-label='Move step 3 down']"); await p.click("[aria-label='Move step 4 down']"); await p.click("[aria-label='Move step 5 down']");
await p.waitForSelector("[aria-label='Workflow'] >> text=Yes → go to step 6", { timeout: 5000 }).catch(async (e) => { await shot("debug", true); throw e; });
// Inspect the check, and send openers to the end of the flow after tagging them.
await p.click("li[aria-label^='Step 3:']");
await p.waitForSelector("#wf-check");
await shot("w3-branch-settings", true);
await p.click("button:has-text('Save')"); await p.waitForSelector("text=Saved. Switch it on when you're ready.");
await p.click("text=Switch on"); await p.waitForSelector("text=Switched on.");

// Two people join; one opens the welcome, one doesn't.
await fetch(`${API}/v1/orgs/${orgId}/lists/${list.id}/import`, { method: "POST", headers: H, body: JSON.stringify({ csv: `email,name\nanita@${PEOPLE},Anita Rao\nravi@${PEOPLE},Ravi Kumar\n`, fileName: "p.csv", consent: true }) });
for (let i = 0; i < 20; i++) { const n = (await db.query("SELECT count(*)::int AS n FROM messages m JOIN automations a ON a.id = m.automation_id WHERE a.org_id = $1", [orgId])).rows[0].n; if (n >= 2) break; await new Promise((r) => setTimeout(r, 1000)); }
const welcome = (await db.query("SELECT m.id, m.to_email, m.html FROM messages m JOIN automations a ON a.id = m.automation_id WHERE a.org_id = $1", [orgId])).rows;
const pixel = /<img src="(http:\/\/127\.0\.0\.1:4100\/v1\/t\/o\/[^"]+)"/.exec(welcome.find((w) => w.to_email.startsWith("anita")).html)?.[1];
if (!pixel) fail("no open pixel in the automation email");
await (await fetch(pixel)).arrayBuffer();
await db.query("UPDATE automation_runs r SET next_at = now() FROM automations a WHERE a.id = r.automation_id AND a.org_id = $1 AND r.status = 'active'", [orgId]);
for (let i = 0; i < 20; i++) { const n = (await db.query("SELECT count(*)::int AS n FROM automation_runs r JOIN automations a ON a.id = r.automation_id WHERE a.org_id = $1 AND r.status = 'completed'", [orgId])).rows[0].n; if (n >= 2) break; await new Promise((r) => setTimeout(r, 1000)); }
await p.reload(); await p.waitForSelector("text=Panel welcome series"); await p.click("text=Panel welcome series");
await p.waitForSelector("text=yes: step 6, no: carry on");
await p.click(`text=ravi@${PEOPLE}`); await p.waitForSelector("text=No: opened an email from this workflow, so carry on.");
await shot("w4-results", true);
const stage = (await db.query("SELECT email, attributes->>'stage' AS s FROM contacts WHERE email LIKE $1 ORDER BY email", [`%@${PEOPLE}`])).rows;
if (stage[0].s !== "engaged" || stage[1].s) fail("branches: " + JSON.stringify(stage));
await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live-workflows: all checks passed");
