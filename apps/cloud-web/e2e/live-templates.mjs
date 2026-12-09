/**
 * Browser test of the live Template Studio against a running Core API and e2e/smtp-sink.mjs: create designs from
 * starters, edit and save versions, restore, send a real test, make an app template and send it with an API key,
 * start a campaign draft, and refuse a save over someone else's newer version.
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… MAIL_DIR=/tmp/mail node e2e/live-templates.mjs
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `tpl${RUN}.example`, ME = `kunal+${RUN}@fr.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const fail = (m) => { throw new Error(m); };
const mails = (rcpt) => existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.startsWith(`${rcpt}.`)).map((f) => readFileSync(`${MAIL_DIR}/${f}`, "utf8")) : [];
const until = async (fn, what, ms = 40_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 500)); } fail(`timed out: ${what}`); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/ERR_|Failed to load resource/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => d.accept());
const shot = async (n, top = false) => { if (top) await p.evaluate(() => { for (const el of [document.scrollingElement, ...document.querySelectorAll("main, main *")]) if (el && el.scrollTop) el.scrollTop = 0; }); await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", ME); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
const orgId = (await db.query("SELECT org_id FROM domains WHERE name = $1", [DOMAIN])).rows[0].org_id; await db.end();
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const call = async (method, path, body, auth = token) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${auth}` }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };
const mod = (await call("POST", `/orgs/${orgId}/modules`, { slug: "mfr", name: "MyFrequentRewards", fromEmail: `hello@${DOMAIN}`, fromName: "MFR", hourlyLimit: 1000, dailyLimit: 10000 })).body;
const key = (await call("POST", `/orgs/${orgId}/modules/${mod.id}/keys`, { name: "MFR app" })).body.key;
const list = (await call("POST", `/orgs/${orgId}/lists`, { name: "Panel members" })).body;
await call("POST", `/orgs/${orgId}/lists/${list.id}/members`, { email: `neha@${DOMAIN}`, name: "Neha Gupta", consent: true });

// 1. A survey invitation from the starter.
await p.goto(base + "#templates"); await p.waitForSelector("text=No templates yet");
await p.click("text=New template"); await p.fill("#ds-name", "Survey invite"); await p.check("label:has-text('Survey invitation') input"); await p.click("role=button[name=Create]");
await p.waitForSelector("text=Saved"); await p.waitForSelector("#f-subject");
if (await p.isVisible("text=Unsaved changes")) fail("a freshly opened template shows as changed");
if (!(await p.textContent("main")).includes("Add the picture's web address")) fail("image warning missing");
await p.click("li:has-text('Image')");
await p.fill("#f-picture-address", "https://cdn.example/panel.png");
await p.fill("#f-description-for-screen-readers-alt-text-", "People answering a survey on their phones");
await p.fill("#f-subject", "{{first_name}}, your next survey is ready");
await p.waitForSelector("text=Unsaved changes");
await p.fill("#ds-note", "Picture and new subject");
await p.click("role=button[name='Save version 2']"); await p.waitForSelector("text=Saved as version 2.");
await p.waitForSelector("role=list[name=Versions] >> text=Picture and new subject");
if (await p.isVisible("text=Unsaved changes")) fail("still shows unsaved changes after saving");
await shot("t1-editor", true);
await shot("t1b-use");

// 2. A real test email with the sample data.
await p.fill("#use-to", `qa@${DOMAIN}`); await p.click("role=button[name='Send test']");
await p.waitForSelector("text=Test queued");
await until(() => mails(`qa@${DOMAIN}`).length === 1, "test email");
const testMail = mails(`qa@${DOMAIN}`)[0];
if (!/^Subject: \[Test\] Neha, your next survey is ready/m.test(testMail)) fail("test subject: " + /^Subject: .*/m.exec(testMail)?.[0]);
if (!testMail.includes("https://cdn.example/panel.png")) fail("picture not in test email");

// 3. A campaign can't use survey-specific placeholders.
await p.click("role=tab[name=Campaign]");
await p.waitForSelector("text=/Replace .*{{survey_title}}/");
if (await p.isEnabled("role=button[name='Create campaign draft']")) fail("campaign allowed with unknown placeholders");

