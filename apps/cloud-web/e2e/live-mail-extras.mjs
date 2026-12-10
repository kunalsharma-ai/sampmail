/**
 * Browser test of My Email extras (bookmarks, email to task, promises, people) against the real stack (API + Dovecot).
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… node e2e/live-mail-extras.mjs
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
await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.check("text=I'll type one");
await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=anita@${DOMAIN} created.`);

// A few weeks of real-looking mail, straight into the mailbox over IMAP.
const { ImapFlow } = require("imapflow");
const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ADDRESS, pass: PW }, logger: false });
await c.connect();
const day = (n) => new Date(Date.now() - n * 864e5);
const raw = (o) => [`From: ${o.from}`, `To: ${o.to}`, `Subject: ${o.subject}`, `Date: ${o.date.toUTCString()}`, `Message-ID: <${o.id}.${RUN}@test>`, ...(o.re ? [`In-Reply-To: <${o.re}.${RUN}@test>`] : []), "Content-Type: text/plain; charset=utf-8", "", o.text, ""].join("\r\n");
const people = [["Meena Shah", "meena@healthco.example"], ["Ravi Kumar", "ravi@vendor.example"], ["Priya Nair", "priya@healthco.example"], ["Arjun Mehta", "arjun@retail.example"], ["Sara Khan", "sara@agency.example"], ["Dev Patel", "dev@retail.example"], ["Lina Gomez", "lina@globalpanel.example"]];
await c.mailboxCreate("Sent").catch(() => null);
let n = 0;
for (const [i, [name, addr]] of people.entries()) {
  for (let k = 0; k < 7 - i; k++) {
    const id = `t${i}-${k}`;
    await c.append("INBOX", raw({ from: `${name} <${addr}>`, to: ADDRESS, subject: `Project update ${k + 1}`, text: k === 0 && i === 0 ? "Hi Anita,\nWe will send the signed contract by Friday.\nThanks" : "Quick update on the study.", date: day(40 - i * 3 - k * 2), id }), ["\\Seen"]);
    if (k % 2 === 0 && i !== 1) await c.append("Sent", raw({ from: ADDRESS, to: `${name} <${addr}>`, subject: `Re: Project update ${k + 1}`, text: k === 0 ? `Hi ${name.split(" ")[0]},\nThanks. I'll share the revised quotation tomorrow. Let me check with the field team and get back to you.\n\n> earlier` : "Thanks, noted.", date: day(40 - i * 3 - k * 2 - 0.4), id: `s${i}-${k}`, re: id }), ["\\Seen"]);
    n++;
  }
}
await c.append("INBOX", raw({ from: "Ravi Kumar <ravi@vendor.example>", to: ADDRESS, subject: "Invoice question for November", text: "Can you check the invoice? I'll call you on Monday to discuss.", date: day(3), id: "r-last" }));
await c.append("INBOX", raw({ from: "Meena Shah <meena@healthco.example>", to: ADDRESS, subject: "Healthcare study: questionnaire v3", text: "Hi Anita,\nPlease review the questionnaire and send comments by 18 Dec.\nMeena", date: day(1), id: "m-last" }));
await c.logout();

await p.goto(base + "#inbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");
await p.click("text=Healthcare study: questionnaire v3");
await p.click("role=button[name=Bookmark]"); await p.waitForSelector("text=Bookmarked.");
await p.click("role=button[name='Make task']");
await p.waitForFunction(() => document.querySelector("#tfm-due")?.value?.endsWith("-12-18"));
await p.fill("#tfm-title", "Send comments on questionnaire v3");
await shot("x1-task-from-mail");
await p.click("role=button[name='Save task']"); await p.waitForSelector("text=Added to Tasks.");
await p.click("role=tab[name=Tasks]"); await p.waitForSelector("text=Send comments on questionnaire v3");

await p.click("role=tab[name=Bookmarks]"); await p.waitForSelector("role=button[name='Healthcare study: questionnaire v3']");
await p.fill("#bm-url", "https://example.com/healthcare-brief"); await p.fill("#bm-title", "Healthcare brief (shared drive)"); await p.click("text=Keep link");
await p.waitForSelector("text=Healthcare brief (shared drive)");
await shot("x2-bookmarks");
await p.click("role=button[name='Healthcare study: questionnaire v3']");
await p.waitForSelector("role=region[name=Message] >> text=Please review the questionnaire", { timeout: 10000 }).catch(async () => { await p.waitForSelector("text=Please review the questionnaire"); });

await p.click("role=tab[name=Promises]");
await p.waitForSelector("text=You promised"); await p.waitForSelector("text=We will send the signed contract by Friday.");
await shot("x3-promises");
await p.click("role=button[name='Add to Tasks'] >> nth=0"); await p.waitForSelector("text=Added to Tasks.");

await p.click("role=tab[name=People]"); await p.waitForSelector("text=Waiting on your reply"); await p.waitForSelector("text=Top organisations");
await shot("x4-people");

await ctx.close();
await b.close(); await db.end();
if (errs.filter((e) => !/Failed to load resource/.test(e)).length) { console.error(errs); process.exit(1); }
console.log("ok: mail extras");
