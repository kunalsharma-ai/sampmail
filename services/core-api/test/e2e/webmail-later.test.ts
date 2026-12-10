/**
 * Scheduled sending and snooze, end to end against a real Dovecot (with a master user for background access) and an
 * SMTP relay. Skipped where Dovecot isn't installed; the "not set up" answers are tested everywhere.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { ImapFlow } from "imapflow";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";
import { LaterWorker, rewriteHeaders } from "../../src/webmail/later.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
const KEY = randomBytes(32);
let base = "", bare = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null, worker: LaterWorker;
const closers: (() => Promise<void>)[] = [];
const relayed: { from: string; to: string[]; raw: string }[] = [];
const relay = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS", "AUTH"], logger: false,
  onRcptTo(a, _s, cb) { return a.address.startsWith("reject@") ? cb(Object.assign(new Error("5.1.1 No such user"), { responseCode: 550 })) : cb(); },
  onData(stream, s, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { relayed.push({ from: (s.envelope.mailFrom as { address: string }).address, to: s.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(c).toString() }); cb(); }); },
});
const MASTER = { user: "sampmail-bg", password: randomBytes(12).toString("hex") };

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  if (hasDovecot) dovecot = await startDovecot(url, { master: MASTER });
  const cfg = (full: boolean): Config => ({
    databaseUrl: url, secretKey: KEY, port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: full ? { host: "127.0.0.1", port: (relay.server.address() as AddressInfo).port, tls: "none" } : null,
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: 1, tls: "none" }, rejectUnauthorized: true,
      master: full ? { ...MASTER, separator: "*" } : null },
  });
  const app = await createApp(cfg(true), dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app.close());
  worker = app.get(LaterWorker);
  const app2 = await createApp(cfg(false), dns);
  await app2.listen(0, "127.0.0.1"); bare = (await app2.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app2.close());
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); await new Promise<void>((r) => relay.close(() => r())); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown; at?: string } = {}) {
  const res = await fetch((opts.at ?? base) + path, {
    method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

test("rewriteHeaders drops folded headers and adds new ones", () => {
  const out = rewriteHeaders(Buffer.from("From: a@b\r\nBcc: x@y,\r\n z@w\r\nDate: old\r\nSubject: s\r\n\r\nBcc: body stays\r\n"), ["bcc", "date"], { Date: "new" }).toString();
  assert.equal(out, "Date: new\r\nFrom: a@b\r\nSubject: s\r\n\r\nBcc: body stays\r\n");
});

const ANITA = "anita@frequentresearch.example", PASS = "anita mailbox passphrase";
const S: Record<string, any> = {};
const imap = async <T>(fn: (c: ImapFlow) => Promise<T>) => {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect(); try { return await fn(c); } finally { await c.logout(); }
};
const subjects = (folder: string) => imap(async (c) => {
  if (!(await c.list()).some((f) => f.path === folder)) return [] as { subject: string; seen: boolean }[];
  const lock = await c.getMailboxLock(folder);
  try { const o: { subject: string; seen: boolean }[] = []; for await (const m of c.fetch("1:*", { envelope: true, flags: true })) o.push({ subject: m.envelope?.subject ?? "", seen: !!m.flags?.has("\\Seen") }); return o; }
  catch { return []; } finally { lock.release(); }
});
const soon = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

test("not set up: scheduling needs the relay, snoozing needs background access", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  const org = (await call("POST", "/orgs", { token: owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${org}/domains`, { token: owner, body: { name: "frequentresearch.example" } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token: owner });
  assert.equal((await call("POST", `/orgs/${org}/mailboxes`, { token: owner, body: { domainId: d.id, localPart: "anita", name: "Anita Rao", password: PASS } })).status, 201);
  S.W = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
  const W2 = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS }, at: bare })).body.token;
  assert.equal((await call("POST", "/webmail/schedule", { webmail: W2, at: bare, body: { to: ["x@y.example"], subject: "s", text: "t", sendAt: soon(10) } })).body.error, "schedule_unavailable");
  assert.equal((await call("POST", "/webmail/messages/1/snooze", { webmail: W2, at: bare, body: { until: soon(10) } })).body.error, "snooze_unavailable");
  assert.deepEqual((await call("GET", "/webmail/scheduled", { webmail: W2, at: bare })).body, { available: false, items: [] });
});

test("schedule: sent by the worker when due, DKIM-signed, Bcc hidden, copy in Sent, draft removed", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const bad = await call("POST", "/webmail/schedule", { webmail: S.W, body: { to: ["ravi@client.example"], subject: "s", text: "t", sendAt: new Date().toISOString() } });
  assert.equal(bad.status, 400); assert.equal(bad.body.fields[0].field, "sendAt");
  const draft = await call("POST", "/webmail/drafts", { webmail: S.W, body: { to: ["ravi@client.example"], subject: "Numbers for Monday", text: "draft" } });
  const s = await call("POST", "/webmail/schedule", { webmail: S.W, body: { to: ["ravi@client.example"], bcc: ["boss@frequentresearch.example"], subject: "Numbers for Monday", text: "Here are the numbers.",
    attachments: [{ filename: "n.csv", contentType: "text/csv", content: Buffer.from("a,b\n1,2").toString("base64") }], sendAt: soon(30), draftUid: draft.body.uid } });
  assert.equal(s.status, 200, JSON.stringify(s.body)); assert.equal(s.body.scheduled.status, "scheduled"); assert.equal(s.body.scheduled.to, "ravi@client.example");
  assert.deepEqual(await subjects("Drafts"), [], "the draft it came from is gone");
  const stored = (await db.query("SELECT raw_enc FROM webmail_scheduled")).rows[0].raw_enc;
  assert.ok(!stored.includes("numbers") && !Buffer.from(stored.split(".")[3] ?? "", "base64url").toString().includes("numbers"), "kept encrypted");

  assert.deepEqual((await worker.tick()).sent, 0, "not before its time");
  assert.equal(relayed.length, 0);
  await db.query("UPDATE webmail_scheduled SET send_at = now() - interval '1 second'");
  assert.equal((await worker.tick()).sent, 1);
  const m = relayed.at(-1)!;
  assert.equal(m.from, ANITA); assert.deepEqual(m.to.sort(), ["boss@frequentresearch.example", "ravi@client.example"]);
  assert.match(m.raw, /DKIM-Signature: .*d=frequentresearch\.example/s); assert.doesNotMatch(m.raw, /^Bcc:/mi); assert.match(m.raw, /n\.csv/);
  const list = (await call("GET", "/webmail/scheduled", { webmail: S.W })).body;
  assert.equal(list.items[0].status, "sent"); assert.equal(list.items[0].savedToSent, true);
  assert.deepEqual((await subjects("Sent")).map((x) => x.subject), ["Numbers for Monday"]);
  assert.equal((await db.query("SELECT raw_enc FROM webmail_scheduled")).rows[0].raw_enc, "", "content isn't kept after sending");
  assert.equal((await worker.tick()).sent, 0, "sent once");
});

test("schedule: cancel turns it back into a draft; a refused message shows why", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const s = await call("POST", "/webmail/schedule", { webmail: S.W, body: { to: ["meena@client.example"], cc: ["ops@client.example"], subject: "Reminder", text: "Don't forget", sendAt: soon(60) } });
  const c = await call("POST", `/webmail/scheduled/${s.body.scheduled.id}/cancel`, { webmail: S.W });
  assert.equal(c.status, 200); assert.ok(c.body.draftUid);
  assert.deepEqual((await subjects("Drafts")).map((x) => x.subject), ["Reminder"]);
  assert.equal((await call("POST", `/webmail/scheduled/${s.body.scheduled.id}/cancel`, { webmail: S.W })).status, 404);
  await db.query("UPDATE webmail_scheduled SET send_at = now() - interval '1 second' WHERE id = $1", [s.body.scheduled.id]);
  assert.equal((await worker.tick()).sent, 0, "cancelled messages never go");

  const r = await call("POST", "/webmail/schedule", { webmail: S.W, body: { to: ["reject@client.example"], subject: "Bounce", text: "x", sendAt: soon(5) } });
  await db.query("UPDATE webmail_scheduled SET send_at = now() WHERE id = $1", [r.body.scheduled.id]);
  await worker.tick();
  const it = (await call("GET", "/webmail/scheduled", { webmail: S.W })).body.items.find((x: any) => x.id === r.body.scheduled.id);
  assert.equal(it.status, "failed"); assert.match(it.error, /No such user/);

  // Someone else's session can't see or cancel it.
  assert.equal((await call("POST", `/webmail/scheduled/${r.body.scheduled.id}/cancel`, { webmail: "smw_nope" })).status, 401);
});

test("snooze: leaves the inbox now and comes back unread at the time; or earlier when asked", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  await imap(async (c) => {
    await c.append("INBOX", "From: Ravi <ravi@client.example>\r\nTo: anita@frequentresearch.example\r\nSubject: Quarterly survey\r\nMessage-ID: <q1@client.example>\r\n\r\nNumbers?\r\n", ["\\Seen"]);
    await c.append("INBOX", "From: Meena <meena@client.example>\r\nTo: anita@frequentresearch.example\r\nSubject: Panel call\r\nMessage-ID: <p1@client.example>\r\n\r\nCall?\r\n", ["\\Seen"]);
  });
  const list = (await call("GET", "/webmail/messages?folder=INBOX", { webmail: S.W })).body.messages;
  const q = list.find((m: any) => m.subject === "Quarterly survey"), p = list.find((m: any) => m.subject === "Panel call");
  assert.equal((await call("POST", `/webmail/messages/${q.uid}/snooze`, { webmail: S.W, body: { folder: "INBOX", until: soon(0) } })).status, 400);
  const z = await call("POST", `/webmail/messages/${q.uid}/snooze`, { webmail: S.W, body: { folder: "INBOX", until: soon(120) } });
  assert.equal(z.status, 200, JSON.stringify(z.body)); assert.equal(z.body.snoozed.from, "Ravi");
  await call("POST", `/webmail/messages/${p.uid}/snooze`, { webmail: S.W, body: { folder: "INBOX", until: soon(600) } });
  assert.deepEqual((await subjects("INBOX")).map((x) => x.subject), []);
  assert.deepEqual((await subjects("Snoozed")).map((x) => x.subject).sort(), ["Panel call", "Quarterly survey"]);
  assert.deepEqual((await call("GET", "/webmail/snoozed", { webmail: S.W })).body.items.map((x: any) => x.subject), ["Quarterly survey", "Panel call"]);

  assert.equal((await worker.tick()).returned, 0);
  await db.query("UPDATE webmail_snoozed SET until = now() - interval '1 second' WHERE subject = 'Quarterly survey'");
  assert.equal((await worker.tick()).returned, 1);
  assert.deepEqual(await subjects("INBOX"), [{ subject: "Quarterly survey", seen: false }], "back, unread, through the master user");

  const pid = (await call("GET", "/webmail/snoozed", { webmail: S.W })).body.items[0].id;
  const back = await call("POST", `/webmail/snoozed/${pid}/return`, { webmail: S.W });
  assert.deepEqual(back.body, { ok: true, found: true });
  assert.deepEqual((await subjects("INBOX")).map((x) => x.subject).sort(), ["Panel call", "Quarterly survey"]);
  assert.deepEqual((await call("GET", "/webmail/snoozed", { webmail: S.W })).body.items, []);
});

test("meta tells the web app that send later, snooze and import are on", async () => {
  const m = (await call("GET", "/meta")).body;
  assert.equal(m.webmailSchedule, true); assert.equal(m.webmailSnooze, true); assert.equal(m.webmailImport, true);
  const bareMeta = (await call("GET", "/meta", { at: bare })).body;
  assert.equal(bareMeta.webmailSchedule, false); assert.equal(bareMeta.webmailSnooze, false);
});
