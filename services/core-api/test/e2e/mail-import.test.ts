/**
 * Importing mail from another IMAP server, end to end against a real Dovecot: a second mailbox on the same Dovecot
 * stands in for the old server, and the background worker copies into the new mailbox through the master user.
 * Skipped where Dovecot isn't installed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { ImapFlow } from "imapflow";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";
import { ImportWorker } from "../../src/webmail/import.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
let base = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null, worker: ImportWorker;
const closers: (() => Promise<void>)[] = [];
const MASTER = { user: "sampmail-bg", password: randomBytes(12).toString("hex") };

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  if (hasDovecot) dovecot = await startDovecot(url, { master: MASTER });
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"] },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: 1, tls: "none" }, rejectUnauthorized: true,
      master: { ...MASTER, separator: "*" }, importAllowPrivate: true },
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app.close());
  worker = app.get(ImportWorker);
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const ANITA = "anita@frequentresearch.example", OLD = "old@frequentresearch.example", PASS = "anita mailbox passphrase", OLDPASS = "old server passphrase";
const S: Record<string, any> = {};
const imap = async <T>(user: string, pass: string, fn: (c: ImapFlow) => Promise<T>) => {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user, pass }, logger: false });
  await c.connect(); try { return await fn(c); } finally { await c.logout(); }
};
const msg = (subject: string, id: string, date = "Tue, 04 Mar 2025 10:00:00 +0530") =>
  `From: Meena <meena@client.example>\r\nTo: ${OLD}\r\nSubject: ${subject}\r\nDate: ${date}\r\nMessage-ID: <${id}@client.example>\r\n\r\n${subject} body\r\n`;
const contents = (user: string, pass: string, folder: string) => imap(user, pass, async (c) => {
  if (!(await c.list()).some((f) => f.path === folder)) return [] as { subject: string; flags: string[]; date: string }[];
  const lock = await c.getMailboxLock(folder);
  try {
    const o: { subject: string; flags: string[]; date: string }[] = [];
    if ((c.mailbox as { exists: number }).exists) for await (const m of c.fetch("1:*", { envelope: true, flags: true, internalDate: true })) o.push({ subject: m.envelope?.subject ?? "", flags: [...(m.flags ?? [])].filter((f) => f !== "\\Recent").sort(), date: new Date(m.internalDate!).toISOString() });
    return o.sort((a, b) => a.subject.localeCompare(b.subject));
  } finally { lock.release(); }
});
const skip = !hasDovecot && "Dovecot not installed";

test("set up: two mailboxes, the old one with mail in several folders", { skip }, async () => {
  const owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  const org = (await call("POST", "/orgs", { token: owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${org}/domains`, { token: owner, body: { name: "frequentresearch.example" } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token: owner });
  for (const [l, n, p] of [["anita", "Anita Rao", PASS], ["old", "Old Server", OLDPASS]]) assert.equal((await call("POST", `/orgs/${org}/mailboxes`, { token: owner, body: { domainId: d.id, localPart: l, name: n, password: p } })).status, 201);
  S.W = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
  await imap(OLD, OLDPASS, async (c) => {
    await c.mailboxCreate(["Projects", "2025"]);
    await c.append("INBOX", msg("Quota for March", "a1"), ["\\Seen", "\\Flagged"], new Date("2025-03-04T04:30:00Z"));
    await c.append("INBOX", msg("Panel invoice", "a2"), []);
    await c.append("INBOX", msg("Already moved", "a3"), ["\\Seen"]);
    await c.append("Sent", msg("Re: Quota for March", "s1"), ["\\Seen"]);
    await c.append("Projects/2025", msg("Kickoff notes", "p1"), ["\\Seen", "$label1"]);
    await c.append("Projects/2025", msg("Budget", "p2"), []);
    await c.append("Trash", msg("Old spam", "t1"), []);
  });
  // One message was already copied over by hand: it isn't copied twice.
  await imap(ANITA, PASS, (c) => c.append("INBOX", msg("Already moved", "a3"), ["\\Seen"]));
});

test("start: checks the old server's password straight away and plans the folders", { skip }, async () => {
  assert.equal((await call("GET", "/webmail/imports", {})).status, 401);
  const wrong = await call("POST", "/webmail/imports", { webmail: S.W, body: { host: "127.0.0.1", port: dovecot!.port, tls: "none", username: OLD, password: "nope" } });
  assert.equal(wrong.status, 422); assert.equal(wrong.body.fields[0].field, "password");
  const bad = await call("POST", "/webmail/imports", { webmail: S.W, body: { host: "not a host", username: OLD, password: "x" } });
  assert.equal(bad.status, 400); assert.equal(bad.body.fields[0].field, "host");
  const r = await call("POST", "/webmail/imports", { webmail: S.W, body: { host: "127.0.0.1", port: dovecot!.port, tls: "none", username: OLD, password: OLDPASS } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.status, "queued"); assert.equal(r.body.total, 6);
  assert.deepEqual(r.body.leftOut, ["Trash"]);
  assert.deepEqual(r.body.folders.map((f: any) => [f.source, f.target, f.total]).sort(), [["Drafts", "Drafts", 0], ["INBOX", "INBOX", 3], ["Projects/2025", "Projects/2025", 2], ["Sent", "Sent", 1]]);
  assert.equal((await call("POST", "/webmail/imports", { webmail: S.W, body: { host: "127.0.0.1", port: dovecot!.port, tls: "none", username: OLD, password: OLDPASS } })).status, 409);
  S.id = r.body.id;
  const row = await db.query("SELECT password_enc FROM mail_imports WHERE id = $1", [S.id]);
  assert.ok(row.rows[0].password_enc && !row.rows[0].password_enc.includes(OLDPASS));
});

test("the worker copies every folder with flags and dates, skips what's already there, and forgets the password", { skip }, async () => {
  assert.equal(await worker.tick(), S.id);
  const r = (await call("GET", `/webmail/imports/${S.id}`, { webmail: S.W })).body;
  assert.equal(r.status, "done", JSON.stringify(r)); assert.equal(r.copied, 5); assert.equal(r.skipped, 1);
  const inbox = await contents(ANITA, PASS, "INBOX");
  assert.deepEqual(inbox.map((m) => [m.subject, m.flags]), [["Already moved", ["\\Seen"]], ["Panel invoice", []], ["Quota for March", ["\\Flagged", "\\Seen"]]]);
  assert.equal(inbox.find((m) => m.subject === "Quota for March")!.date, "2025-03-04T04:30:00.000Z");
  assert.deepEqual((await contents(ANITA, PASS, "Sent")).map((m) => m.subject), ["Re: Quota for March"]);
  assert.deepEqual((await contents(ANITA, PASS, "Projects/2025")).map((m) => [m.subject, m.flags]), [["Budget", []], ["Kickoff notes", ["$label1", "\\Seen"]]]);
  assert.deepEqual(await contents(ANITA, PASS, "Trash"), []);
  assert.equal((await db.query("SELECT password_enc FROM mail_imports WHERE id = $1", [S.id])).rows[0].password_enc, null);
  // The old mailbox is untouched.
  assert.equal((await contents(OLD, OLDPASS, "INBOX")).length, 3);
  assert.equal(await worker.tick(), null);
});

test("running it again only brings what's new; stopping an import stops it", { skip }, async () => {
  await imap(OLD, OLDPASS, async (c) => {
    await c.append("INBOX", msg("Arrived later", "a4"), []);
    await c.append("INBOX", msg("No Message-ID", "a5").replace(/Message-ID.*\r\n/, ""), [], new Date("2025-01-01T00:00:00Z"));
  });
  const again = (await call("POST", "/webmail/imports", { webmail: S.W, body: { host: "127.0.0.1", port: dovecot!.port, tls: "none", username: OLD, password: OLDPASS } })).body;
  assert.equal(await worker.tick(), again.id);
  const r = (await call("GET", `/webmail/imports/${again.id}`, { webmail: S.W })).body;
  assert.equal(r.status, "done"); assert.equal(r.copied, 2); assert.equal(r.skipped, 6);
  assert.equal((await contents(ANITA, PASS, "INBOX")).length, 5);
  const repeat = (await call("POST", "/webmail/imports", { webmail: S.W, body: { host: "127.0.0.1", port: dovecot!.port, tls: "none", username: OLD, password: OLDPASS } })).body;
  assert.equal(await worker.tick(), repeat.id);
  assert.equal((await call("GET", `/webmail/imports/${repeat.id}`, { webmail: S.W })).body.copied, 0);
  assert.equal((await contents(ANITA, PASS, "INBOX")).length, 5);

  const third = (await call("POST", "/webmail/imports", { webmail: S.W, body: { host: "127.0.0.1", port: dovecot!.port, tls: "none", username: OLD, password: OLDPASS } })).body;
  const c = await call("POST", `/webmail/imports/${third.id}/cancel`, { webmail: S.W });
  assert.equal(c.status, 200); assert.equal(c.body.status, "cancelled");
  assert.equal(await worker.tick(), null);
  const list = (await call("GET", "/webmail/imports", { webmail: S.W })).body;
  assert.equal(list.available, true); assert.deepEqual(list.items.map((i: any) => i.status), ["cancelled", "done", "done", "done"]);
  // Someone else's session can't see or stop it.
  assert.equal((await call("GET", `/webmail/imports/${third.id}`, { webmail: (await call("POST", "/webmail/login", { body: { address: OLD, password: OLDPASS } })).body.token })).status, 404);
});
