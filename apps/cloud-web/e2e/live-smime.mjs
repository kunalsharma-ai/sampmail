/**
 * Browser test of S/MIME in My Email against the real stack (API, Dovecot, SMTP sink): adding a certificate, reading a
 * signed message (badge), and sending an encrypted reply. Certificates come from OpenSSL; the sink's copies are put
 * into the recipient's mailbox over IMAP (IMAP_PORT), standing in for delivery.
 *   WEB_URL=… API_URL=http://127.0.0.1:4000 DATABASE_URL=… IMAP_PORT=… MAIL_DIR=/tmp/mail node e2e/live-smime.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
const API = process.env.API_URL ?? "http://127.0.0.1:4000";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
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

// Certificates for both people, from a test authority.
const dir = mkdtempSync(join(tmpdir(), "smime-live-"));
const ossl = (a) => execFileSync("openssl", a, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
writeFileSync(join(dir, "o.cnf"), "[req]\ndistinguished_name=dn\n[dn]\n[ca]\nbasicConstraints=critical,CA:true\nkeyUsage=keyCertSign\n[user]\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=emailProtection\n");
ossl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "30", "-subj", "/CN=Frequent Research Test CA", "-config", "o.cnf", "-extensions", "ca"]);
const RAVI = `ravi@${DOMAIN}`;
for (const [n, a] of [["anita", ADDRESS], ["ravi", RAVI]]) {
  ossl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${n}.key`, "-out", `${n}.csr`, "-subj", `/CN=${n}/emailAddress=${a}`, "-config", "o.cnf"]);
  ossl(["x509", "-req", "-in", `${n}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${n}.pem`, "-days", "30", "-extfile", "o.cnf", "-extensions", "user"]);
  ossl(["pkcs12", "-export", "-in", `${n}.pem`, "-inkey", `${n}.key`, "-certfile", "ca.pem", "-out", `${n}.p12`, "-passout", "pass:export pw", "-legacy"]);
}
const { ImapFlow } = require("imapflow");
const deliver = async (to, file) => { const c = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: to, pass: PW }, logger: false }); await c.connect(); await c.append("INBOX", readFileSync(join(MAIL_DIR, file)), []); await c.logout(); };
const sinkFiles = (to) => readdirSync(MAIL_DIR).filter((f) => f.startsWith(`${to}.`)).sort();

// Ravi (through the API) adds his certificate and sends Anita a signed message.
const api = async (method, path, token, body) => { const r = await fetch(`${API}/v1/webmail${path}`, { method, headers: { "content-type": "application/json", ...(token ? { "x-webmail-session": token } : {}) }, body: body && JSON.stringify(body) }); return r.json(); };
const rt = (await api("POST", "/login", null, { address: RAVI, password: PW })).token;
await api("POST", "/smime", rt, { file: readFileSync(join(dir, "ravi.p12")).toString("base64"), passphrase: "export pw" });
const before = sinkFiles(ADDRESS).length;
await api("POST", "/send", rt, { to: [ADDRESS], subject: "Signed: panel quote", text: "Quote: 4,200 per panel.", smime: { sign: true } });
const toAnita = sinkFiles(ADDRESS); if (toAnita.length !== before + 1) fail("signed message should reach the sink");
await deliver(ADDRESS, toAnita.at(-1));

// Anita adds her certificate in Mail settings.
await p.goto(base + "#inbox"); await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");
await p.click("role=button[name='Mail settings']"); await p.click("role=tab[name=/S\\/MIME/]");
await p.setInputFiles("#sm-file", join(dir, "ravi.p12")); await p.fill("#sm-pass", "export pw");
await p.click("role=button[name='Add certificate']"); await p.waitForSelector("text=different email address");
await p.setInputFiles("#sm-file", join(dir, "anita.p12"));
await p.click("role=button[name='Add certificate']"); await p.waitForSelector("text=Your certificate");
await shot("sm1-settings");
await p.click("role=button[name='Back to mail']");

// The signed message shows who signed it.
await p.click("text=Signed: panel quote"); await p.waitForSelector(`text=Signed by ${RAVI}`);
await shot("sm2-signed");

// Reply encrypted: Ravi's certificate is known now.
await p.click("role=button[name=Reply]"); await p.waitForSelector("role=dialog[name='Write a message']");
await p.check("role=checkbox[name=/Encrypt/]");
await p.fill("#c-body", "Confidential: our rate is 3,100.");
await p.waitForTimeout(600);
if (await p.isVisible("text=No certificate yet for")) fail("Ravi's certificate should be known");
await shot("sm3-compose");
const n = sinkFiles(RAVI).length;
await p.click("role=dialog >> role=button[name=Send]"); await p.waitForSelector("role=dialog[name='Write a message']", { state: "detached" });
const toRavi = sinkFiles(RAVI); if (toRavi.length !== n + 1) fail("encrypted reply should be sent");
const raw = readFileSync(join(MAIL_DIR, toRavi.at(-1)), "utf8");
if (!/enveloped-data/.test(raw) || /3,100/.test(raw)) fail("reply should be encrypted in transit");
const out = execFileSync("openssl", ["cms", "-decrypt", "-recip", "ravi.pem", "-inkey", "ravi.key"], { cwd: dir, input: raw }).toString();
if (!/multipart\/signed/.test(out) || !/3,100/.test(out.replace(/=\r?\n/g, ""))) fail("Ravi's key should open it, signed inside");

// An unknown recipient can't get encrypted mail.
await p.click("role=button[name=Write]"); await p.fill("#c-to", "stranger@else.example"); await p.check("role=checkbox[name=/Encrypt/]");
await p.waitForSelector("text=No certificate yet for stranger@else.example");
await p.click("role=button[name='Close without sending']");

await db.end();
const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live smime flow OK");
