/**
 * Retention, legal hold and eDiscovery, end to end against a real Dovecot configured as the hosting guide says
 * (master user, lazy_expunge set per mailbox from mail_users, read-only "Legal Hold" by global ACL).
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
import { RetentionWorker } from "../../src/compliance/compliance.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
let base = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null, worker: RetentionWorker;
const closers: (() => Promise<void>)[] = [];
const MASTER = { user: "sampmail-bg", password: randomBytes(12).toString("hex") };

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  if (hasDovecot) dovecot = await startDovecot(url, { master: MASTER, holds: true });
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: 1, tls: "none" }, rejectUnauthorized: true,
      master: { ...MASTER, separator: "*" } },
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app.close());
  worker = app.get(RetentionWorker);
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown; raw?: boolean } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  if (opts.raw) return { status: res.status, body: await res.text() as any, headers: res.headers };
  return { status: res.status, body: await res.json().catch(() => null) as any, headers: res.headers };
}
const ANITA = "anita@frequentresearch.example", RAVI = "ravi@frequentresearch.example", PASS = "a mailbox passphrase";
const S: Record<string, any> = {};
const imap = async <T>(user: string, fn: (c: ImapFlow) => Promise<T>) => {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user, pass: PASS }, logger: false });
  await c.connect(); try { return await fn(c); } finally { await c.logout(); }
};
const msg = (subject: string, id: string, from = "meena@client.example") => `From: ${from}\r\nTo: ${ANITA}\r\nSubject: ${subject}\r\nMessage-ID: <${id}@x.example>\r\nDate: Mon, 03 Mar 2025 10:00:00 +0530\r\n\r\nFrom the start, ${subject} body about Project Falcon\r\n`;
const DAY = 86_400_000;
const subjects = (user: string, folder: string) => imap(user, async (c) => {
  if (!(await c.list()).some((f) => f.path === folder)) return [] as string[];
  const lock = await c.getMailboxLock(folder);
  try { const o: string[] = []; if ((c.mailbox as { exists: number }).exists) for await (const m of c.fetch("1:*", { envelope: true })) o.push(m.envelope?.subject ?? ""); return o.sort(); } finally { lock.release(); }
});
const skip = !hasDovecot && "Dovecot not installed";

test("set up: organisation, mailboxes with old and new mail, an officer with and without MFA", { skip }, async () => {
  S.owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  S.org = (await call("POST", "/orgs", { token: S.owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, { token: S.owner, body: { name: "frequentresearch.example" } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, { token: S.owner });
  for (const l of ["anita", "ravi"]) S[l] = (await call("POST", `/orgs/${S.org}/mailboxes`, { token: S.owner, body: { domainId: d.id, localPart: l, name: l, password: PASS } })).body.id;
  for (const who of [ANITA, RAVI]) await imap(who, async (c) => {
    await c.append("INBOX", msg(`Old inbox ${who}`, `oi-${who}`), ["\\Seen"], new Date(Date.now() - 400 * DAY));
    await c.append("INBOX", msg(`New inbox ${who}`, `ni-${who}`), [], new Date());
    await c.append("Trash", msg(`Old trash ${who}`, `ot-${who}`), [], new Date(Date.now() - 40 * DAY));
    await c.append("Trash", msg(`New trash ${who}`, `nt-${who}`), [], new Date(Date.now() - 2 * DAY));
  });
  await imap(ANITA, (c) => c.append("INBOX", msg("Unrelated lunch plan", "lunch", "chef@canteen.example"), [], new Date()));
  // Compliance needs MFA.
  assert.equal((await call("GET", `/orgs/${S.org}/compliance/holds`, { token: S.owner })).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'owner@fr.example'");
  const inv = await call("POST", `/orgs/${S.org}/invitations`, { token: S.owner, body: { email: "dev@fr.example", role: "developer" } });
  assert.ok(inv.status < 300, JSON.stringify(inv.body));
});

test("legal hold: deleted mail is kept read-only, the mailbox can't be deleted, release works", { skip }, async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/compliance/holds`, { token: S.owner, body: { mailboxIds: [S.anita], reason: "" } })).status, 400);
  const h = await call("POST", `/orgs/${S.org}/compliance/holds`, { token: S.owner, body: { mailboxIds: [S.anita], reason: "Matter 2026-14: Falcon dispute" } });
  assert.equal(h.status, 201, JSON.stringify(h.body)); assert.deepEqual(h.body.placed, [ANITA]);
  assert.deepEqual((await call("POST", `/orgs/${S.org}/compliance/holds`, { token: S.owner, body: { mailboxIds: [S.anita], reason: "again" } })).body.alreadyHeld, [ANITA]);
  const del = await call("DELETE", `/orgs/${S.org}/mailboxes/${S.anita}`, { token: S.owner });
  assert.equal(del.status, 409); assert.equal(del.body.error, "on_hold");

  // Anita deletes mail in her mail app; with the hold, Dovecot keeps it.
  await imap(ANITA, async (c) => {
    const lock = await c.getMailboxLock("INBOX");
    try { const uids = await c.search({ subject: "Old inbox" }, { uid: true }); assert.equal((uids || []).length, 1); await c.messageDelete(uids as number[], { uid: true }); } finally { lock.release(); }
  });
  assert.deepEqual(await subjects(ANITA, "INBOX"), [`New inbox ${ANITA}`, "Unrelated lunch plan"]);
  assert.deepEqual(await subjects(ANITA, "Legal Hold"), [`Old inbox ${ANITA}`]);
  // ...and she can't remove the kept copy.
  await imap(ANITA, async (c) => {
    const lock = await c.getMailboxLock("Legal Hold");
    try { await c.messageDelete("1:*").catch(() => null); } finally { lock.release(); }
  });
  assert.deepEqual(await subjects(ANITA, "Legal Hold"), [`Old inbox ${ANITA}`]);
  // Webmail doesn't list it as one of her folders.
  const w = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
  assert.ok(!(await call("GET", "/webmail/folders", { webmail: w })).body.some((f: any) => f.path === "Legal Hold"));

  const list = (await call("GET", `/orgs/${S.org}/compliance/holds`, { token: S.owner })).body;
  assert.equal(list.length, 1); assert.equal(list[0].active, true); assert.equal(list[0].reason, "Matter 2026-14: Falcon dispute");
  S.hold = list[0].id;
});

test("retention deletes old mail by folder, skipping mailboxes on hold, and reports it", { skip }, async () => {
  const bad = await call("PUT", `/orgs/${S.org}/compliance/retention`, { token: S.owner, body: { rules: [{ folder: "all", days: 7 }] } });
  assert.equal(bad.status, 400); assert.equal(bad.body.fields[0].field, "rules.0.days");
  const ok = await call("PUT", `/orgs/${S.org}/compliance/retention`, { token: S.owner, body: { rules: [{ folder: "trash", days: 30 }, { folder: "all", days: 365 }] } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const r = await worker.tick(S.org);
  assert.deepEqual(r, { deleted: 2, mailboxes: 1, skippedOnHold: [ANITA], failed: [] });
  assert.deepEqual(await subjects(RAVI, "INBOX"), [`New inbox ${RAVI}`]);
  assert.deepEqual(await subjects(RAVI, "Trash"), [`New trash ${RAVI}`]);
  assert.equal((await subjects(ANITA, "Trash")).length, 2, "held mailbox untouched");
  assert.equal(await worker.tick(), null, "not due again for a day");
  const st = (await call("GET", `/orgs/${S.org}/compliance/retention`, { token: S.owner })).body;
  assert.equal(st.lastResult.deleted, 2); assert.ok(st.lastRunAt);
});

test("eDiscovery: search across mailboxes including deleted mail, export as mbox, every step audited", { skip }, async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/compliance/search`, { token: S.owner, body: {} })).status, 400);
  const s = await call("POST", `/orgs/${S.org}/compliance/search`, { token: S.owner, body: { text: "Falcon", from: "meena@client.example" } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.searched, 2); assert.deepEqual(s.body.failed, []);
  const got = s.body.hits.map((h: any) => `${h.address} ${h.folder} ${h.subject}${h.deleted ? " (deleted)" : ""}`).sort();
  assert.deepEqual(got, [
    `${ANITA} Legal Hold Old inbox ${ANITA} (deleted)`, `${ANITA} INBOX New inbox ${ANITA}`, `${ANITA} Trash New trash ${ANITA}`, `${ANITA} Trash Old trash ${ANITA}`,
    `${RAVI} INBOX New inbox ${RAVI}`, `${RAVI} Trash New trash ${RAVI}`].sort());
  const only = (await call("POST", `/orgs/${S.org}/compliance/search`, { token: S.owner, body: { text: "Falcon", mailboxIds: [S.ravi], includeDeleted: false } })).body;
  assert.equal(only.searched, 1); assert.equal(only.hits.length, 2);

  const ex = await call("POST", `/orgs/${S.org}/compliance/export`, { token: S.owner, raw: true, body: { items: s.body.hits.map((h: any) => ({ mailboxId: h.mailboxId, folder: h.folder, uid: h.uid })) } });
  assert.equal(ex.status, 200); assert.equal(ex.headers.get("content-type"), "application/mbox"); assert.equal(ex.headers.get("x-message-count"), "6");
  const mbox = ex.body as string;
  assert.equal(mbox.match(/^From meena@client\.example /gm)!.length, 6);
  assert.match(mbox, /^>From the start/m, "From_ lines in bodies are quoted");
  assert.match(mbox, /X-SampMail-Folder: Legal Hold/);

  // Someone without the permission gets nothing.
  const dev = await call("POST", "/auth/register", { body: { email: "outsider@else.example", name: "Out", password: "a long enough passphrase" } });
  assert.equal((await call("POST", `/orgs/${S.org}/compliance/search`, { token: dev.body.token, body: { text: "Falcon" } })).status, 404);

  const audit = (await call("GET", `/orgs/${S.org}/audit`, { token: S.owner })).body;
  const actions = (audit.items ?? audit).map((a: any) => a.action);
  for (const a of ["hold.placed", "retention.updated", "retention.applied", "ediscovery.searched", "ediscovery.exported"]) assert.ok(actions.includes(a), a);
});

test("releasing the hold: new deletions are final again and retention resumes", { skip }, async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/compliance/holds/${S.hold}/release`, { token: S.owner })).status, 200);
  assert.equal((await call("POST", `/orgs/${S.org}/compliance/holds/${S.hold}/release`, { token: S.owner })).status, 404);
  await imap(ANITA, async (c) => {
    const lock = await c.getMailboxLock("INBOX");
    try { await c.messageDelete({ subject: "Unrelated" }); } finally { lock.release(); }
  });
  assert.deepEqual(await subjects(ANITA, "Legal Hold"), [`Old inbox ${ANITA}`]);
  await db.query("UPDATE retention_policies SET last_run_at = now() - interval '2 days'");
  const r = await worker.tick();
  assert.equal(r!.deleted, 1); assert.deepEqual(r!.skippedOnHold, []);
  assert.deepEqual(await subjects(ANITA, "Trash"), [`New trash ${ANITA}`]);
});
