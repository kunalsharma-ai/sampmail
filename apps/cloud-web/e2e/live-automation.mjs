/**
 * Browser test of Automation against a running Core API (PUBLIC_API_URL set, workers running) and e2e/smtp-sink.mjs:
 * build a welcome automation for a list and an event automation, switch them on, start people (list join, the events
 * API with a module key, and by hand), and check the emails arrived and the history shows each step.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… MAIL_DIR=/tmp/mail node e2e/live-automation.mjs
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `life${RUN}.example`, PEOPLE = `a${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const mails = (rcpt) => existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.startsWith(`${rcpt}.`)).map((f) => readFileSync(`${MAIL_DIR}/${f}`, "utf8")) : [];
const subjects = (rcpt) => mails(rcpt).map((m) => /^Subject: (.*)$/m.exec(m)?.[1]).sort();
const until = async (fn, what, ms = 40_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 500)); } fail(`timed out: ${what}`); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const orgId = (await db.query("SELECT org_id FROM domains WHERE name = $1", [DOMAIN])).rows[0].org_id; await db.end();
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const call = async (method, path, body, auth = token) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${auth}` }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };
const mod = (await call("POST", `/orgs/${orgId}/modules`, { slug: "lifecycle", name: "Lifecycle", fromEmail: `hello@${DOMAIN}`, fromName: "Turn2Opinion", hourlyLimit: 1000, dailyLimit: 10000 })).body;
const key = (await call("POST", `/orgs/${orgId}/modules/${mod.id}/keys`, { name: "T2O app" })).body.key;
const list = (await call("POST", `/orgs/${orgId}/lists`, { name: "New panellists" })).body;

// 1. Welcome automation for the list, built in the app.
await p.goto(base + "#automation"); await p.waitForSelector("text=No automations yet");
await p.click("text=Create automation");
await p.fill("#au-name", "Welcome series");
await p.fill("#st-0-subject", "Welcome, {{first_name}}");
await p.fill("#st-0-html", "<p>Glad you joined, {{first_name}}.</p>");
await p.click("role=button[name=Email]");
await p.selectOption("#st-1-to", "team"); await p.fill("#st-1-addr", `ops@${PEOPLE}`); await p.fill("#st-1-subject", "New panellist: {{email}}"); await p.fill("#st-1-html", "<p>{{name}} joined.</p>");
await shot("a1-editor");
await p.click("role=button[name=Save]"); await p.waitForSelector("text=Saved. Switch it on when you're ready.");
await p.click("role=button[name='Switch on']"); await p.waitForSelector("text=Switched on.");
const added = await call("POST", `/orgs/${orgId}/lists/${list.id}/members`, { email: `anita@${PEOPLE}`, name: "Anita Rao", consent: true });
if (added.body.automationsStarted !== 1) fail("joining didn't start the automation");
await until(() => subjects(`anita@${PEOPLE}`).length === 1 && subjects(`ops@${PEOPLE}`).length === 1, "welcome + team emails");
if (subjects(`anita@${PEOPLE}`)[0] !== "Welcome, Anita") fail("welcome subject " + subjects(`anita@${PEOPLE}`)[0]);
await p.waitForSelector("role=region[name=People] >> .chip:has-text(\"Finished\")", { timeout: 15_000 });
await p.click(`role=region[name=People] >> text=anita@${PEOPLE}`);
await p.waitForSelector(`text=Queued email “Welcome, {{first_name}}” to anita@${PEOPLE}.`);
await shot("a2-welcome-running");

// 2. Event automation, started by the app's API key and by hand.
await p.click("text=All automations"); await p.click("text=Create automation");
await p.fill("#au-name", "Registration"); await p.check("label:has-text('When one of your apps reports an event') input"); await p.fill("#au-event", "user.registered");
await p.fill("#st-0-subject", "Your panel ID is {{panel_id}}"); await p.fill("#st-0-html", "<p>Hi {{first_name}}, your ID is {{panel_id}}.</p>");
await p.click("role=button[name=Check]"); await p.selectOption("#st-1-check", "data_equals"); await p.fill("#st-1-field", "country"); await p.fill("#st-1-value", "IN");
await p.click("role=button[name=Email]"); await p.fill("#st-2-subject", "Rewards in India"); await p.fill("#st-2-html", "<p>Redeem in rupees.</p>");
await p.click("role=button[name='Move step 3 up']"); await p.click("role=button[name='Move step 2 down']");
await p.click("role=button[name=Save]"); await p.waitForSelector("text=Saved. Switch it on when you're ready.");
await p.click("role=button[name='Switch on']"); await p.waitForSelector("text=Switched on.");
const ev = await call("POST", "/events", { event: "user.registered", email: `priya@${PEOPLE}`, name: "Priya", data: { panel_id: "P-1001", country: "IN" } }, key);
if (ev.status !== 202 || ev.body.started !== 1) fail("events API " + JSON.stringify(ev));
await p.fill("#en-email", `john@${PEOPLE}`); await p.fill("#en-name", "John"); await p.fill("#en-data", "panel_id=P-1002\ncountry=US");
await p.click("role=button[name=Start]"); await p.waitForSelector(`text=Started for john@${PEOPLE}.`);
await until(() => subjects(`priya@${PEOPLE}`).length === 2 && subjects(`john@${PEOPLE}`).length === 1, "event emails");
if (subjects(`priya@${PEOPLE}`).join("|") !== "Rewards in India|Your panel ID is P-1001") fail("priya got " + subjects(`priya@${PEOPLE}`));
if (subjects(`john@${PEOPLE}`).join("|") !== "Your panel ID is P-1002") fail("john got " + subjects(`john@${PEOPLE}`));
await p.waitForSelector("text=country wasn't “IN”.", { timeout: 15_000 });
await shot("a3-event-automation");
await p.click("role=button[name=Pause]"); await p.waitForSelector("text=Paused. Nobody moves on until you switch it back on.");
await p.click("text=All automations"); await p.waitForSelector("role=button[name='Open automation Welcome series']");
await shot("a4-list");

await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(400);
await p.click("role=button[name='Open automation Registration']"); await p.waitForSelector("text=Steps");
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("a5-mobile");
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live automation flow OK");
