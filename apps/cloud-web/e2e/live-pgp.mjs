/**
 * Browser test of PGP in My Email against the real stack (API, Dovecot, SMTP sink): making a key, reading a PGP-signed
 * message whose key came by Autocrypt, sending a PGP-encrypted reply, and the other side opening it. The sink's copies
 * are put into the recipient's mailbox over IMAP (IMAP_PORT), standing in for delivery.
 *   WEB_URL=… API_URL=http://127.0.0.1:4000 DATABASE_URL=… IMAP_PORT=… MAIL_DIR=/tmp/mail node e2e/live-pgp.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
const API = process.env.API_URL ?? "http://127.0.0.1:4000";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `pgp${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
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

const RAVI = `ravi@${DOMAIN}`;
const { ImapFlow } = require("imapflow");
const deliver = async (to, file) => { const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: to, pass: PW }, logger: false }); await c.connect(); await c.append("INBOX", readFileSync(join(MAIL_DIR, file)), []); await c.logout(); };
const sinkFiles = (to) => readdirSync(MAIL_DIR).filter((f) => f.startsWith(`${to}.`)).sort();
const api = async (method, path, token, body) => { const r = await fetch(`${API}/v1/webmail${path}`, { method, headers: { "content-type": "application/json", ...(token ? { "x-webmail-session": token } : {}) }, body: body && JSON.stringify(body) }); return r.json(); };

// Ravi (through the API) makes a PGP key and sends Anita a signed message; his key travels in its Autocrypt header.
const rt = (await api("POST", "/login", null, { address: RAVI, password: PW })).token;
const rk = await api("POST", "/pgp/generate", rt);
if (!rk.key?.fingerprint) fail("Ravi's key should be made");
const before = sinkFiles(ADDRESS).length;
await api("POST", "/send", rt, { to: [ADDRESS], subject: "Signed with PGP: panel quote", text: "Quote: 4,200 per panel.", pgp: { sign: true } });
const toAnita = sinkFiles(ADDRESS); if (toAnita.length !== before + 1) fail("signed message should reach the sink");
const signedRaw = readFileSync(join(MAIL_DIR, toAnita.at(-1)), "utf8");
if (!/protocol="application\/pgp-signature"/.test(signedRaw) || !/^Autocrypt: addr=ravi@/m.test(signedRaw)) fail("should be PGP/MIME signed with an Autocrypt header");
await deliver(ADDRESS, toAnita.at(-1));

// Anita makes her key in Mail settings → PGP.
await p.goto(base + "#inbox"); await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");
await p.click("role=button[name='Mail settings']"); await p.click("role=tab[name=PGP]");
await p.waitForSelector("text=No PGP key yet.");
await p.click("role=button[name='Make a key for me']"); await p.waitForSelector("text=Your PGP key");
await shot("pgp1-key");
await p.click("role=button[name='Back to mail']");

// Ravi's signed message checks out (his key came with it).
await p.click("text=Signed with PGP: panel quote"); await p.waitForSelector(`text=Signed by ${RAVI}`);
await shot("pgp2-signed");

// Reply encrypted with PGP.
await p.click("role=button[name=Reply]"); await p.waitForSelector("role=dialog[name='Write a message']");
await p.waitForSelector("role=dialog >> text=PGP");
await p.check("role=checkbox[name=/Encrypt/]");
await p.fill("#c-body", "Confidential: our rate is 3,100.");
await p.waitForTimeout(700);
if (await p.isVisible("text=No public key yet for")) fail("Ravi's key should be known");
await shot("pgp3-compose");
const n = sinkFiles(RAVI).length;
await p.click("role=dialog >> role=button[name=Send]"); await p.waitForSelector("role=dialog[name='Write a message']", { state: "detached" });
const toRavi = sinkFiles(RAVI); if (toRavi.length !== n + 1) fail("encrypted reply should be sent");
const raw = readFileSync(join(MAIL_DIR, toRavi.at(-1)), "utf8");
if (!/multipart\/encrypted; protocol="application\/pgp-encrypted"/.test(raw) || /3,100/.test(raw)) fail("reply should be PGP-encrypted in transit");
await deliver(RAVI, toRavi.at(-1));

// Ravi opens it: decrypted, and signed by Anita, whose key came in the reply's Autocrypt header.
const list = await api("GET", "/messages?folder=INBOX", rt);
const uid = list.messages.find((m) => /panel quote/.test(m.subject)).uid;
const got = await api("GET", `/messages/${uid}?folder=INBOX`, rt);
if (!got.pgp?.encrypted || got.pgp?.valid !== true || got.pgp?.signer !== ADDRESS || !/3,100/.test(got.text)) fail("Ravi should read the reply, signed by Anita: " + JSON.stringify(got.pgp));

// Someone without a known key can't get PGP-encrypted mail.
await p.click("role=button[name=Write]"); await p.fill("#c-to", "stranger@else.example"); await p.check("role=checkbox[name=/Encrypt/]");
await p.waitForSelector("text=No public key yet for stranger@else.example");
await p.click("role=button[name='Close without sending']");

// Anita's list of other people's keys shows Ravi's, learnt from his mail.
await p.click("role=button[name='Mail settings']"); await p.click("role=tab[name=PGP]");
await p.waitForSelector(`text=${RAVI}`); await p.waitForSelector("text=From their mail");
await shot("pgp4-people");

await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live pgp flow OK");
