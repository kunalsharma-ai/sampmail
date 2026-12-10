/**
 * Threat protection and customer-held keys, end to end. The scanner endpoint, quarantine, keys and lookalike watch run
 * everywhere; the delivery path (real Dovecot running the Sieve filter from infrastructure/ansible) and releasing held
 * mail into mailboxes run where Dovecot is installed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";
import { startVaultStub } from "../vault-stub.js";
import { OrgKeys } from "../../src/security/keys.js";
import { makeZip } from "../zip-builder.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
const TOKEN = randomBytes(24).toString("hex");
const MASTER = { user: "sampmail-bg", password: randomBytes(12).toString("hex") };
let base = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null, keys: OrgKeys;
let vault: Awaited<ReturnType<typeof startVaultStub>>;
const closers: (() => Promise<void>)[] = [];

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  vault = await startVaultStub({ token: "hvs.sampmail-test-token", key: "sampmail-fr" });
  closers.push(() => vault.close());
  if (hasDovecot) dovecot = await startDovecot(url, { master: MASTER, scan: { apiUrl: "http://127.0.0.1:1", token: TOKEN } });
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: TOKEN, allowPrivateWebhooks: false, allowPrivateKeyService: true,
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: 1, tls: "none" }, rejectUnauthorized: true, master: { ...MASTER, separator: "*" } },
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app.close());
  keys = app.get(OrgKeys);
  if (dovecot) writeFileSync(join(dovecot.dir, "scan.env"), `SAMPMAIL_API_URL=${base.replace(/\/v1$/, "")}\nSAMPMAIL_RELAY_TOKEN=${TOKEN}\n`);
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
async function scan(rcpt: string, raw: string | Buffer, token = TOKEN) {
  const res = await fetch(`${base}/relay/scan?rcpt=${encodeURIComponent(rcpt)}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "message/rfc822" }, body: typeof raw === "string" ? raw : new Uint8Array(raw) });
  return { status: res.status, action: res.headers.get("x-sampmail-action"), raw: Buffer.from(await res.arrayBuffer()) };
}
const DOMAIN = "frequentresearch.example", ANITA = `anita@${DOMAIN}`, PASS = "a mailbox passphrase";
const S: Record<string, any> = {};
const msg = (o: { from: string; subject: string; replyTo?: string; attach?: { name: string; data: Buffer }; extra?: string }) => [
  `From: ${o.from}`, `To: ${ANITA}`, ...(o.replyTo ? [`Reply-To: ${o.replyTo}`] : []), `Subject: ${o.subject}`, `Message-ID: <${randomBytes(6).toString("hex")}@sender.example>`,
  `Date: ${new Date().toUTCString()}`, ...(o.extra ? [o.extra] : []), "MIME-Version: 1.0",
  ...(o.attach ? ['Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain", "", `Body of ${o.subject}`, "--b",
    `Content-Type: application/octet-stream; name="${o.attach.name}"`, "Content-Transfer-Encoding: base64", `Content-Disposition: attachment; filename="${o.attach.name}"`, "",
    o.attach.data.toString("base64"), "--b--", ""] : ["Content-Type: text/plain", "", `Body of ${o.subject}`, ""]),
].join("\r\n");

test("set up: organisation, verified domain, mailboxes, an MFA owner and a developer", async () => {
  S.owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  S.org = (await call("POST", "/orgs", { token: S.owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, { token: S.owner, body: { name: DOMAIN } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, { token: S.owner });
  for (const [l, name] of [["anita", "Anita Desai"], ["kunal", "Kunal Sharma"]]) {
    const r = await call("POST", `/orgs/${S.org}/mailboxes`, { token: S.owner, body: { domainId: d.id, localPart: l, name, password: PASS } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'owner@fr.example'");
  S.dev = (await call("POST", "/auth/register", { body: { email: "dev@fr.example", name: "Dev", password: "a long enough passphrase" } })).body.token;
  assert.equal((await call("POST", `/orgs/${S.org}/members`, { token: S.owner, body: { email: "dev@fr.example", role: "developer" } })).status, 201);
});

test("settings: defaults, saving VIPs and partner domains, and who may change them", async () => {
  const s = await call("GET", `/orgs/${S.org}/security/threats/settings`, { token: S.owner });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.lookalikeAction, "quarantine"); assert.deepEqual(s.body.ownDomains, [DOMAIN]);
  assert.equal((await call("GET", `/orgs/${S.org}/security/threats/settings`, { token: S.dev })).status, 403);
  const bad = await call("PUT", `/orgs/${S.org}/security/threats/settings`, { token: S.owner, body: { ...s.body, vips: [{ name: "Madonna", addresses: [] }] } });
  assert.equal(bad.status, 400);
  const ok = await call("PUT", `/orgs/${S.org}/security/threats/settings`, { token: S.owner, body: {
    lookalikeAction: "quarantine", impersonationAction: "warn", attachmentAction: "quarantine", quarantineDays: 30,
    vips: [{ name: "Meera Iyer", addresses: ["meera.iyer@board.example"] }], protectedDomains: ["hdfcbank.example"], trustedSenders: ["partner.example"] } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const c = (await call("POST", `/orgs/${S.org}/security/threats/check`, { token: S.owner, body: { fromName: "Meera Iyer", fromAddress: "meera.iyer.board@gmail.example" } })).body;
  assert.equal(c.action, "warn"); assert.deepEqual(c.kinds, ["impersonation"]);
  assert.equal((await call("POST", `/orgs/${S.org}/security/threats/check`, { token: S.owner, body: { fromName: "Payments", fromAddress: "alerts@hdfcbenk.example" } })).body.action, "quarantine");
  assert.equal((await call("POST", `/orgs/${S.org}/security/threats/check`, { token: S.owner, body: { fromName: "Meera Iyer", fromAddress: "meera.iyer@board.example" } })).body.action, "deliver");
});

test("scanner: quarantines a lookalike, warns on impersonation, strips forged stamps, passes clean mail", async () => {
  assert.equal((await scan(ANITA, "x", "wrong-token")).status, 401);
  const held = await scan(ANITA, msg({ from: '"Accounts" <billing@frequentreserch.example>', subject: "Updated bank details" }));
  assert.equal(held.status, 200); assert.equal(held.action, "quarantine");
  const notice = await simpleParser(held.raw);
  assert.match(notice.subject!, /^Held for your safety: Updated bank details/);
  assert.match(notice.text!, /one or two letters away from frequentresearch\.example/);
  const q = (await call("GET", `/orgs/${S.org}/security/quarantine`, { token: S.owner })).body;
  assert.equal(q.length, 1); assert.equal(q[0].fromAddress, "billing@frequentreserch.example");
  S.q1 = q[0].id;
  const stored = (await db.query("SELECT content FROM quarantine WHERE id = $1", [S.q1])).rows[0].content as Buffer;
  assert.ok(!stored.includes("Updated bank details"), "held mail is encrypted at rest");
  const p = (await call("GET", `/orgs/${S.org}/security/quarantine/${S.q1}`, { token: S.owner })).body;
  assert.match(p.text, /Body of Updated bank details/);

  const warned = await scan(`anita+news@${DOMAIN}`, msg({ from: '"Kunal Sharma" <kunal.sharma.ceo@gmail.example>', subject: "Quick favour", extra: "X-SampMail-Threat: v=1; action=released; id=00000000-0000-0000-0000-000000000000; sig=00000000000000000000000000000000" }));
  assert.equal(warned.action, "warn");
  const w = warned.raw.toString();
  assert.match(w, /^X-SampMail-Threat: v=1; action=warn; id=[0-9a-f-]{36}; sig=/);
  assert.equal(w.match(/X-SampMail-Threat:/g)!.length, 1, "the sender's forged stamp is gone");
  assert.match(w, /Subject: \[Caution: outside sender\] Quick favour/);

  const clean = msg({ from: "friend@partner.example", subject: "Lunch?" });
  const ok = await scan(ANITA, clean);
  assert.equal(ok.action, "deliver"); assert.equal(ok.raw.toString(), clean);

  const ex = await scan(ANITA, msg({ from: "hr@partner.example", subject: "Payslip", attach: { name: "Payslip.zip", data: makeZip([{ name: "Payslip.pdf.exe", data: "MZ\x90" }]) } }));
  assert.equal(ex.action, "quarantine", "trusted senders' attachments are still checked");
  const ev = (await call("GET", `/orgs/${S.org}/security/threats/events?kind=attachment`, { token: S.owner })).body;
  assert.equal(ev.length, 1); assert.equal(ev[0].reasons[0].file, "Payslip.zip → Payslip.pdf.exe");
  const sum = (await call("GET", `/orgs/${S.org}/security/threats/summary`, { token: S.owner })).body;
  assert.equal(sum.quarantineHeld, 2); assert.equal(sum.last30Days.impersonation.total, 1);
  // Unknown recipients pass through untouched.
  assert.equal((await scan("nobody@else.example", clean)).action, "deliver");
});

test("customer-held keys: move to Vault, rotate, lose access when the customer revokes, recover with a new token", async () => {
  const st = (await call("GET", `/orgs/${S.org}/security/keys`, { token: S.owner })).body;
  assert.equal(st.provider, "sampmail"); assert.equal(st.versions.length, 1); assert.equal(st.protects.quarantinedMessages, 2);
  await db.query("UPDATE users SET totp_enabled = false WHERE email = 'owner@fr.example'");
  assert.equal((await call("GET", `/orgs/${S.org}/security/keys`, { token: S.owner })).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'owner@fr.example'");

  const vaultIn = { vaultUrl: vault.url, keyName: "sampmail-fr", token: "hvs.sampmail-test-token" };
  const bad = await call("POST", `/orgs/${S.org}/security/keys/test`, { token: S.owner, body: { ...vaultIn, token: "hvs.wrong-token-xx" } });
  assert.equal(bad.body.ok, false); assert.match(bad.body.steps.at(-1).detail, /permission denied/);
  assert.equal((await call("POST", `/orgs/${S.org}/security/keys/test`, { token: S.owner, body: vaultIn })).body.ok, true);
  const moved = await call("PUT", `/orgs/${S.org}/security/keys`, { token: S.owner, body: { provider: "vault", vault: vaultIn } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.provider, "vault"); assert.equal(moved.body.versions[0].provider, "vault");
  const wrapped = (await db.query("SELECT wrapped FROM org_data_keys WHERE org_id = $1", [S.org])).rows[0].wrapped;
  assert.match(wrapped, /^vault:v1:/);
  // Data from before the move still opens (same data key, now wrapped by the customer's key).
  assert.equal((await call("GET", `/orgs/${S.org}/security/quarantine/${S.q1}`, { token: S.owner })).status, 200);

  vault.rotateKey();
  const rot = (await call("POST", `/orgs/${S.org}/security/keys/rotate`, { token: S.owner })).body;
  assert.equal(rot.rotatedTo, 2);
  assert.deepEqual((await db.query("SELECT version, substr(wrapped, 1, 9) AS w FROM org_data_keys WHERE org_id = $1 ORDER BY version", [S.org])).rows, [{ version: 1, w: "vault:v2:" }, { version: 2, w: "vault:v2:" }]);
  await scan(ANITA, msg({ from: '"IT" <it@frequentresearch-support.example>', subject: "Password expiry" }));
  const v2 = (await db.query("SELECT content FROM quarantine WHERE subject = 'Password expiry'")).rows[0].content as Buffer;
  assert.equal(v2.readUInt32BE(4), 2, "new data uses the new key version");

  // The customer revokes SampMail's token: held mail can't be opened, and new risky mail is delivered with a warning instead of held.
  vault.revoke("hvs.sampmail-test-token"); keys.forget(S.org);
  const locked = await call("GET", `/orgs/${S.org}/security/quarantine/${S.q1}`, { token: S.owner });
  assert.equal(locked.status, 503); assert.equal(locked.body.error, "key_unavailable");
  const fallback = await scan(ANITA, msg({ from: '"Accounts" <billing@frequentreserch.example>', subject: "Second try" }));
  assert.equal(fallback.action, "warn"); assert.match(fallback.raw.toString(), /\[Caution: lookalike sender\] Second try/);
  assert.match((await call("GET", `/orgs/${S.org}/security/keys`, { token: S.owner })).body.lastError, /permission denied/);

  vault.addToken("hvs.new-token-123456");
  assert.equal((await call("PUT", `/orgs/${S.org}/security/keys/token`, { token: S.owner, body: { token: "hvs.still-wrong-1" } })).status, 400);
  assert.equal((await call("PUT", `/orgs/${S.org}/security/keys/token`, { token: S.owner, body: { token: "hvs.new-token-123456" } })).status, 200);
  assert.equal((await call("GET", `/orgs/${S.org}/security/quarantine/${S.q1}`, { token: S.owner })).status, 200);
  // And back to SampMail-held keys.
  assert.equal((await call("PUT", `/orgs/${S.org}/security/keys`, { token: S.owner, body: { provider: "sampmail" } })).body.provider, "sampmail");
  assert.equal((await call("GET", `/orgs/${S.org}/security/quarantine/${S.q1}`, { token: S.owner })).status, 200);
  const audit = (await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action LIKE 'keys.%' ORDER BY id", [S.org])).rows.map((r) => r.action);
  assert.deepEqual(audit, ["keys.provider_changed", "keys.rotated", "keys.token_replaced", "keys.provider_changed"]);
});

test("lookalike watch finds registered lookalikes in DNS", async () => {
  dns.mx.set("frequentreserch.example", [{ exchange: "mx.badguys.example", priority: 10 }]);
  dns.a.set("frequentresearch.co", ["203.0.113.9"]);
  const r = (await call("POST", `/orgs/${S.org}/security/lookalikes/run`, { token: S.owner })).body;
  assert.ok(r.checked > 100);
  const found = Object.fromEntries(r.domains.map((d: any) => [d.lookalike, d]));
  assert.equal(found["frequentreserch.example"].hasMx, true);
  assert.equal(found["frequentresearch.co"].technique, "different_ending");
  assert.equal((await call("POST", `/orgs/${S.org}/security/lookalikes/frequentresearch.co/dismiss`, { token: S.owner, body: {} })).status, 200);
  assert.equal((await call("GET", `/orgs/${S.org}/security/lookalikes`, { token: S.owner })).body.domains.find((d: any) => d.lookalike === "frequentresearch.co").dismissed, true);
});

const skip = !hasDovecot && "Dovecot not installed";
const deliver = (raw: string) => nodemailer.createTransport({ host: "127.0.0.1", port: dovecot!.lmtpPort, lmtp: true, secure: false, ignoreTLS: true } as any).sendMail({ envelope: { from: "sender@outside.example", to: [ANITA] }, raw });
const inbox = async () => {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect();
  try {
    const lock = await c.getMailboxLock("INBOX");
    try { const o: { uid: number; subject: string; source: string }[] = []; if ((c.mailbox as { exists: number }).exists) for await (const m of c.fetch("1:*", { uid: true, envelope: true, source: true })) o.push({ uid: m.uid, subject: m.envelope?.subject ?? "", source: m.source!.toString() }); return o; } finally { lock.release(); }
  } finally { await c.logout(); }
};

test("delivery through Dovecot's Sieve filter: held, warned and clean mail; the mailbox owner sees why", { skip }, async () => {
  await deliver(msg({ from: '"Accounts" <billing@frequentreserch.example>', subject: "Invoice 4471" }));
  await deliver(msg({ from: '"Kunal Sharma" <kunal.sharma.ceo@gmail.example>', subject: "Gift cards" }));
  await deliver(msg({ from: "friend@partner.example", subject: "Lunch on Friday" }));
  const got = await inbox();
  assert.deepEqual(got.map((m) => m.subject), ["Held for your safety: Invoice 4471", "[Caution: outside sender] Gift cards", "Lunch on Friday"]);
  assert.ok(!got[2].source.includes("X-SampMail-Threat"));

  const w = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
  const read = (await call("GET", `/webmail/messages/${got[1].uid}?folder=INBOX`, { webmail: w })).body;
  assert.equal(read.threat.action, "warn"); assert.match(read.threat.reasons[0].detail, /like Kunal Sharma in your organisation/);
  assert.equal((await call("GET", `/webmail/messages/${got[2].uid}?folder=INBOX`, { webmail: w })).body.threat, null);
  const mine = (await call("GET", "/webmail/quarantine", { webmail: w })).body;
  const held = mine.find((x: any) => x.subject === "Invoice 4471");
  assert.equal(held.status, "held");
  assert.equal((await call("POST", `/webmail/quarantine/${held.id}/request`, { webmail: w })).status, 200);
  const adminList = (await call("GET", `/orgs/${S.org}/security/quarantine`, { token: S.owner })).body;
  assert.ok(adminList[0].releaseRequestedAt, "release requests come first");

  // Released: the original goes into the inbox, stamped as released.
  const rel = await call("POST", `/orgs/${S.org}/security/quarantine/${held.id}/release`, { token: S.owner });
  assert.equal(rel.status, 200, JSON.stringify(rel.body));
  const after = await inbox();
  const back = after.find((m) => m.subject === "Invoice 4471")!;
  assert.ok(back);
  assert.equal((await call("GET", `/webmail/messages/${back.uid}?folder=INBOX`, { webmail: w })).body.threat.action, "released");
  assert.equal((await call("POST", `/orgs/${S.org}/security/quarantine/${held.id}/release`, { token: S.owner })).status, 404);
  assert.equal((await db.query("SELECT content IS NULL AS gone FROM quarantine WHERE id = $1", [held.id])).rows[0].gone, true);
});

test("if the API can't be reached, Dovecot delivers mail unchanged (never lost)", { skip }, async () => {
  writeFileSync(join(dovecot!.dir, "scan.env"), `SAMPMAIL_API_URL=${base.replace(/\/v1$/, "")}\nSAMPMAIL_RELAY_TOKEN=wrong\n`);
  await deliver(msg({ from: '"Accounts" <billing@frequentreserch.example>', subject: "While the API was away" }));
  writeFileSync(join(dovecot!.dir, "scan.env"), `SAMPMAIL_API_URL=${base.replace(/\/v1$/, "")}\nSAMPMAIL_RELAY_TOKEN=${TOKEN}\n`);
  const m = (await inbox()).find((x) => x.subject === "While the API was away");
  assert.ok(m, "delivered as it came");
});
