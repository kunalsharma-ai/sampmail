/**
 * Browser test of Campaigns against a running Core API (with PUBLIC_API_URL set and the delivery worker running)
 * and e2e/smtp-sink.mjs as the relay: create a list, import a CSV with consent, add a person, write a campaign,
 * send a test, send to the list, check the emails and their unsubscribe header, then unsubscribe through the link.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… MAIL_DIR=/tmp/mail node e2e/live-campaigns.mjs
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
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

// Account, organisation, verified domain and a sender (module).
await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const orgId = (await db.query("SELECT org_id FROM domains WHERE name = $1", [DOMAIN])).rows[0].org_id;
await db.end();
const mod = await fetch(`${API}/v1/orgs/${orgId}/modules`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify({ slug: "newsletter", name: "Newsletter", fromEmail: `hello@${DOMAIN}`, fromName: "Frequent Research", hourlyLimit: 1000, dailyLimit: 10000 }) });
if (mod.status !== 201) fail("module " + mod.status + (await mod.text()));

// Lists: create, import a CSV (consent required), add one person.
await p.goto(base + "#campaigns"); await p.waitForSelector("text=No campaigns yet");
await p.click("role=tab[name='Contact lists']");
await p.fill("#ls-new", "Panel members"); await p.click("text=Create list"); await p.waitForSelector("text=List “Panel members” created.");
await p.click("text=Import CSV");
await p.setInputFiles("#im-file", { name: "panel.csv", mimeType: "text/csv", buffer: Buffer.from(`email,first name,last name\nanita@${PEOPLE},Anita,Rao\nravi@${PEOPLE},Ravi,Kumar\nnot-an-email,X,Y\nmeera@${PEOPLE},Meera,Shah\n`) });
await p.click("form >> role=button[name=Import]"); await p.waitForSelector("text=Confirm everyone in the file agreed to get email from you.");
await p.check("text=Everyone in this file agreed"); await p.click("form >> role=button[name=Import]");
await p.waitForSelector("text=3 added."); await p.waitForSelector("text=line 4 “not-an-email”");
await shot("c1-import");
await p.click("role=button[name=Close]");
await p.click("text=Add a person"); await p.fill("#ap-email", `priya@${PEOPLE}`); await p.fill("#ap-name", "Priya"); await p.check("text=This person agreed");
await p.click("form >> role=button[name=Add]"); await p.waitForSelector(`text=priya@${PEOPLE} added.`);
await p.waitForSelector("text=4 subscribed · 0 unsubscribed");
await shot("c2-list");

// Campaign: write, preview, save, test, send.
await p.click("role=tab[name=Campaigns]"); await p.click("text=Create campaign");
await p.fill("#cp-name", "December panel update"); await p.fill("#cp-subject", "{{first_name}}, new surveys this week");
await p.fill("#cp-html", "<h1>Hello {{first_name}},</h1><p>Three new surveys are open for you this week.</p>");
await p.frameLocator("iframe[title='Email preview']").locator("text=Hello Anita,").waitFor();
await shot("c3-editor");
await p.click("text=Save draft"); await p.waitForSelector("text=Send a test to");
await p.click("role=button[name='Send test']"); await p.waitForSelector(`text=Test sent to kunal+${RUN}@fr.example.`);
await p.click("text=Send now…"); await p.waitForSelector("text=Send to 4 people on “Panel members”?");
await p.click("text=Yes, send now"); await p.waitForSelector("text=Sending started.");
// The campaign worker queues within 5 s, the delivery worker hands over every 2 s; the page refreshes every 5 s.
await p.waitForFunction(() => /(^|\D)4\s*accepted by relay/.test(document.querySelector("[aria-label=Results]")?.textContent ?? ""), null, { timeout: 40_000 });
await shot("c4-sent");

const files = existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.endsWith(".eml") && f.includes(PEOPLE)) : [];
if (files.length !== 4) fail(`expected 4 campaign emails, got ${files.length}`);
const anita = readFileSync(`${MAIL_DIR}/${files.find((f) => f.startsWith("anita@"))}`, "utf8");
if (!/^Subject: Anita, new surveys this week/m.test(anita)) fail("subject not personalised");
const unflat = anita.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
const lu = /^List-Unsubscribe: <([^>]+)>/mi.exec(unflat)?.[1];
if (!lu || !/^List-Unsubscribe-Post: List-Unsubscribe=One-Click/mi.test(unflat)) fail("no one-click unsubscribe header");
if (!/^DKIM-Signature:/m.test(anita)) fail("not DKIM-signed");

// Unsubscribe through the link, like the person would.
const u = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
await u.goto(lu); await u.waitForSelector("text=Unsubscribe?"); await u.screenshot({ path: `${OUT}/c5-unsubscribe-ask.png` });
await u.click("role=button[name=Unsubscribe]"); await u.waitForSelector("text=You're unsubscribed");
await u.screenshot({ path: `${OUT}/c6-unsubscribed.png` });
await p.waitForFunction(() => /(^|\D)1\s*unsubscribed/.test(document.querySelector("[aria-label=Results]")?.textContent ?? ""), null, { timeout: 15_000 }).catch(async () => { await p.reload(); });
await p.click("role=tab[name='Contact lists']"); await p.waitForSelector("text=3 subscribed · 1 unsubscribed");
await p.fill("#ls-q", "anita"); await p.click("role=button[name='Search people']"); await p.waitForSelector("tbody >> text=/Unsubscribed .+/");

await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(400);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("c7-mobile");
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live campaigns flow OK");
