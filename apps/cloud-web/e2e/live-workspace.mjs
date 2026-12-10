/**
 * Browser test of Contacts, Calendar and Tasks in My Email against the real stack (API, Dovecot, SMTP sink), and of
 * the same data reaching a phone over CardDAV/CalDAV.
 *   WEB_URL=… API_URL=http://127.0.0.1:4000 DATABASE_URL=… MAIL_DIR=/tmp/mail node e2e/live-workspace.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
const API = process.env.API_URL ?? "http://127.0.0.1:4000";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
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
for (const [n, l] of [["Anita Rao", "anita"], ["Ravi Kumar", "ravi"]]) {
  await p.click("text=New mailbox"); await p.fill("#mb-name", n); await p.fill("#mb-local", l); await p.check("text=I'll type one");
  await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${l}@${DOMAIN} created.`);
}
await p.goto(base + "#inbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");

// Contacts.
await p.click("role=tab[name=Contacts]"); await p.waitForSelector("text=No contacts yet");
await p.click("role=button[name='New contact']");
await p.fill("#ct-first", "Meena"); await p.fill("#ct-last", "Shah"); await p.fill("#ct-email-0", "meena@client.example");
await p.click("role=button[name=Phone]"); await p.fill("#ct-phone-0", "+91 98100 00000"); await p.fill("#ct-org", "Client Co");
await p.click("text=Save contact"); await p.waitForSelector("role=list[name='Contact list'] >> text=Meena Shah");
await p.click("role=list[name='Contact list'] >> text=Meena Shah"); await p.waitForSelector("#ct-org");
await p.click("role=button[name='Use on your phone']");
await shot("ws1-contacts");

// A phone sees the card.
const basic = `Basic ${Buffer.from(`${ADDRESS}:${PW}`).toString("base64")}`;
const book = await fetch(`${API}/dav/addressbooks/${ADDRESS}/contacts/`, { method: "REPORT", headers: { authorization: basic, depth: "1", "content-type": "application/xml" }, body: '<card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><card:address-data/></d:prop></card:addressbook-query>' }).then((r) => r.text());
if (!/FN:Meena Shah/.test(book) || !/ORG:Client Co/.test(book)) fail("CardDAV should serve the contact");

// Writing: suggestions from contacts and colleagues.
await p.click("role=tab[name=Mail]"); await p.click("role=button[name=Write]");
await p.fill("#c-to", "mee"); await p.waitForSelector("role=listbox[name=Suggestions] >> text=meena@client.example");
await p.click("role=listbox[name=Suggestions] >> text=meena@client.example");
if (!(await p.inputValue("#c-to")).startsWith("meena@client.example")) fail("suggestion should fill To");
await p.fill("#c-to", "rav"); await p.waitForSelector("role=listbox[name=Suggestions] >> text=Colleague");
await shot("ws2-suggest");
await p.click("role=button[name='Close without sending']");

// Calendar: an event with an invitation.
await p.click("role=tab[name=Calendar]"); await p.waitForSelector("role=region[name=Month]");
await p.click("role=region[name=Day] >> role=button[name=Add]");
await p.fill("#ev-title", "Panel review"); await p.fill("#ev-where", "Room 4"); await p.fill("#ev-who", `ravi@${DOMAIN}`);
await p.click("role=form[name='New event'] >> text=Save"); await p.waitForSelector("text=Invitations sent to 1");
await p.waitForSelector("role=list[name=Events] >> text=Panel review");
await shot("ws3-calendar");
const inv = readdirSync(MAIL_DIR).filter((f) => f.startsWith(`ravi@${DOMAIN}.`));
if (!inv.length || !/method=REQUEST/i.test(readFileSync(`${MAIL_DIR}/${inv[0]}`, "utf8"))) fail("invitation email");
const cal = await fetch(`${API}/dav/calendars/${ADDRESS}/calendar/`, { method: "PROPFIND", headers: { authorization: basic, depth: "1" } }).then((r) => r.text());
if ((cal.match(/\.ics<\/d:href>/g) ?? []).length !== 1) fail("CalDAV should list the event");
await p.click("role=list[name=Events] >> text=Panel review"); await p.waitForSelector("#ev-title");
if ((await p.inputValue("#ev-where")) !== "Room 4") fail("event should reopen with its details");
await p.click("role=button[name=Close]");

// Tasks.
await p.click("role=tab[name=Tasks]"); await p.waitForSelector("text=Nothing to do.");
await p.fill("#task-title", "Send panel report"); await p.click("role=form[name='Add a task'] >> role=button[name=Add]");
await p.waitForSelector("role=checkbox[name=/Send panel report: not done/]");
await p.fill("#task-title", "Book travel to Pune"); await p.click("role=form[name='Add a task'] >> role=button[name=Add]");
await p.click("role=checkbox[name=/Send panel report: not done/]"); await p.waitForSelector("text=Show 1 done");
await shot("ws4-tasks");

await p.setViewportSize({ width: 390, height: 844 });
await p.click("role=tab[name=Calendar]"); await p.waitForSelector("role=region[name=Month]"); await p.waitForTimeout(400);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("ws5-mobile-calendar");

await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live workspace flow OK");
