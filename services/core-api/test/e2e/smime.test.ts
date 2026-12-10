/**
 * S/MIME in webmail, end to end against a real Dovecot: adding certificates, sending signed and encrypted mail through
 * the mailbox's SMTP sign-in, reading it (signature checked, decrypted), and remembering senders' certificates.
 * Certificates come from OpenSSL. Skipped where Dovecot or OpenSSL isn't installed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImapFlow } from "imapflow";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
let base = "", root = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null;
const closers: (() => Promise<void>)[] = [];
const sent: { user: string; to: string[]; raw: string }[] = [];
const smtp = new SMTPServer({
  authOptional: false, allowInsecureAuth: true, disabledCommands: ["STARTTLS"], logger: false,
  onAuth(a, _s, cb) { cb(null, { user: a.username }); },
  onData(stream, s, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { sent.push({ user: String(s.user), to: s.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(c).toString() }); cb(); }); },
});
const ANITA = "anita@frequentresearch.example", RAVI = "ravi@frequentresearch.example", PASS = "anita mailbox passphrase";

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  if (hasDovecot) dovecot = await startDovecot(url);
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" }, rejectUnauthorized: true },
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); root = (await app.getUrl()).replace("[::1]", "127.0.0.1"); base = root + "/v1"; closers.push(() => app.close());
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const S: Record<string, any> = {};
const hasOpenssl = (() => { try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const skip = (!hasDovecot && "Dovecot not installed") || (!hasOpenssl && "openssl not installed");
const dir = mkdtempSync(join(tmpdir(), "smime-e2e-"));
const ossl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
const p12For = (name: string, addr: string) => {
  ossl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}/emailAddress=${addr}`, "-config", "o.cnf"]);
  ossl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-days", "30", "-extfile", "o.cnf", "-extensions", "user"]);
  ossl(["pkcs12", "-export", "-in", `${name}.pem`, "-inkey", `${name}.key`, "-certfile", "ca.pem", "-out", `${name}.p12`, "-passout", "pass:export pw", "-legacy"]);
  return readFileSync(join(dir, `${name}.p12`)).toString("base64");
};
const deliver = (to: string, raw: string) => (async () => {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user: to, pass: PASS }, logger: false });
  await c.connect(); try { const r = await c.append("INBOX", raw, []); return (r as any).uid as number; } finally { await c.logout(); }
})();

test("set up: two mailboxes and a certificate for each", { skip }, async () => {
  const owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  const org = (await call("POST", "/orgs", { token: owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${org}/domains`, { token: owner, body: { name: "frequentresearch.example" } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token: owner });
  for (const [l, n] of [["anita", "Anita Rao"], ["ravi", "Ravi Kumar"]]) await call("POST", `/orgs/${org}/mailboxes`, { token: owner, body: { domainId: d.id, localPart: l, name: n, password: PASS } });
  S.A = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
  S.R = (await call("POST", "/webmail/login", { body: { address: RAVI, password: PASS } })).body.token;
  writeFileSync(join(dir, "o.cnf"), "[req]\ndistinguished_name=dn\n[dn]\n[ca]\nbasicConstraints=critical,CA:true\nkeyUsage=keyCertSign\n[user]\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=emailProtection\n");
  ossl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "30", "-subj", "/CN=Test CA", "-config", "o.cnf", "-extensions", "ca"]);
  S.anitaP12 = p12For("anita", ANITA); S.raviP12 = p12For("ravi", RAVI);
});

test("adding a certificate: checks its password and address, then shows it", { skip }, async () => {
  assert.equal((await call("GET", "/webmail/smime", { webmail: S.A })).body.certificate, null);
  const wrong = await call("POST", "/webmail/smime", { webmail: S.A, body: { file: S.anitaP12, passphrase: "nope" } });
  assert.equal(wrong.status, 400); assert.equal(wrong.body.fields[0].field, "passphrase");
  const other = await call("POST", "/webmail/smime", { webmail: S.A, body: { file: S.raviP12, passphrase: "export pw" } });
  assert.equal(other.status, 400); assert.match(other.body.fields[0].problem, /different email address/);
  const ok = await call("POST", "/webmail/smime", { webmail: S.A, body: { file: S.anitaP12, passphrase: "export pw" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.match(ok.body.certificate.subject, /anita/); assert.equal(ok.body.signByDefault, true);
  assert.equal((await call("POST", "/webmail/smime", { webmail: S.R, body: { file: S.raviP12, passphrase: "export pw" } })).status, 200);
  const row = (await db.query("SELECT key_enc FROM mailbox_smime LIMIT 1")).rows[0];
  assert.doesNotMatch(row.key_enc, /PRIVATE KEY/);
});

test("signed mail: sent signed, read with the signature checked, and the sender's certificate remembered", { skip }, async () => {
  assert.equal((await call("POST", "/webmail/send", { webmail: S.R, body: { to: [ANITA], subject: "Signed quote", text: "Quote: 4,200 per panel.", smime: { sign: true } } })).status, 200);
  const raw = sent.at(-1)!.raw;
  assert.match(raw, /multipart\/signed/); assert.match(raw, /4,200 per panel/);
  const uid = await deliver(ANITA, raw);
  const m = (await call("GET", `/webmail/messages/${uid}?folder=INBOX`, { webmail: S.A })).body;
  assert.deepEqual({ signed: m.smime.signed, valid: m.smime.valid, signer: m.smime.signer, encrypted: m.smime.encrypted }, { signed: true, valid: true, signer: RAVI, encrypted: false });
  assert.match(m.text, /4,200 per panel/); assert.deepEqual(m.attachments, [], "the signature isn't listed as an attachment");
  const peers = (await call("GET", `/webmail/smime/peers?addresses=${RAVI},stranger@else.example`, { webmail: S.A })).body;
  assert.deepEqual(peers, { canEncryptTo: [RAVI], missing: ["stranger@else.example"] });

  // A changed message fails the check.
  const bad = await deliver(ANITA, raw.replace("4,200", "9,900"));
  const b = (await call("GET", `/webmail/messages/${bad}?folder=INBOX`, { webmail: S.A })).body;
  assert.equal(b.smime.valid, false); assert.match(b.smime.problem, /changed/);
});

test("encrypted mail: only for known certificates, unreadable in transit, readable by both people", { skip }, async () => {
  const no = await call("POST", "/webmail/send", { webmail: S.A, body: { to: [RAVI, "stranger@else.example"], subject: "x", text: "x", smime: { encrypt: true } } });
  assert.equal(no.status, 400); assert.match(no.body.message, /stranger@else\.example/);
  const n = sent.length;
  const ok = await call("POST", "/webmail/send", { webmail: S.A, body: { to: [RAVI], subject: "Encrypted rates", text: "Confidential rate card: 3,100.", smime: { sign: true, encrypt: true } } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(sent.length, n + 1);
  const raw = sent.at(-1)!.raw;
  assert.match(raw, /enveloped-data/); assert.doesNotMatch(raw, /3,100/); assert.match(raw, /^Subject: Encrypted rates/m);
  const uid = await deliver(RAVI, raw);
  const r = (await call("GET", `/webmail/messages/${uid}?folder=INBOX`, { webmail: S.R })).body;
  assert.deepEqual({ encrypted: r.smime.encrypted, signed: r.smime.signed, valid: r.smime.valid, signer: r.smime.signer }, { encrypted: true, signed: true, valid: true, signer: ANITA });
  assert.match(r.text, /3,100/);
  // Anita's own copy in Sent is encrypted to her too.
  const sentList = (await call("GET", "/webmail/messages?folder=Sent", { webmail: S.A })).body.messages;
  const mine = (await call("GET", `/webmail/messages/${sentList.find((x: any) => x.subject === "Encrypted rates").uid}?folder=Sent`, { webmail: S.A })).body;
  assert.match(mine.text, /3,100/); assert.equal(mine.smime.encrypted, true);
  // Someone without the certificate sees that it's encrypted, not the content.
  await call("DELETE", "/webmail/smime", { webmail: S.R });
  const locked = (await call("GET", `/webmail/messages/${uid}?folder=INBOX`, { webmail: S.R })).body;
  assert.equal(locked.smime.encrypted, true); assert.match(locked.smime.problem, /Add your S\/MIME certificate/); assert.doesNotMatch(locked.text ?? "", /3,100/);
});

test("signed or encrypted mail can't be scheduled yet", { skip }, async () => {
  const r = await call("POST", "/webmail/schedule", { webmail: S.A, body: { to: [RAVI], subject: "later", text: "x", sendAt: new Date(Date.now() + 3600_000).toISOString(), smime: { sign: true } } });
  assert.ok([400, 503].includes(r.status));
});
