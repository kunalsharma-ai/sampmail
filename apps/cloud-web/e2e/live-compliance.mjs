/**
 * Browser test of Security → Retention, Legal hold and eDiscovery against the real stack. Dovecot must be set up as
 * the hosting guide says (master user, lazy_expunge from mail_users, read-only "Legal Hold" folder), as
 * services/core-api/test/dovecot.ts does with { master, holds: true }; the API needs MAIL_MASTER_*.
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… node e2e/live-compliance.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL || !process.env.IMAP_PORT) throw new Error("set DATABASE_URL and IMAP_PORT");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, acceptDownloads: true });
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
for (const [n, l] of [["Anita Rao", "anita"], ["Ravi Kumar", "ravi"]]) {
  await p.click("text=New mailbox"); await p.fill("#mb-name", n); await p.fill("#mb-local", l); await p.check("text=I'll type one");
  await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${l}@${DOMAIN} created.`);
}
const { ImapFlow } = require("imapflow");
const imap = async (user, fn) => { const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user, pass: PW }, logger: false }); await c.connect(); try { return await fn(c); } finally { await c.logout(); } };
const RAVI = `ravi@${DOMAIN}`;
const msg = (s, id) => `From: Meena <meena@client.example>\r\nTo: ${ADDRESS}\r\nSubject: ${s}\r\nMessage-ID: <${id}.${RUN}@client.example>\r\nDate: Mon, 03 Mar 2025 10:00:00 +0530\r\n\r\nNotes on Project Falcon pricing\r\n`;
for (const who of [ADDRESS, RAVI]) await imap(who, async (c) => {
  await c.append("INBOX", msg(`Falcon quote for ${who.split("@")[0]}`, `q-${who}`), ["\\Seen"]);
  await c.append("Trash", msg(`Old Falcon draft ${who.split("@")[0]}`, `t-${who}`), [], new Date(Date.now() - 90 * 86400000));
});

// These tools need MFA on the account.
await p.goto(base + "#security"); await p.click("role=tab[name='Retention and eDiscovery']"); await p.waitForSelector("text=Turn on two-step sign-in first");
await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [`kunal+${RUN}@fr.example`]);
await p.reload(); await p.click("role=tab[name='Retention and eDiscovery']"); await p.waitForSelector("role=tablist[name='Compliance sections']");

// Retention.
await p.click("role=button[name='Deleted items (Trash)']"); await p.click("role=button[name='All mail']");
await p.click("role=button[name='Save rules']"); await p.waitForSelector("text=Retention rules saved");
await shot("cmp1-retention");

// Legal hold on Anita.
await p.click("role=tab[name='Legal hold']"); await p.waitForSelector("role=form[name='Place a legal hold']");
await p.check(`role=checkbox[name='${ADDRESS}']`); await p.fill("#hold-reason", "Matter 2026-14: Falcon pricing dispute");
await p.click("role=button[name=/Place hold/]"); await p.waitForSelector("role=list[name=Holds] >> text=On hold");
await shot("cmp2-hold");
// Anita deletes the quote; the hold keeps it.
await imap(ADDRESS, async (c) => { const l = await c.getMailboxLock("INBOX"); try { await c.messageDelete({ subject: "Falcon quote" }); } finally { l.release(); } });

// eDiscovery.
await p.click("role=tab[name=eDiscovery]"); await p.fill("#ed-text", "Falcon");
await p.click("role=form[name='Search all mailboxes'] >> role=button[name=Search]");
await p.waitForSelector("text=4 messages in 2 mailboxes");
await p.waitForSelector("role=table[name=Results] >> text=Deleted, kept by hold");
await shot("cmp3-ediscovery");
const [dl] = await Promise.all([p.waitForEvent("download"), p.click("role=button[name=/Export 4 as mbox/]")]);
const mbox = readFileSync(await dl.path(), "utf8");
if ((mbox.match(/^From meena@client\.example /gm) ?? []).length !== 4) fail("mbox should hold 4 messages");
if (!/X-SampMail-Folder: Legal Hold/.test(mbox)) fail("deleted message kept by the hold should be exported");
await p.waitForSelector("text=Exported 4 messages");

await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(400);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("cmp4-mobile");
await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live compliance flow OK");
