/**
 * Browser test of Email Accounts against a running Core API: create mailboxes (generated and typed passwords),
 * search, change storage, suspend/reactivate, new password, aliases, mail app settings, delete.
 * DATABASE_URL lets the test mark its fresh domain as verified (test shortcut for environments without DNS).
 *   WEB_URL=http://127.0.0.1:8766/ DATABASE_URL=postgres://… node e2e/live-mailboxes.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
await p.goto(base + "#accounts"); await p.waitForSelector("text=1 domain can't have addresses yet");
const prove = async (name) => {
  if (!process.env.DATABASE_URL) return;
  const pg = require("pg"); const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  await c.query("UPDATE domains SET verified_at = now() WHERE name = $1", [name]); await c.end();
};
await prove(DOMAIN);
await p.reload(); await p.waitForSelector("text=New mailbox");

await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.click("text=Create mailbox");
await p.waitForSelector(`text=Password for anita@${DOMAIN}`); await shot("b1-generated-password");
const pw = await p.locator("[role=alert] code").innerText(); if (!/^[a-zA-Z2-9]{5}(-[a-zA-Z2-9]{5}){3}$/.test(pw)) throw new Error("bad generated password " + pw);
// Mail app setup, offered while the password is on screen (needs MAIL_IMAP_HOST and MAIL_SMTP_HOST on the API; the ports are whatever it says).
const A = `anita@${DOMAIN}`, setup = `section[aria-label='Mail app setup for ${A}']`;
await p.click("text=Set up a mail app"); await p.waitForSelector(setup);
const { mailboxes: H } = await p.evaluate(async (u) => (await fetch(u)).json(), `${process.env.API_URL ?? "http://127.0.0.1:4000"}/v1/meta`);
const download = async (button, name, lines) => {
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click(`text=${button}`)]);
  if (dl.suggestedFilename() !== name) throw new Error("wrong file name " + dl.suggestedFilename());
  const text = readFileSync(await dl.path(), "utf8");
  for (const l of lines) if (!text.includes(l)) throw new Error(`${name} lacks ${l}`);
  if (text.includes(pw)) throw new Error(`${name} holds the password`);
  return text;
};
await download("Download Outlook setup file", `outlook-${A}.prf`, ["OverwriteProfile=Append", "Account1=IMAP_I_Mail", "DisplayName=Anita Rao", `EmailAddress=${A}`, `IMAPUserName=${A}`, `IMAPPort=${H.imapPort}`, "IMAPUseSSL=1", `SMTPPort=${H.smtpPort}`, `SMTPSecureConnection=${H.smtpTls === "tls" ? 1 : 2}`].map((l) => `\r\n${l}\r\n`));
await shot("b1b-outlook");
await p.click(`${setup} >> role=tab[name='iPhone, iPad, Mac']`);
const apple = await download("Download Apple setup file", `mail-${A}.mobileconfig`, ["<string>com.apple.mail.managed</string>", `<key>EmailAddress</key><string>${A}</string>`, `<key>IncomingMailServerPortNumber</key><integer>${H.imapPort}</integer>`, `<key>OutgoingMailServerPortNumber</key><integer>${H.smtpPort}</integer>`]);
writeFileSync(`${OUT}/anita.mobileconfig`, apple); await shot("b1c-apple");
await p.click(`${setup} >> role=tab[name='Android']`); await p.waitForSelector(`img[alt='QR code that sets up ${A} in Thunderbird for Android']`); await shot("b1d-android");
await p.click(`${setup} >> role=tab[name='Thunderbird, Evolution']`); await p.waitForSelector("text=Thunderbird on a computer"); await shot("b1e-thunderbird");
await p.click("role=button[name='Close mail app setup']");
await p.click("text=I've passed it on safely");
await p.click("text=New mailbox"); await p.fill("#mb-name", "Ravi"); await p.fill("#mb-local", "postmaster"); await p.click("text=Create mailbox");
await p.waitForSelector("text=This name is reserved."); await p.fill("#mb-local", "ravi"); await p.check("text=I'll type one");
await p.fill("#mb-pw", "short"); await p.click("text=Create mailbox"); await p.waitForSelector("text=Use at least 10 characters.");
await p.fill("#mb-pw", "ravi mailbox passphrase"); await p.click("text=Create mailbox"); await p.waitForSelector(`text=ravi@${DOMAIN} created.`);

await p.fill("#mb-q", "anita"); await p.waitForSelector(`text=ravi@${DOMAIN}`, { state: "detached" }); await p.fill("#mb-q", "");
await p.selectOption(`select[id^='q-']:near(:text('ravi@${DOMAIN}'))`, "10240"); await p.waitForSelector(`text=Storage for ravi@${DOMAIN} changed.`);
await p.click(`role=button[name='Suspend ravi@${DOMAIN}']`); await p.waitForSelector("text=Suspended");
await p.click(`role=button[name='Reactivate ravi@${DOMAIN}']`); await p.waitForSelector(`text=ravi@${DOMAIN} is active again.`);
await p.click(`role=button[name='New password for anita@${DOMAIN}']`); await p.waitForSelector(`text=New password for anita@${DOMAIN}`);
await p.click("text=I've passed it on safely"); await shot("b2-mailboxes");
await p.click(`role=button[name='Set up a mail app for ravi@${DOMAIN}']`); await p.waitForSelector(`text=Mail app setup for ravi@${DOMAIN}`); await p.click("role=button[name='Close mail app setup']");

await p.click("role=tab[name=/Aliases/]"); await p.fill("#al-local", "support"); await p.fill("#al-dest", `anita@${DOMAIN}, ravi@${DOMAIN}`);
await p.click("text=Add alias"); await p.waitForSelector(`text=support@${DOMAIN} now forwards to 2 addresses.`);
await p.fill("#al-local", "anita"); await p.fill("#al-dest", "x@example.net"); await p.click("text=Add alias"); await p.waitForSelector("text=Already in use.");
await shot("b3-aliases");
await p.click("role=tab[name='Mail app settings']"); await p.waitForSelector("text=Incoming (IMAP)"); await shot("b4-mail-app-settings");

await p.click("role=tab[name=/Mailboxes/]"); await p.click(`role=button[name='Delete ravi@${DOMAIN}']`); await p.click(`text=Delete ravi@${DOMAIN}?`);
await p.waitForSelector(`text=ravi@${DOMAIN} deleted.`);

// A second domain: shown with the reason until it's proved, then usable straight after Check now.
const SECOND = `second${RUN}.example`;
await p.goto(base + "#domains"); await p.fill("#new-domain", SECOND); await p.click("text=Add domain"); await p.waitForSelector(`h2:has-text('${SECOND}')`);
await p.goto(base + "#accounts"); await p.waitForSelector(`text=_sampmail.${SECOND}`);
await p.click(`role=button[name='Check ${SECOND} now']`); await p.waitForSelector(`text=${SECOND} isn't proved yet.`, { timeout: 60000 });
await p.click("role=button[name='New mailbox']");
if (!(await p.locator(`#mb-domain option:has-text('${SECOND}')`).evaluate((o) => o.disabled))) throw new Error("an unproved domain can be chosen");
await shot("b6-second-domain");
await prove(SECOND); await p.click(`role=button[name='Check ${SECOND} now']`); await p.waitForSelector(`text=${SECOND} is ready.`, { timeout: 60000 });
await p.selectOption("#mb-domain", { label: SECOND }); await p.fill("#mb-name", "Support"); await p.fill("#mb-local", "support"); await p.click("text=Create mailbox");
await p.waitForSelector(`text=Password for support@${SECOND}`); await p.click("text=I've passed it on safely");
await p.goto(base + "#domains"); await p.fill("#new-domain", `third${RUN}.example`); await p.click("text=Add domain"); await p.goto(base + "#accounts"); await p.waitForSelector("text=1 domain can't have addresses yet");

// Every "create an email account" button opens the real form, not the prototype's wizard, and Simple mode lists Email Accounts.
await p.goto(base + "#home"); await p.click("role=button[name='Create an email address']"); await p.waitForSelector("form[aria-label='New mailbox']");
if (await p.locator("text=Who is this email address for?").count()) throw new Error("the demo wizard opened");
await p.selectOption("#mb-domain", { label: SECOND }); await p.fill("#mb-name", "Info"); await p.fill("#mb-local", "info"); await p.click("text=Create mailbox");
await p.waitForSelector(`text=Password for info@${SECOND}`); await p.click("text=I've passed it on safely");
await p.goto(base + "#create"); await p.click("button:text-is('Expert')"); await p.waitForSelector("text=Mail server");
if (await p.locator("#sm-main >> text=/Phase \\d|Simulated/").count()) throw new Error("Create New still offers things that aren't built");
await p.click("role=button[name='Email alias']"); await p.waitForSelector("#al-local");
await p.goto(base + "#home"); await p.click("nav >> role=button[name='Email Accounts']"); await p.waitForSelector("text=New mailbox");

await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(400);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("b5-mobile");
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
console.log(JSON.stringify({ unexpectedErrors: unexpected, mobileOverflow: ovf }));
if (unexpected.length || ovf) process.exitCode = 1;
await b.close();
