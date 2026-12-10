/**
 * Browser test of threat protection and customer-held keys against the real stack: mail is delivered over LMTP to a
 * Dovecot running the Sieve filter from infrastructure/ansible (services/core-api/test/dovecot.ts with { scan, master }),
 * and a Vault Transit stand-in (services/core-api/test/vault-stub.ts) plays the customer's key service.
 *   WEB_URL=… DATABASE_URL=… IMAP_PORT=… LMTP_PORT=… VAULT_URL=… VAULT_TOKEN=… node e2e/live-threats.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const nodemailer = require("nodemailer");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `frequentresearch${RUN % 100000}.example`, ANITA = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
for (const k of ["DATABASE_URL", "IMAP_PORT", "LMTP_PORT", "VAULT_URL", "VAULT_TOKEN"]) if (!process.env[k]) throw new Error(`set ${k}`);
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
p.on("dialog", (d) => d.accept());
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
for (const [n, l] of [["Anita Rao", "anita"], ["Kunal Sharma", "kunal"]]) {
  await p.click("text=New mailbox"); await p.fill("#mb-name", n); await p.fill("#mb-local", l); await p.check("text=I'll type one");
  await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${l}@${DOMAIN} created.`);
}

// Mail arrives through Dovecot (LMTP), which passes each message through SampMail's scanner.
const lmtp = nodemailer.createTransport({ host: "127.0.0.1", port: Number(process.env.LMTP_PORT), lmtp: true, secure: false, ignoreTLS: true });
const label = DOMAIN.split(".")[0];
const typo = `${label.slice(0, 10)}${label.slice(11)}.example`; // one letter missing
const send = (raw) => lmtp.sendMail({ envelope: { from: "x@outside.example", to: [ANITA] }, raw });
const head = (from, subject, extra = []) => [`From: ${from}`, `To: ${ANITA}`, `Subject: ${subject}`, `Message-ID: <${Math.random().toString(36).slice(2)}@x.example>`, `Date: ${new Date().toUTCString()}`, ...extra, "MIME-Version: 1.0"];
await send([...head(`"Accounts Team" <accounts@${typo}>`, "Updated bank details for invoice 4471"), "Content-Type: text/plain", "", "Please use our new account from today: 50200012345678, IFSC HDFC0000123.", ""].join("\r\n"));
await send([...head('"Kunal Sharma" <kunal.sharma.office@gmail.example>', "Are you at your desk?"), "Content-Type: text/plain", "", "Need you to buy 5 gift cards for a client, urgently. Keep it quiet.", ""].join("\r\n"));
await send([...head('"HR" <hr@payroll-partner.example>', "Salary slip November", ['Content-Type: multipart/mixed; boundary="b"']), "", "--b", "Content-Type: text/plain", "", "Your slip is attached.", "--b",
  'Content-Type: application/octet-stream; name="Salary-Nov.pdf.exe"', "Content-Transfer-Encoding: base64", 'Content-Disposition: attachment; filename="Salary-Nov.pdf.exe"', "", Buffer.from("MZ\x90\x00\x03").toString("base64"), "--b--", ""].join("\r\n"));
await send([...head('"Meena (Client)" <meena@client.example>', "Lunch on Friday?"), "Content-Type: text/plain", "", "Shall we meet at 1?", ""].join("\r\n"));
const held = Number((await db.query("SELECT count(*) FROM quarantine q JOIN mailboxes m ON m.id = q.mailbox_id WHERE m.address = $1", [ANITA])).rows[0].count);
if (held !== 2) fail(`expected 2 held messages, got ${held}`);

await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [`kunal+${RUN}@fr.example`]);
await p.goto(base + "#security"); await p.reload(); await p.waitForSelector("text=Recent detections");
await p.waitForSelector("text=Updated bank details for invoice 4471");
await shot("t1-threats");

await p.click("role=tab[name=Quarantine]"); await p.waitForSelector("text=Held messages");
await p.locator("li", { hasText: "Updated bank details" }).getByRole("button", { name: "Look inside" }).click();
await p.waitForSelector("text=50200012345678");
await shot("t2-quarantine");

await p.click("role=tab[name='Protection rules']"); await p.waitForSelector("text=What to do with risky mail");
await p.click("text=Add a person"); await p.fill("#vip-n-0", "Meera Iyer"); await p.fill("#vip-a-0", "meera.iyer@board.example");
await p.fill("#p-doms", "hdfcbank.com"); await p.click("role=button[name='Save rules']"); await p.waitForSelector("text=Threat protection rules saved");
await p.fill("#t-name", "Meera Iyer"); await p.fill("#t-addr", "meera.iyer.director@gmail.example"); await p.click("role=button[name=Check]");
await p.waitForSelector("text=Would be delivered with a warning");
await p.fill("#t-name", "HDFC Bank"); await p.fill("#t-addr", "alerts@hdfcbenk.com"); await p.click("role=button[name=Check]");
await p.waitForSelector("text=Would be held");
await shot("t3-rules");

// The lookalike watch looks candidates up in DNS; this machine has no internet DNS for the test domain, so the
// candidates it would find are recorded the way the watch records them.
const org = (await db.query("SELECT org_id FROM domains WHERE name = $1", [DOMAIN])).rows[0].org_id;
await db.query(`INSERT INTO lookalike_domains (org_id, domain, lookalike, technique, has_mx, addresses) VALUES ($1,$2,$3,'typo',true,'{"MX mx.bad.example"}'), ($1,$2,$4,'different_ending',false,'{"A 203.0.113.9"}')`, [org, DOMAIN, typo, `${label}.co`]);
await p.click("role=tab[name='Lookalike domains']"); await p.waitForSelector(`text=${typo}`);
await shot("t4-lookalikes");

// Customer-held key.
await p.click("role=tab[name='Encryption keys']"); await p.waitForSelector("text=Who holds your encryption key");
await p.fill("#k-url", process.env.VAULT_URL); await p.fill("#k-name", "sampmail"); await p.fill("#k-tok", process.env.VAULT_TOKEN);
await p.click("role=button[name=Test]"); await p.waitForSelector("text=…and unwrapped it again correctly.");
await p.click("role=button[name='Use my key']"); await p.waitForSelector("text=Your key now protects this organisation's data.");
await p.waitForSelector("text=Key service:");
await shot("t5-customer-key");

// Released mail: the quarantine still opens with the customer's key.
await p.click("role=tab[name=Quarantine]");
await p.locator("li", { hasText: "Updated bank details" }).getByRole("button", { name: "Release to inbox" }).click();
await p.waitForSelector(`text=Released to ${ANITA}.`);

// Anita's webmail: the warned message shows why, and held mail is listed.
await p.goto(base + "#inbox"); await p.waitForSelector("text=Open your mailbox");
await p.fill("#wm-address", ANITA); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("text=[Caution: outside sender] Are you at your desk?");
await p.click("text=[Caution: outside sender] Are you at your desk?");
await p.waitForSelector("text=Be careful with this message");
await shot("t6-webmail-warning");
await p.click("role=button[name='Held for safety']"); await p.waitForSelector("text=Salary slip November");
await p.click("role=button[name=/ask to release/]"); await p.waitForSelector("text=Asked to release");
await shot("t7-held-for-safety");

await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(400);
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live threat protection flow OK");
