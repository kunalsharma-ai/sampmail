/**
 * Browser test of mailbox backups and ransomware recovery against the real stack: a Dovecot with a master user
 * (services/core-api/test/dovecot.ts with { master }), the API started with BACKUP_DIR set.
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… LMTP_PORT=… node e2e/live-backups.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const nodemailer = require("nodemailer");
const { ImapFlow } = require("imapflow");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `frequentresearch${RUN % 100000}.example`, ANITA = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
for (const k of ["DATABASE_URL", "IMAP_PORT", "LMTP_PORT"]) if (!process.env[k]) throw new Error(`set ${k}`);
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
p.on("dialog", (d) => d.accept(d.defaultValue()));
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const imap = async (fn) => { const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ANITA, pass: PW }, logger: false }); await c.connect(); try { return await fn(c); } finally { await c.logout(); } };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.check("text=I'll type one");
await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${ANITA} created.`);

const lmtp = nodemailer.createTransport({ host: "127.0.0.1", port: Number(process.env.LMTP_PORT), lmtp: true, secure: false, ignoreTLS: true });
const subjects = ["Q4 survey fieldwork plan", "Invoice 4471 paid", "Panel recruitment numbers", "Board meeting notes", "Client brief: retail study", "Travel to Pune", "Contract renewal", "Weekly report", "Data cleaning checklist", "Team lunch Friday"];
const all = [...subjects, ...Array.from({ length: 14 }, (_, i) => `Fieldwork update ${i + 1}`)]; // anomaly checks start at 20 messages
for (const s of all) await lmtp.sendMail({ envelope: { from: "x@client.example", to: [ANITA] }, raw: [`From: "Meena" <meena@client.example>`, `To: ${ANITA}`, `Subject: ${s}`, `Message-ID: <${Math.random().toString(36).slice(2)}@client.example>`, `Date: ${new Date().toUTCString()}`, "Content-Type: text/plain", "", `About: ${s}.`, ""].join("\r\n") });

await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [`kunal+${RUN}@fr.example`]);
await p.goto(base + "#security"); await p.reload();
await p.click("role=tab[name='Backups and recovery']"); await p.waitForSelector("text=Every mailbox, backed up automatically");
const row = p.locator("li", { hasText: ANITA }).first();
await row.getByRole("button", { name: "Back up now" }).click();
await row.locator("text=/Last backup .* 24 messages/").waitFor({ timeout: 30_000 });

// The attack: someone with the password deletes most of the mailbox.
await imap(async (c) => { await c.mailboxOpen("INBOX"); await c.messageDelete("1:20"); });
await p.waitForTimeout(1100);
await row.getByRole("button", { name: "Back up now" }).click();
await p.waitForSelector("text=most mail deleted", { timeout: 30_000 });
await row.getByRole("button", { name: "Backups" }).click(); await p.waitForSelector("text=big change");
await shot("b1-ransomware-alert");

await p.locator("[role=alert]", { hasText: "most mail deleted" }).getByRole("button", { name: /Restore from/ }).click();
await p.locator("section[aria-label=Restores] li", { hasText: "done" }).first().waitFor({ timeout: 90_000 });
const back = await imap(async (c) => (await c.status("INBOX", { messages: true })).messages);
if (back !== 24) fail(`expected 24 messages back in the inbox, got ${back}`);
await p.locator("[role=alert]", { hasText: "most mail deleted" }).getByRole("button", { name: "Mark as handled" }).click();
await p.waitForSelector("text=Alert resolved.");
await p.evaluate(() => scrollTo(0, 0));
await shot("b2-recovered");

// Anita's own backups in webmail.
await p.goto(base + "#inbox"); await p.waitForSelector("text=Open your mailbox");
await p.fill("#wm-address", ANITA); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("text=Fieldwork update 14");
await p.click("role=button[name=Backups]"); await p.waitForSelector("text=Your mailbox is backed up automatically");
await p.locator("ul[aria-label=Backups] li").first().getByRole("button", { name: "Restore or download" }).click();
await p.waitForSelector("text=Choose folders");
await p.locator("label", { hasText: "Inbox" }).locator("input").check();
const dl = p.waitForEvent("download"); await p.getByRole("button", { name: "Download all (mbox)" }).click();
const file = await dl; if (!file.suggestedFilename().endsWith(".mbox")) fail("no mbox download");
await shot("b3-webmail-backups");
await p.getByRole("button", { name: /Restore 1 folder/ }).click();
await p.waitForSelector("text=Restoring. Your mail will appear in a new folder.");

await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(400);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live backups and ransomware recovery flow OK");
