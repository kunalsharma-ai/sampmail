/**
 * Browser test of confidential messages against the real stack: Anita sends from webmail (through the SMTP sink, which
 * stands in for the mail server's submission port), the recipient opens the link from the delivered email in a separate
 * browser with the passcode, downloads the file and replies; the reply lands in Anita's inbox (Dovecot master user).
 *   WEB_URL=… DATABASE_URL=… MAIL_DIR=… node e2e/live-confidential.mjs   (API with WEB_APP_URL = the web app)
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `frequentresearch${RUN % 100000}.example`, ANITA = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const MEENA = `meena.${RUN % 100000}@client.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
for (const k of ["DATABASE_URL", "MAIL_DIR"]) if (!process.env[k]) throw new Error(`set ${k}`);
const fail = (m) => { throw new Error(m); };
const qp = (s) => s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
p.on("dialog", (d) => d.accept(d.defaultValue()));
const errs = []; const watch = (pg) => { pg.on("pageerror", (e) => errs.push(e.message)); pg.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); }); };
watch(p);
const shot = async (pg, n) => { await pg.waitForTimeout(600); return pg.screenshot({ path: `${OUT}/${n}.png` }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.check("text=I'll type one");
await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${ANITA} created.`);

await p.goto(base + "#inbox"); await p.waitForSelector("text=Open your mailbox");
await p.fill("#wm-address", ANITA); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");
await p.click("role=button[name=Write]"); await p.waitForSelector("role=dialog[name='Write a message']");
await p.fill("#c-to", MEENA); await p.fill("#c-subject", "Salary revision 2026");
await p.fill("#c-body", "Hi Meena,\n\nYour revised salary from April is 18.5 LPA. The letter is attached.\n\nAnita");
await p.setInputFiles("#c-files", { name: "revision-letter.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 salary revision letter") });
await p.check("text=Send confidentially");
await p.selectOption("#cf-verify", "passcode"); await p.fill("#cf-pass", "tulip-42-river");
await shot(p, "c1-compose-confidential");
await p.click("role=dialog >> role=button[name='Send confidentially']"); await p.waitForSelector("text=Sent.");

// The notice in Meena's mail: a link, no content.
let file = null;
for (let i = 0; i < 50 && !file; i++) { file = readdirSync(process.env.MAIL_DIR).find((f) => f.startsWith(MEENA)); if (!file) await p.waitForTimeout(200); }
if (!file) fail("no notice delivered");
const raw = qp(readFileSync(`${process.env.MAIL_DIR}/${file}`, "utf8"));
if (/18\.5 LPA|Salary revision/.test(raw)) fail("content leaked into the notice email");
const link = /(http\S+#secure=smc_[A-Za-z0-9_-]+)/.exec(raw)?.[1] ?? fail("no link in the notice");

// Meena, in her own browser, without a SampMail account.
const other = await b.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, acceptDownloads: true });
const m = await other.newPage(); watch(m);
await m.goto(link.replace(/^https?:\/\/[^/]+\//, base)); await m.waitForSelector("text=Anita Rao sent you a confidential message");
await m.fill("#portal-code", "wrong-pass"); await m.click("role=button[name='Open the message']"); await m.waitForSelector("text=4 tries left");
await shot(m, "c2-portal-passcode");
await m.fill("#portal-code", "tulip-42-river"); await m.click("role=button[name='Open the message']");
await m.waitForSelector("text=Your revised salary from April is 18.5 LPA");
const dl = m.waitForEvent("download"); await m.click("role=button[name='Download revision-letter.pdf']");
if ((await dl).suggestedFilename() !== "revision-letter.pdf") fail("download name");
await m.fill("#portal-reply", "Thank you Anita, received. Can we talk on Monday?"); await m.click("role=button[name='Send reply']");
await m.waitForSelector("text=Reply sent. It's in their inbox.");
await shot(m, "c3-portal-message");
await m.setViewportSize({ width: 390, height: 844 }); await m.waitForTimeout(400);
if (await m.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) fail("portal overflows on mobile");

// Back to Anita: the reply is in her inbox; the Confidential view shows the open, the reply and the log.
await p.click("role=navigation[name=Folders] >> text=Inbox"); await p.click("role=button[name='Check for new mail']"); await p.waitForSelector("text=Re: Salary revision 2026 [Confidential reply]");
await p.click("role=navigation[name=Folders] >> text=Confidential"); await p.waitForSelector("text=(opened 1×)");
await p.click("role=button[name='Details and activity']"); await p.waitForSelector("text=Thank you Anita, received.");
await p.click("text=/^Activity/");
await shot(p, "c4-confidential-sent");
await p.click("role=button[name='Withdraw for everyone']"); await p.waitForSelector("text=Withdrawn");
await m.reload(); await m.waitForSelector("text=Anita Rao has withdrawn this message.");

await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live confidential messages flow OK");
