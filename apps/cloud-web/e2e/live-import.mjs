/**
 * Browser test of "Import mail" in My Email → Mail settings against the real stack: a second mailbox on the same Dovecot
 * stands in for the old provider. The API needs MAIL_MASTER_* and MAIL_IMPORT_ALLOW_PRIVATE=true (the stand-in server
 * is on 127.0.0.1 without TLS, so the test adds a "none" security choice the page doesn't offer).
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… node e2e/live-import.mjs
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
for (const [n, l] of [["Anita Rao", "anita"], ["Old Provider", "old"]]) {
  await p.click("text=New mailbox"); await p.fill("#mb-name", n); await p.fill("#mb-local", l); await p.check("text=I'll type one");
  await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${l}@${DOMAIN} created.`);
}
await p.goto(base + "#inbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");

// Mail waiting on the "old provider".
const { ImapFlow } = require("imapflow");
const OLD = `old@${DOMAIN}`;
const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: OLD, pass: PW }, logger: false });
await c.connect(); await c.mailboxCreate(["Clients", "Acme"]);
for (let i = 1; i <= 12; i++) await c.append(i <= 8 ? "INBOX" : "Clients/Acme", `From: Meena <meena@client.example>\r\nTo: ${OLD}\r\nSubject: Old message ${i}\r\nMessage-ID: <old${i}.${RUN}@client.example>\r\nDate: Mon, 03 Mar 2025 10:00:00 +0530\r\n\r\nHello ${i}\r\n`, i % 3 ? ["\\Seen"] : []);
await c.logout();

await p.click("role=button[name='Mail settings']"); await p.click("role=tab[name='Import mail']");
await p.waitForSelector("role=form[name='Import from another server']");
await shot("imp1-form");
await p.selectOption("#imp-prov", "other");
await p.fill("#imp-host", "127.0.0.1"); await p.fill("#imp-port", process.env.IMAP_PORT);
await p.evaluate(() => { const o = document.createElement("option"); o.value = "none"; o.textContent = "None (test)"; document.querySelector("#imp-tls").appendChild(o); });
await p.selectOption("#imp-tls", "none");
await p.fill("#imp-user", OLD); await p.fill("#imp-pass", "wrong password");
await p.click("role=button[name='Start import']"); await p.waitForSelector("text=didn't accept that username and password");
await p.fill("#imp-pass", PW); await p.click("role=button[name='Start import']");
await p.waitForSelector("role=list[name=Imports] >> text=Finished", { timeout: 60_000 });
await p.waitForSelector("text=12 copied");
await p.click("role=list[name=Imports] >> text=Folders");
await shot("imp2-done");

await p.click("role=button[name='Back to mail']");
await p.waitForSelector("role=navigation[name=Folders] >> text=Acme");
await p.waitForSelector("text=Old message 8");

await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live import flow OK");
