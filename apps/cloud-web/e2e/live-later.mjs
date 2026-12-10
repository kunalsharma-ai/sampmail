/**
 * Browser test of Send later and Snooze in My Email, against the real stack: Dovecot with a master user
 * (MAIL_MASTER_*), the API's background worker and an outgoing relay (SMTP_RELAY_HOST pointing at e2e/smtp-sink.mjs).
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… MAIL_DIR=/tmp/mail node e2e/live-later.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { ImapFlow } = require("imapflow");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL || !process.env.IMAP_PORT) throw new Error("set DATABASE_URL and IMAP_PORT");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Anita Rao"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.check("text=I'll type one");
await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${ADDRESS} created.`);

const imap = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ADDRESS, pass: PW }, logger: false });
await imap.connect();
await imap.append("INBOX", `From: Ravi Kumar <ravi@partner.example>\r\nTo: ${ADDRESS}\r\nSubject: Panel budget for Q1\r\nMessage-ID: <budget-${RUN}@partner.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\nCan we talk about the budget next week?\r\n`);
await imap.logout();

await p.goto(base + "#inbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");

// Send later: pick tomorrow morning, then change our mind and edit it.
const to = `meena${RUN}@partner.example`;
await p.click("role=button[name=Write]");
await p.fill("#c-to", to); await p.fill("#c-subject", "Fieldwork update"); await p.fill("#c-body", "All 1,200 interviews are done.");
await p.click("role=button[name='Send later']"); await p.waitForSelector("role=dialog[name='Send at']");
await shot("l1-send-later");
await p.click("role=dialog[name='Send at'] >> role=button[name=/Tomorrow morning/]");
await p.waitForSelector("text=/Scheduled for/");
await p.click("role=navigation[name=Folders] >> text=Scheduled");
await p.waitForSelector("role=list[name='Scheduled messages'] >> text=Fieldwork update");
await shot("l2-scheduled");
await p.click("role=button[name='Edit Fieldwork update']");
await p.waitForSelector("#c-subject"); if ((await p.inputValue("#c-subject")) !== "Fieldwork update") fail("edit should open the draft");
await p.fill("#c-body", "All 1,200 interviews are done. Report on Friday.");
await p.click("role=button[name='Send later']");
const soon = new Date(Date.now() + 2 * 60_000); const local = new Date(soon.getTime() - soon.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
await p.fill("#when-custom", local); await p.click("role=dialog[name='Send at'] >> role=button[name=Set]");
await p.waitForSelector("text=/Scheduled for/");
if ((await db.query("SELECT count(*)::int AS n FROM webmail_scheduled WHERE status = 'scheduled'")).rows[0].n !== 1) fail("one scheduled message expected");
// Make it due now and let the API's background worker send it.
await db.query("UPDATE webmail_scheduled SET send_at = now() WHERE status = 'scheduled'");
let sent = [];
for (let i = 0; i < 30 && !sent.length; i++) { await p.waitForTimeout(1000); sent = readdirSync(MAIL_DIR).filter((f) => f.startsWith(to + ".")); }
if (!sent.length) fail("the scheduled message never reached the relay");
const raw = readFileSync(`${MAIL_DIR}/${sent[0]}`, "utf8");
if (!/DKIM-Signature:/.test(raw) || !/Report on Friday/.test(raw)) fail("relayed message should be DKIM-signed and edited");
await p.click("role=navigation[name=Folders] >> text=Inbox"); await p.click("role=navigation[name=Folders] >> text=Scheduled");
await p.waitForSelector("role=list[name='Scheduled messages'] >> text=/Sent /");
await p.click("role=navigation[name=Folders] >> text=Sent"); await p.waitForSelector("role=button[name=/Fieldwork update/]");

// Snooze.
await p.click("role=navigation[name=Folders] >> text=Inbox");
await p.click("role=button[name=/Panel budget for Q1/]"); await p.click("role=region[name=Message] >> role=button[name=Snooze]");
await shot("l3-snooze");
await p.click("role=dialog[name='Snooze until'] >> role=button[name=/Monday morning/]");
await p.waitForSelector("text=/Snoozed until/");
await p.waitForSelector("role=button[name=/Panel budget for Q1/]", { state: "detached" });
await p.click("role=navigation[name=Folders] >> text=Snoozed");
await p.waitForSelector("role=list[name='Snoozed messages'] >> text=Panel budget for Q1");
await shot("l4-snoozed");
await p.click("role=button[name='Return Panel budget for Q1 now']"); await p.waitForSelector("text=Returned to the inbox.");
await p.click("role=navigation[name=Folders] >> text=Inbox"); await p.waitForSelector("role=button[name=/^Unread.*Panel budget for Q1/]");

// Snooze again, and let the worker bring it back.
await p.click("role=button[name=/Panel budget for Q1/]"); await p.click("role=region[name=Message] >> role=button[name=Snooze]");
await p.click("role=dialog[name='Snooze until'] >> role=button[name=/Tomorrow morning/]"); await p.waitForSelector("text=/Snoozed until/");
await db.query("UPDATE webmail_snoozed SET until = now() WHERE status = 'snoozed'");
let back = false;
for (let i = 0; i < 30 && !back; i++) { await p.waitForTimeout(1000); back = (await db.query("SELECT count(*)::int AS n FROM webmail_snoozed WHERE status = 'returned'")).rows[0].n === 2; }
if (!back) fail("the worker didn't bring the snoozed message back");
await p.click("role=button[name='Check for new mail']"); await p.waitForSelector("role=button[name=/^Unread.*Panel budget for Q1/]");

await p.setViewportSize({ width: 390, height: 844 });
await p.click("role=button[name=Write]"); await p.click("role=button[name='Send later']"); await p.waitForTimeout(300);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("l5-mobile-send-later");

await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live send later + snooze flow OK");
