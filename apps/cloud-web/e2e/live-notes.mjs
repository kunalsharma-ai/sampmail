/**
 * Browser test of Notes in My Email against the real stack (API + Dovecot), checking the notes reach the mailbox's
 * IMAP "Notes" folder in the Apple Notes format a phone reads.
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… node e2e/live-notes.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL || !process.env.IMAP_PORT) throw new Error("set DATABASE_URL and IMAP_PORT");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
p.on("dialog", (d) => d.accept());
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
for (const [n, l] of [["Anita Rao", "anita"]]) {
  await p.click("text=New mailbox"); await p.fill("#mb-name", n); await p.fill("#mb-local", l); await p.check("text=I'll type one");
  await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${l}@${DOMAIN} created.`);
}
await p.goto(base + "#inbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");

await p.click("role=tab[name=Notes]"); await p.waitForSelector("text=No notes yet.");
await p.click("role=button[name='New note']");
await p.fill("#note-text", "Panel call checklist\nConfirm quota with Meena\n\nSend <draft> to Ravi");
await p.click("role=form[name='Edit note'] >> role=button[name=Save]");
await p.waitForSelector("role=list[name='All notes'] >> text=Panel call checklist");
await p.click("role=button[name='New note']"); await p.fill("#note-title", "Office Wi-Fi"); await p.fill("#note-text", "guest / sunflower");
await p.click("role=form[name='Edit note'] >> role=button[name=Save]"); await p.waitForSelector("role=list[name='All notes'] >> text=Office Wi-Fi");
await p.click("role=list[name='All notes'] >> text=Panel call checklist"); await p.waitForFunction(() => document.querySelector("#note-text")?.value.includes("Send <draft> to Ravi"));
await shot("notes1");
await p.click("role=list[name='All notes'] >> text=Office Wi-Fi"); await p.waitForFunction(() => document.querySelector("#note-text")?.value === "guest / sunflower");
await p.fill("#note-text", "guest / marigold"); await p.click("role=form[name='Edit note'] >> role=button[name=Save]"); await p.waitForSelector("role=button[name=Saved]");
await p.fill("[aria-label='Search notes']", "marigold");
await p.waitForFunction(() => document.querySelectorAll("[aria-label='All notes'] li").length === 1);
await p.fill("[aria-label='Search notes']", "");

// What a phone's Notes app sees over IMAP.
const { ImapFlow } = require("imapflow");
const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ADDRESS, pass: PW }, logger: false });
await c.connect(); const lock = await c.getMailboxLock("Notes"); const subjects = [];
for await (const m of c.fetch("1:*", { envelope: true, headers: ["x-uniform-type-identifier"] })) { if (!/com\.apple\.mail-note/.test(m.headers.toString())) fail("note format"); subjects.push(m.envelope.subject); }
lock.release(); await c.logout();
if (subjects.sort().join("|") !== "Office Wi-Fi|Panel call checklist") fail("IMAP Notes folder: " + subjects.join("|"));

await p.click("role=list[name='All notes'] >> text=Office Wi-Fi"); await p.click("role=button[name=Delete]");
await p.waitForFunction(() => !document.querySelector("[aria-label='All notes']")?.textContent.includes("Office Wi-Fi"));
await p.setViewportSize({ width: 390, height: 844 }); await p.click("role=list[name='All notes'] >> text=Panel call checklist"); await p.waitForTimeout(400);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("notes2-mobile");

await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live notes flow OK");
