/**
 * Signature, mail rules and automatic replies, end to end: the API writes a Sieve script to a real Dovecot over
 * ManageSieve, then mail delivered over LMTP is filed, flagged, forwarded and answered by Dovecot itself.
 * Skipped where Dovecot (with Pigeonhole) isn't installed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";
import { buildScript } from "../../src/webmail/sieve.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
const KEY = randomBytes(32);
let base = "", noRules = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null;
const closers: (() => Promise<void>)[] = [];
const outbound: { from: string; to: string[]; raw: string }[] = [];
// Where Dovecot sends automatic replies and forwarded mail (submission_host).
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS", "AUTH"], logger: false,
  onData(stream, s, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { outbound.push({ from: (s.envelope.mailFrom as { address: string }).address, to: s.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(c).toString() }); cb(); }); },
});

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  if (hasDovecot) dovecot = await startDovecot(url, { submissionPort: (smtp.server.address() as AddressInfo).port });
  const cfg = (sieve: boolean): Config => ({
    databaseUrl: url, secretKey: KEY, port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: 1, tls: "none" }, rejectUnauthorized: true,
      sieve: sieve ? { host: "127.0.0.1", port: dovecot?.sievePort ?? 1, tls: "none" } : null },
  });
  for (const [s, set] of [[true, (u: string) => { base = u; }], [false, (u: string) => { noRules = u; }]] as const) {
    const app = await createApp(cfg(s), dns);
    await app.listen(0, "127.0.0.1"); set((await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"); closers.push(() => app.close());
  }
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown; at?: string } = {}) {
  const res = await fetch((opts.at ?? base) + path, {
    method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

test("the script escapes whatever people type", () => {
  const s = buildScript([{ id: "1", name: "x\nrequire", enabled: true, match: "all", conditions: [{ field: "subject", op: "starts", value: 'a"; discard; "*?\\' }], actions: [{ type: "move", folder: 'F"x' }] }], null, ["a@b.example"]);
  assert.match(s, /header :matches \["subject"\] "a\\"; discard; \\"\\\\\*\\\\\?\\\\\\\\\*"/);
  assert.match(s, /fileinto :create "F\\"x";/);
  assert.match(s, /# x require\n/);
  assert.doesNotMatch(s, /^discard;/m);
});

const ANITA = "anita@frequentresearch.example", PASS = "anita mailbox passphrase";
const S: Record<string, any> = {};

async function deliver(raw: string, from: string, to = ANITA) {
  const t = nodemailer.createTransport({ host: "127.0.0.1", port: dovecot!.lmtpPort, lmtp: true, secure: false, ignoreTLS: true });
  try { await t.sendMail({ envelope: { from, to: [to] }, raw }); } finally { t.close(); }
}
const msg = (h: Record<string, string>, body = "Hello") => Object.entries({ Date: new Date().toUTCString(), "Message-ID": `<${randomBytes(6).toString("hex")}@client.example>`, ...h }).map(([k, v]) => `${k}: ${v}`).join("\r\n") + `\r\n\r\n${body}\r\n`;
async function inFolder(path: string) {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect();
  try {
    if (!(await c.list()).some((f) => f.path === path)) return [];
    const lock = await c.getMailboxLock(path);
    try { const out: { subject: string; seen: boolean; flagged: boolean }[] = []; for await (const m of c.fetch("1:*", { envelope: true, flags: true })) out.push({ subject: m.envelope?.subject ?? "", seen: !!m.flags?.has("\\Seen"), flagged: !!m.flags?.has("\\Flagged") }); return out; }
    catch { return []; } finally { lock.release(); }
  } finally { await c.logout(); }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("set up a mailbox and open it", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  const org = (await call("POST", "/orgs", { token: owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${org}/domains`, { token: owner, body: { name: "frequentresearch.example" } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token: owner });
  assert.equal((await call("POST", `/orgs/${org}/mailboxes`, { token: owner, body: { domainId: d.id, localPart: "anita", name: "Anita Rao", password: PASS } })).status, 201);
  assert.equal((await call("POST", `/orgs/${org}/aliases`, { token: owner, body: { domainId: d.id, localPart: "sales", destinations: [ANITA] } })).status, 201);
  const login = await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  S.W = login.body.token;
  S.W2 = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS }, at: noRules })).body.token;
});

test("signature: saved per mailbox", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const g = (await call("GET", "/webmail/settings", { webmail: S.W })).body;
  assert.deepEqual(g.signature, { text: "", html: null, onNew: true, onReplies: true });
  assert.equal(g.rulesAvailable, true); assert.deepEqual(g.rules, []); assert.equal(g.vacation.enabled, false);
  assert.deepEqual(g.addresses, [ANITA, "sales@frequentresearch.example"]);
  const p = await call("PUT", "/webmail/settings/signature", { webmail: S.W, body: { text: "Anita Rao\nFrequent Research", onNew: true, onReplies: false } });
  assert.equal(p.status, 200);
  assert.deepEqual((await call("GET", "/webmail/settings", { webmail: S.W })).body.signature, { text: "Anita Rao\nFrequent Research", html: null, onNew: true, onReplies: false });
  // An HTML signature: cleaned, and given a text copy for plain-text mail.
  const h = await call("PUT", "/webmail/settings/signature", { webmail: S.W, body: { html: `<b>Anita Rao</b><div onclick="x()">Frequent <span style="color:#315cf5">Research</span></div><script>alert(1)</script>`, onNew: true, onReplies: true } });
  assert.equal(h.status, 200, JSON.stringify(h.body));
  assert.equal(h.body.html, `<b>Anita Rao</b><div>Frequent <span style="color:#315cf5">Research</span></div>`);
  assert.match(h.body.text, /ANITA RAO|Anita Rao/); assert.match(h.body.text, /Frequent Research/);
  assert.equal((await call("GET", "/webmail/settings", { webmail: S.W })).body.signature.html, h.body.html);
  assert.equal((await call("PUT", "/webmail/settings/signature", { body: { text: "x" } })).status, 401, "needs the mailbox session");
});

test("rules: checked, written to the mail server, and run on delivery", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const bad = await call("PUT", "/webmail/settings/rules", { webmail: S.W, body: { rules: [{ name: "x", conditions: [{ field: "header", header: "X Bad: y", op: "contains", value: "1" }], actions: [] }] } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.fields.map((f: any) => f.field).sort(), ["rules.0.actions", "rules.0.conditions.0.header"]);
  assert.equal((await call("PUT", "/webmail/settings/rules", { webmail: S.W2, at: noRules, body: { rules: [] } })).body.error, "rules_unavailable");

  const rules = [
    { name: "Client reports", match: "all", conditions: [{ field: "from", op: "ends", value: "@client.example" }, { field: "subject", op: "contains", value: "report" }], actions: [{ type: "move", folder: "Clients/Reports" }, { type: "markRead" }] },
    { name: "Invoices to accounts", conditions: [{ field: "subject", op: "starts", value: "Invoice" }], actions: [{ type: "forward", to: "Accounts@Other.example", keepCopy: true }, { type: "flag" }] },
    { name: "Newsletters", conditions: [{ field: "header", header: "List-Id", op: "contains", value: "news.vendor" }], actions: [{ type: "delete" }] },
    { name: "Off", enabled: false, conditions: [], actions: [{ type: "delete" }] },
  ];
  const r = await call("PUT", "/webmail/settings/rules", { webmail: S.W, body: { rules } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.rules.length, 4); assert.ok(r.body.rules.every((x: any) => x.id)); assert.ok(r.body.savedToServerAt);
  assert.equal(r.body.rules[1].actions[0].to, "accounts@other.example");

  await deliver(msg({ From: "Meena <meena@client.example>", To: ANITA, Subject: "Weekly report" }), "meena@client.example");
  await deliver(msg({ From: "Billing <billing@vendor.example>", To: ANITA, Subject: "Invoice 42" }), "billing@vendor.example");
  await deliver(msg({ From: "News <news@vendor.example>", To: ANITA, Subject: "This week", "List-Id": "<news.vendor.example>" }), "news@vendor.example");
  await deliver(msg({ From: "Ravi <ravi@other.example>", To: ANITA, Subject: "Lunch?" }), "ravi@other.example");
  await wait(500);

  assert.deepEqual(await inFolder("Clients/Reports"), [{ subject: "Weekly report", seen: true, flagged: false }]);
  const inbox = await inFolder("INBOX");
  assert.deepEqual(inbox.map((m) => [m.subject, m.flagged]).sort(), [["Invoice 42", true], ["Lunch?", false]], "the newsletter was deleted and the disabled rule did nothing");
  const fwd = outbound.find((o) => o.to.includes("accounts@other.example"));
  assert.ok(fwd, "the invoice was forwarded"); assert.match(fwd!.raw, /Subject: Invoice 42/);
});

test("automatic reply: answers people once, within the dates, never lists", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const today = new Date().toISOString().slice(0, 10), later = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
  const bad = await call("PUT", "/webmail/settings/vacation", { webmail: S.W, body: { enabled: true, subject: "Away", text: "", start: later, end: today } });
  assert.equal(bad.status, 400); assert.equal(bad.body.fields[0].field, "text");
  const order = await call("PUT", "/webmail/settings/vacation", { webmail: S.W, body: { enabled: true, subject: "Away", text: "Back soon", start: later, end: today } });
  assert.equal(order.status, 400); assert.equal(order.body.fields[0].field, "end");

  // Starts in the future: no reply yet.
  assert.equal((await call("PUT", "/webmail/settings/vacation", { webmail: S.W, body: { enabled: true, subject: "Away\r\nBcc: x@evil.example", text: "Back on Monday.", start: later, end: null, days: 1 } })).status, 200);
  const before = outbound.length;
  await deliver(msg({ From: "Ravi <ravi@other.example>", To: ANITA, Subject: "Are you there?" }), "ravi@other.example");
  await wait(500);
  assert.equal(outbound.length, before, "no reply before the first day");

  const v = await call("PUT", "/webmail/settings/vacation", { webmail: S.W, body: { enabled: true, subject: "Away this week", text: "Back on Monday.", start: today, end: later, days: 1 } });
  assert.equal(v.status, 200); assert.equal(v.body.vacation.subject, "Away this week");
  assert.equal(v.body.rules.length, 4, "saving the reply keeps the rules");
  await deliver(msg({ From: "Ravi <ravi@other.example>", To: "sales@frequentresearch.example", Subject: "Quote please" }), "ravi@other.example");
  await deliver(msg({ From: "Ravi <ravi@other.example>", To: ANITA, Subject: "And another" }), "ravi@other.example");
  await deliver(msg({ From: "List <list@lists.example>", To: ANITA, Subject: "Digest", "List-Id": "<digest.lists.example>" }), "list@lists.example");
  await deliver(msg({ From: "Shop <shop@shop.example>", To: ANITA, Subject: "Sale", Precedence: "bulk" }), "shop@shop.example");
  await wait(800);
  const replies = outbound.slice(before);
  assert.equal(replies.length, 1, `one reply only: ${JSON.stringify(replies.map((r) => r.to))}`);
  assert.deepEqual(replies[0].to, ["ravi@other.example"]);
  assert.match(replies[0].raw, /Subject: Away this week/); assert.match(replies[0].raw, /Auto-Submitted: auto-replied/i); assert.match(replies[0].raw, /Back on Monday\./);

  // The rules still run while the reply is on.
  await deliver(msg({ From: "Meena <meena@client.example>", To: ANITA, Subject: "Monthly report" }), "meena@client.example");
  await wait(400);
  assert.equal((await inFolder("Clients/Reports")).length, 2);

  const off = await call("PUT", "/webmail/settings/vacation", { webmail: S.W, body: { enabled: false, subject: "Away this week", text: "Back on Monday.", start: today, end: later } });
  assert.equal(off.status, 200); assert.equal(off.body.vacation.enabled, false);
  const n = outbound.length;
  await deliver(msg({ From: "Zoya <zoya@other.example>", To: ANITA, Subject: "Hi" }), "zoya@other.example");
  await wait(500);
  assert.equal(outbound.length, n, "switched off: no reply");
});

test("a changed mailbox password ends the session instead of saving", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  await db.query("UPDATE mailboxes SET password_hash = '{SHA512-CRYPT}$6$rounds=5000$xx$invalid'");
  const r = await call("PUT", "/webmail/settings/rules", { webmail: S.W, body: { rules: [] } });
  assert.equal(r.status, 401); assert.equal(r.body.error, "mailbox_signed_out");
  assert.equal((await call("GET", "/webmail/settings", { webmail: S.W })).status, 401);
  assert.equal((await db.query("SELECT jsonb_array_length(rules) AS n FROM mailbox_settings")).rows[0].n, 4, "nothing was saved");
});
