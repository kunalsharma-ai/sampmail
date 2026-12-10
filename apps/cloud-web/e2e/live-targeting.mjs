/**
 * Browser test of campaign targeting against a running Core API (PUBLIC_API_URL set, workers running) and
 * e2e/smtp-sink.mjs as the relay: import contacts with fields and time zones, build a segment with a live count,
 * write an A/B campaign to the segment, send the test group, count a click, pick the winner, and schedule a
 * campaign by time zone.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… MAIL_DIR=/tmp/mail node e2e/live-targeting.mjs
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `news${RUN}.example`, PEOPLE = `p${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const orgId = (await db.query("SELECT org_id FROM domains WHERE name = $1", [DOMAIN])).rows[0].org_id;
const mod = await fetch(`${API}/v1/orgs/${orgId}/modules`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify({ slug: "newsletter", name: "Newsletter", fromEmail: `hello@${DOMAIN}`, fromName: "Frequent Research", hourlyLimit: 1000, dailyLimit: 10000 }) });
if (mod.status !== 201) fail("module " + mod.status + (await mod.text()));

// 60 panel members: 40 in India (Asia/Kolkata), 20 in the UK (Europe/London), with an age column.
const rows = Array.from({ length: 60 }, (_, i) => i < 40 ? `in${i}@${PEOPLE},Person ${i},India,${20 + (i % 30)},Asia/Kolkata` : `uk${i}@${PEOPLE},Person ${i},United Kingdom,${25 + (i % 20)},Europe/London`);
await p.goto(base + "#campaigns"); await p.waitForSelector("text=No campaigns yet");
await p.click("role=tab[name='Contact lists']");
await p.fill("#ls-new", "Panel members"); await p.click("text=Create list"); await p.waitForSelector("text=List “Panel members” created.");
await p.click("text=Import CSV");
await p.setInputFiles("#im-file", { name: "panel.csv", mimeType: "text/csv", buffer: Buffer.from(`email,name,country,age,timezone\n${rows.join("\n")}\n`) });
await p.check("text=Everyone in this file agreed"); await p.click("form >> role=button[name=Import]");
await p.waitForSelector("text=60 added."); await p.click("role=button[name=Close]");
await p.waitForSelector("text=/Asia\/Kolkata · .*country: India/", { timeout: 8000 }).catch(async (e) => { await shot("debug"); throw e; });
await shot("t1-contact-fields");

// Segment with a live count.
await p.click("role=tab[name=Segments]"); await p.waitForSelector("text=No segments yet");
await p.click("text=Create segment");
await p.fill("#sg-name", "India panel");
await p.fill("#sg-a0", "country"); await p.fill("#sg-v0", "India");
await p.waitForFunction(() => /40\s*of 60 subscribed/.test(document.querySelector("aside[aria-label='Who matches']")?.textContent ?? ""), null, { timeout: 10_000 });
await p.click("text=Add a rule"); await p.fill("#sg-a1", "age"); await p.selectOption("#sg-o1", "greater_than"); await p.fill("#sg-v1", "39");
await p.waitForFunction(() => /10\s*of 60 subscribed/.test(document.querySelector("aside[aria-label='Who matches']")?.textContent ?? ""), null, { timeout: 10_000 });
await shot("t2-segment-editor");
await p.click("[aria-label='Remove rule 2']");
await p.waitForFunction(() => /40\s*of 60 subscribed/.test(document.querySelector("aside[aria-label='Who matches']")?.textContent ?? ""), null, { timeout: 10_000 });
await p.click("text=Save segment"); await p.waitForSelector("text=Segment “India panel” saved.");
await p.waitForSelector("text=country is “India”");

// A/B campaign to the segment.
await p.click("role=tab[name=Campaigns]"); await p.click("text=Create campaign");
await p.fill("#cp-name", "December surveys"); await p.selectOption("#cp-seg", { label: "Only the segment “India panel”" });
await p.fill("#cp-subject", "{{first_name}}, new surveys this week");
await p.fill("#cp-html", `<h1>Hello {{first_name}},</h1><p>New surveys for panel members in {{field_country}}.</p><p><a href="https://surveys.example/dec">Take a survey</a></p>`);
await p.click("text=Add version B");
await p.fill("#cp-vs0", "{{first_name}}, 3 surveys waiting for you"); await p.fill("#cp-abp", "50"); await p.fill("#cp-abw", "1");
await p.click("role=group[name='Version shown'] >> text=B");
await p.frameLocator("iframe[title='Email preview']").locator("text=panel members in India").waitFor();
await shot("t3-ab-editor");
await p.click("text=Save draft"); await p.waitForSelector("text=Send a test to");
await p.click("text=Send now…"); await p.waitForSelector("text=Send to 40 people");
await p.click("text=Yes, send now"); await p.waitForSelector("text=Sending started.");
await p.waitForSelector("text=/Winner chosen/", { timeout: 30_000 });
const campaignId = (await db.query("SELECT id FROM campaigns WHERE name = 'December surveys' AND org_id = $1", [orgId])).rows[0].id;
const sent = (await db.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE variant = 'B')::int AS b FROM messages WHERE campaign_id = $1", [campaignId])).rows[0];
if (sent.n !== 20) fail(`test group should be 20 (50% of 40), got ${sent.n}`);

// A reader of version B clicks the link in their email.
await p.waitForFunction(async () => true);
let files = [];
for (let i = 0; i < 30 && files.length < 20; i++) { await new Promise((r) => setTimeout(r, 1000)); files = existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.includes(PEOPLE)) : []; }
const bFile = files.map((f) => readFileSync(`${MAIL_DIR}/${f}`, "utf8")).find((t) => /3 surveys waiting/.test(t));
if (!bFile) fail("no version B email arrived");
const qp = bFile.replace(/=\r?\n/g, "").replace(/=3D/g, "=");
const link = /href="(http:\/\/127\.0\.0\.1:4100\/v1\/t\/c\/[^"]+)"/.exec(qp)?.[1]?.replace(/&amp;/g, "&");
if (!link) fail("no tracked link in the email");
const click = await fetch(link, { redirect: "manual" });
if (click.status !== 302 || click.headers.get("location") !== "https://surveys.example/dec") fail("click redirect " + click.status);
await p.waitForSelector("[aria-label='A/B test'] >> text=Send B to the rest", { timeout: 10_000 });
await p.waitForFunction(() => /1\s*100\.0%|1 \d+\.\d%/.test(document.querySelector("[aria-label='A/B test']")?.textContent ?? ""), null, { timeout: 15_000 }).catch(() => undefined);
await shot("t4-ab-test-running");
await p.click("text=Send B to the rest"); await p.waitForSelector("text=Version B chosen. Everyone else gets it.");
await p.waitForSelector("text=Version B won", { timeout: 20_000 });
await p.waitForFunction(() => /(^|\D)40\s*emails made/.test(document.querySelector("[aria-label=Results]")?.textContent ?? ""), null, { timeout: 30_000 });
await shot("t5-ab-winner");
const after = (await db.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE variant = 'B')::int AS b FROM messages WHERE campaign_id = $1", [campaignId])).rows[0];
if (after.n !== 40 || after.b !== sent.b + 20) fail(`rest should get B: ${JSON.stringify(after)}`);

// Time-zone sending.
await p.click("text=All campaigns"); await p.click("text=Create campaign");
await p.fill("#cp-name", "New year greeting"); await p.fill("#cp-subject", "Happy new year, {{first_name}}");
await p.fill("#cp-html", "<p>Happy new year from all of us at Frequent Research.</p>");
await p.click("text=Save draft"); await p.waitForSelector("text=Send a test to");
await p.check("text=Send by time zone"); await p.fill("#cp-at", "2027-01-01T09:00"); await p.fill("#cp-tz", "Asia/Kolkata");
await shot("t6-timezone-schedule");
await p.click("role=button[name=Schedule]"); await p.waitForSelector("text=at 2027-01-01 09:00 in each person's time zone");
await shot("t7-timezone-scheduled");
await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live-targeting: all checks passed");
