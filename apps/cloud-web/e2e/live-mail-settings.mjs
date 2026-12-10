/**
 * Browser test of mailbox settings in My Email: signature in new messages and replies, a rule written to the mail
 * server and run on delivery, and the automatic reply. Needs the same set-up as live-webmail.mjs plus Dovecot's
 * ManageSieve (WEBMAIL_SIEVE_*) and LMTP (LMTP_PORT) with the sieve plugin, as services/core-api/test/dovecot.ts starts.
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… LMTP_PORT=… MAIL_DIR=/tmp/mail node e2e/live-mail-settings.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { ImapFlow } = require("imapflow");
const nodemailer = require("nodemailer");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL || !process.env.IMAP_PORT || !process.env.LMTP_PORT) throw new Error("set DATABASE_URL, IMAP_PORT and LMTP_PORT");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Anita Rao"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]); await db.end();
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.check("text=I'll type one");
await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${ADDRESS} created.`);

await p.goto(base + "#inbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");

// Signature.
await p.click("role=button[name='Mail settings']"); await p.waitForSelector("text=Mailbox settings");
await p.fill("#sig-text", "Anita Rao\nResearch Lead, Frequent Research");
await p.click("role=switch[name='Add the signature to replies and forwards']");
await p.click("text=Save signature"); await p.waitForSelector("text=Signature saved.");
await shot("s1-signature");

// A rule: reports from the client go to a folder, marked read.
await p.click("role=tab[name=/Rules/]"); await p.click("text=New rule");
await p.fill("#rule-name-0", "Client reports");
await p.selectOption("role=combobox[name='Look at']", "from"); await p.selectOption("role=combobox[name=Test]", "ends");
await p.fill("role=textbox[name=Value]", "@client.example");
await p.click("role=button[name=Condition]");
await p.locator("role=combobox[name='Look at']").nth(1).selectOption("subject");
await p.locator("role=textbox[name=Value]").nth(1).fill("report");
await p.fill("role=combobox[name=Folder]", "Clients");
await p.click("role=button[name=Action]"); await p.locator("role=combobox[name=Action]").nth(1).selectOption("markRead");
await p.click("text=Save rules"); await p.waitForSelector("text=Rules saved on the mail server.");
await shot("s2-rules");

// Automatic reply.
await p.click("role=tab[name=/Automatic reply/]");
await p.click("role=switch[name='Send an automatic reply']");
await p.fill("#vac-subject", "Away until Monday"); await p.fill("#vac-text", "I'm at the panel workshop and back on Monday.");
const today = new Date().toISOString().slice(0, 10);
await p.fill("#vac-start", today);
await p.click("text=Save automatic reply"); await p.waitForSelector("text=Automatic reply is on.");
await shot("s3-automatic-reply");

// Mail arrives through Dovecot's LMTP, where the rules run.
const lmtp = nodemailer.createTransport({ host: "127.0.0.1", port: Number(process.env.LMTP_PORT), lmtp: true, secure: false, ignoreTLS: true });
const deliver = (from, subject) => lmtp.sendMail({ envelope: { from, to: [ADDRESS] }, raw: `From: ${from}\r\nTo: ${ADDRESS}\r\nSubject: ${subject}\r\nMessage-ID: <${RUN}-${subject.length}@x.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\nHello\r\n` });
await deliver("meena@client.example", "November report");
await deliver(`ravi${RUN}@partner.example`, "Lunch on Friday?");
await p.waitForTimeout(800);
const sinkFor = (a) => readdirSync(MAIL_DIR).filter((f) => f.startsWith(a + "."));
const auto = sinkFor(`ravi${RUN}@partner.example`);
if (auto.length !== 1) fail(`expected one automatic reply, got ${auto.length}`);
if (!/Subject: Away until Monday/.test(readFileSync(`${MAIL_DIR}/${auto[0]}`, "utf8"))) fail("automatic reply subject");

await p.click("text=Back to mail"); await p.waitForSelector("text=Automatic reply is on");
await p.click("role=button[name='Check for new mail']");
await p.click("role=navigation[name=Folders] >> text=Clients");
await p.waitForSelector("role=button[name=/November report/]");
const unread = await p.locator("role=button[name=/^Unread.*November report/]").count();
if (unread) fail("the rule should have marked it read");
await shot("s4-filed");

// Signature: in new messages, not in replies (switched off above).
await p.click("role=button[name=Write]"); await p.waitForSelector("#c-body");
const body = await p.inputValue("#c-body");
if (!body.includes("-- \nAnita Rao\nResearch Lead, Frequent Research")) fail("signature missing from a new message: " + JSON.stringify(body));
await shot("s5-compose-signature");
await p.click("role=button[name='Close without sending']");
await p.click("role=navigation[name=Folders] >> text=Inbox");
await p.click("role=button[name=/Lunch on Friday/]"); await p.click("role=region[name=Message] >> role=button[name=Reply]");
if ((await p.inputValue("#c-body")).includes("Research Lead")) fail("signature should be off for replies");
await p.click("role=button[name='Close without sending']");

// Phone layout of the settings.
await p.setViewportSize({ width: 390, height: 844 });
await p.click("role=button[name='Mail settings']"); await p.click("role=tab[name=/Rules/]"); await p.waitForTimeout(300);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("s6-mobile-rules");

const imap = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ADDRESS, pass: PW }, logger: false });
await imap.connect(); const st = await imap.status("Clients", { messages: true, unseen: true }); await imap.logout();
if (st.messages !== 1 || st.unseen !== 0) fail(`Clients folder: ${JSON.stringify(st)}`);

const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live mail settings flow OK");
