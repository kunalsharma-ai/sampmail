/**
 * Browser test of the live Home (real counts + Setup Passport), the Activity timeline and the Portability centre,
 * plus a mailbox folder backup and restore (mbox) in My Email.
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… node e2e/live-home.mjs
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
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2, acceptDownloads: true });
const p = await ctx.newPage();
p.on("dialog", (d) => d.accept());
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n, full = false) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.waitForSelector("[data-testid=passport] >> text=1 of 8");

await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
for (const [n, l] of [["Anita Rao", "anita"], ["Ravi Kumar", "ravi"], ["Support", "support"]]) {
  await p.click("text=New mailbox"); await p.fill("#mb-name", n); await p.fill("#mb-local", l); await p.check("text=I'll type one");
  await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${l}@${DOMAIN} created.`);
}
await p.goto(base + "#"); await p.click("text=Professional");
await p.waitForSelector("[data-testid=passport] >> text=3 of 8");
await p.waitForSelector("text=Mailbox created");
await p.locator("text=Your organisation at a glance").evaluate((e) => e.scrollIntoView({ block: "start" }));
await shot("h1-home");

await p.click("text=Full timeline"); await p.waitForSelector("h1:has-text('Activity')");
await p.waitForSelector("role=region[name=Timeline] >> text=Mailbox created");
await p.click("role=group[name='Show only'] >> text=Change");
await shot("h2-activity");

await p.goto(base + "#portability"); await p.waitForSelector("text=Download full export");
const [dl] = await Promise.all([p.waitForEvent("download"), p.click("text=Download full export")]);
const doc = JSON.parse(readFileSync(await dl.path(), "utf8"));
if (doc.format !== "sampmail-export/1" || doc.tables.mailboxes.rows.length !== 3) fail("export contents");
if (JSON.stringify(doc).includes("$6$")) fail("password hash in export");
await p.waitForSelector("text=Earlier exports");
await shot("h3-portability");
// Moving in: the same file into the same organisation shows a preview where everything is already here.
await p.setInputFiles("[data-testid=move-in] input[type=file]", await dl.path());
await p.waitForSelector("text=What would come across from");
await p.click("text=Bring it in"); await p.waitForSelector("text=Moved in from");
await p.locator("[data-testid=move-in]").evaluate((e) => e.scrollIntoView({ block: "center" }));
await shot("h3b-move-in");
await p.goto(base + "#"); await p.waitForSelector("[data-testid=passport] >> text=4 of 8");

// Mailbox backup: download Inbox as mbox and restore it into another folder.
const { ImapFlow } = require("imapflow");
const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ADDRESS, pass: PW }, logger: false });
await c.connect();
for (const n of [1, 2]) await c.append("INBOX", [`From: Meena <meena@client.example>`, `To: ${ADDRESS}`, `Subject: Field report ${n}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <fr${n}.${RUN}@test>`, "", `Report ${n}`, ""].join("\r\n"));
await c.logout();
await p.goto(base + "#inbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");
await p.click("text=Mail settings"); await p.click("role=tab[name=Backup]");
const [mb] = await Promise.all([p.waitForEvent("download"), p.click("text=Download as mbox")]);
const file = await mb.path();
if ((readFileSync(file, "latin1").match(/^From meena@client.example /gm) ?? []).length !== 2) fail("mbox content");
await p.setInputFiles("#bk-file", { name: "inbox.mbox", mimeType: "application/mbox", buffer: readFileSync(file) });
await p.fill("#bk-target", "Old inbox");
await p.click("role=button[name=Restore]"); await p.waitForSelector("text=Restored 2 messages into “Old inbox”.");
await shot("h4-mail-backup");

await b.close(); await db.end();
if (errs.filter((e) => !/Failed to load resource/.test(e)).length) { console.error(errs); process.exit(1); }
console.log("ok: home, activity, portability, mail backup");