// 4. Restore version 1 (saved as version 3).
await p.click("role=button[name='Restore version 1']"); await p.waitForSelector("text=Version 1 restored as version 3.");
if ((await p.inputValue("#f-subject")) !== "{{first_name}}, a new survey matches your profile") fail("restore didn't bring back the old subject");
await shot("t2-restored");

// 5. Someone else saves meanwhile: our save is refused, not overwritten.
const did = (await call("GET", `/orgs/${orgId}/designs`)).body[0].id;
const cur = (await call("GET", `/orgs/${orgId}/designs/${did}`)).body;
const other = await call("PUT", `/orgs/${orgId}/designs/${did}`, { name: cur.name, kind: cur.kind, doc: { ...cur.doc, preheader: "Changed elsewhere" }, sample: cur.sample, baseVersion: cur.version });
if (other.body.version !== 4) fail("other save " + JSON.stringify(other.body));
await p.fill("#f-preview-text", "My change"); await p.click("role=button[name='Save version 4']");
await p.waitForSelector("text=/saved version 4 while you were editing/");

// 6. An OTP app template, sent by the app with its API key.
await p.click("text=All templates"); await p.waitForSelector("role=region[name=Templates] >> text=Survey invite");
await p.click("text=New template"); await p.fill("#ds-name", "OTP verification"); await p.check("label:has-text('OTP verification') input"); await p.click("role=button[name=Create]");
await p.waitForSelector("#f-subject");
await p.click("role=tab[name='App template']");
if ((await p.inputValue("#use-slug")) !== "otp-verification") fail("slug " + await p.inputValue("#use-slug"));
await p.click("role=button[name='Save as app template']"); await p.waitForSelector("text=Saved as “otp-verification”");
await shot("t3-app-template");
const tpl = (await call("GET", `/orgs/${orgId}/modules/${mod.id}/templates`)).body.find((x) => x.slug === "otp-verification");
if (tpl?.kind !== "otp") fail("app template " + JSON.stringify(tpl));
const sent = await call("POST", "/send", { to: `priya@${DOMAIN}`, template: "otp-verification", vars: { code: "482913", first_name: "Priya" }, idempotency_key: `tpl-${RUN}-otp` }, key);
if (sent.status !== 202) fail("send " + JSON.stringify(sent.body));
await until(() => mails(`priya@${DOMAIN}`).length === 1, "OTP email");
const otp = mails(`priya@${DOMAIN}`)[0];
if (!/^Subject: 482913 is your MyFrequentRewards code/m.test(otp) || !otp.includes("Confirm it's you, Priya") && !otp.includes("Confirm it&#39;s you, Priya")) fail("otp email content");

// 7. A blank marketing design becomes a campaign draft.
await p.click("text=All templates"); await p.click("text=New template"); await p.fill("#ds-name", "December newsletter"); await p.click("role=button[name=Create]");
await p.waitForSelector("#f-subject"); await p.fill("#f-subject", "News for you, {{first_name}}"); await p.fill("#f-preview-text", "What's new this month");
await p.click("role=button[name='Save version 2']"); await p.waitForSelector("text=Saved as version 2.");
await p.click("role=tab[name=Campaign]"); await p.click("role=button[name='Create campaign draft']");
await p.waitForURL(/#campaigns/); await p.waitForSelector("text=December newsletter");
const camp = (await call("GET", `/orgs/${orgId}/campaigns`)).body.find((c) => c.name === "December newsletter");
if (!camp || camp.status !== "draft") fail("campaign " + JSON.stringify(camp));

// 8. List and mobile.
await p.goto(base + "#templates"); await p.waitForSelector("role=region[name=Templates] >> text=December newsletter");
await shot("t4-list");
await p.setViewportSize({ width: 390, height: 844 }); await p.click("role=region[name=Templates] >> text=Survey invite"); await p.waitForSelector("#f-subject");
await shot("t5-mobile", true);
if (errs.length) fail("console errors: " + errs.join(" | "));
await b.close();
console.log("live-templates: ok");
