/**
 * Mailbox backups, restore and ransomware recovery against a real Dovecot (master user), with a simulated attack:
 * most of a mailbox deleted or replaced with scrambled copies. Skipped where Dovecot isn't installed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { ImapFlow } from "imapflow";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";
import { BackupService } from "../../src/security/backups.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
const MASTER = { user: "sampmail-bg", password: randomBytes(12).toString("hex") };
const DIR = mkdtempSync(join(tmpdir(), "sm-backups-"));
let base = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null, svc: BackupService;
const closers: (() => Promise<void>)[] = [];
const skip = !hasDovecot && "Dovecot not installed";

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  if (hasDovecot) dovecot = await startDovecot(url, { master: MASTER });
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, backup: { dir: DIR },
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: 1, tls: "none" }, rejectUnauthorized: true, master: { ...MASTER, separator: "*" } },
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app.close());
  svc = app.get(BackupService);
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown; raw?: boolean } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  if (opts.raw) return { status: res.status, body: await res.text() as any };
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const DOMAIN = "frequentresearch.example", ANITA = `anita@${DOMAIN}`, PASS = "a mailbox passphrase";
const S: Record<string, any> = {};
const msg = (i: number, body = `Quarterly figures, part ${i}.`) => `From: meena@client.example\r\nTo: ${ANITA}\r\nSubject: Report ${i}\r\nMessage-ID: <report-${i}@client.example>\r\nDate: Mon, 03 Mar 2025 10:00:00 +0530\r\n\r\n${body}\r\n`;
const imap = async <T>(fn: (c: ImapFlow) => Promise<T>) => {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect(); try { return await fn(c); } finally { await c.logout(); }
};
const subjects = (folder: string) => imap(async (c) => {
  const lock = await c.getMailboxLock(folder);
  try { const o: string[] = []; if ((c.mailbox as { exists: number }).exists) for await (const m of c.fetch("1:*", { envelope: true })) o.push(m.envelope?.subject ?? ""); return o; } finally { lock.release(); }
});
const waitSnap = async (id: string) => {
  for (let i = 0; i < 100; i++) {
    const s = (await call("GET", `/orgs/${S.org}/backups/mailboxes/${S.anita}`, { token: S.owner })).body.find((x: any) => x.id === id);
    if (s && s.status !== "running") return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("snapshot didn't finish");
};
const files = () => readdirSync(join(DIR, S.org), { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name));

test("set up: organisation, mailbox with 30 messages in the inbox and 5 sent", { skip }, async () => {
  S.owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  S.org = (await call("POST", "/orgs", { token: S.owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, { token: S.owner, body: { name: DOMAIN } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, { token: S.owner });
  S.anita = (await call("POST", `/orgs/${S.org}/mailboxes`, { token: S.owner, body: { domainId: d.id, localPart: "anita", name: "Anita Rao", password: PASS } })).body.id;
  await imap(async (c) => {
    for (let i = 1; i <= 30; i++) await c.append("INBOX", msg(i), i % 2 ? ["\\Seen"] : ["\\Flagged"], new Date(Date.UTC(2025, 2, i % 28 + 1)));
    for (let i = 1; i <= 5; i++) await c.append("Sent", msg(100 + i), ["\\Seen"]);
  });
});

test("backups are incremental, encrypted, and locked against deletion", { skip }, async () => {
  const o = (await call("GET", `/orgs/${S.org}/backups`, { token: S.owner })).body;
  assert.equal(o.available, true); assert.equal(o.policy.immutableDays, 7);
  const first = await waitSnap((await call("POST", `/orgs/${S.org}/backups/mailboxes/${S.anita}/run`, { token: S.owner })).body.id);
  assert.equal(first.status, "done", first.error); assert.equal(first.messages, 35); assert.equal(first.newMessages, 35);
  assert.equal((await call("POST", `/orgs/${S.org}/backups/mailboxes/${S.anita}/run`, { token: S.owner })).status, 202);
  const second = (await call("GET", `/orgs/${S.org}/backups/mailboxes/${S.anita}`, { token: S.owner })).body[0];
  const s2 = await waitSnap(second.id);
  assert.equal(s2.messages, 35); assert.equal(s2.newMessages, 0, "nothing downloaded twice");
  assert.deepEqual(s2.changes, { previous: 35, current: 35, added: 0, deleted: 0, rewritten: 0 });
  S.first = first.id;
  const all = files();
  assert.equal(all.length, 37, "35 messages, stored once, and 2 manifests");
  for (const f of all) assert.ok(!readFileSync(f).includes("Quarterly figures"), "stored encrypted");
  // Nobody can delete a locked backup, owners included (MFA on).
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'owner@fr.example'");
  const del = await call("DELETE", `/orgs/${S.org}/backups/snapshots/${S.first}`, { token: S.owner });
  assert.equal(del.status, 403); assert.equal(del.body.error, "backup_locked");
  const fol = (await call("GET", `/orgs/${S.org}/backups/snapshots/${S.first}/folders`, { token: S.owner })).body;
  assert.deepEqual(fol.filter((f: any) => f.messages).map((f: any) => [f.path, f.messages]).sort(), [["INBOX", 30], ["Sent", 5]]);
});

test("ransomware: mass rewrite is detected, alerted, and the good backup is kept", { skip }, async () => {
  S.goodAt = new Date().toISOString();
  await new Promise((r) => setTimeout(r, 1100));
  // The attacker replaces 12 messages with scrambled copies and deletes 8 more.
  await imap(async (c) => {
    const lock = await c.getMailboxLock("INBOX");
    try {
      for (let i = 1; i <= 12; i++) { await c.append("INBOX", msg(i, randomBytes(200).toString("base64")), ["\\Seen"]); }
      const victims = [] as number[];
      for await (const m of c.fetch("1:20", { uid: true })) victims.push(m.uid);
      await c.messageDelete(victims, { uid: true });
    } finally { lock.release(); }
  });
  assert.equal((await subjects("INBOX")).length, 22);
  const s = await waitSnap((await call("POST", `/orgs/${S.org}/backups/mailboxes/${S.anita}/run`, { token: S.owner })).body.id);
  assert.deepEqual(s.changes, { previous: 35, current: 27, added: 0, deleted: 8, rewritten: 12 });
  const o = (await call("GET", `/orgs/${S.org}/backups`, { token: S.owner })).body;
  assert.equal(o.alerts.length, 1); assert.equal(o.alerts[0].kind, "mass_rewrite"); assert.equal(o.alerts[0].address, ANITA);
  S.alert = o.alerts[0].id;
  const good = (await db.query("SELECT locked_until FROM mailbox_snapshots WHERE id = $1", [o.alerts[0].goodSnapshotId])).rows[0];
  assert.ok(new Date(good.locked_until).getTime() > Date.now() + 80 * 86_400_000, "good backup kept ~90 days");
});

test("point-in-time recovery puts mailboxes back as before the attack", { skip }, async () => {
  await db.query("UPDATE users SET totp_enabled = false WHERE email = 'owner@fr.example'");
  assert.equal((await call("POST", `/orgs/${S.org}/backups/recover`, { token: S.owner, body: { before: S.goodAt } })).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'owner@fr.example'");
  const r = await call("POST", `/orgs/${S.org}/backups/recover`, { token: S.owner, body: { before: S.goodAt } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.queued.length, 1); assert.deepEqual(r.body.noBackup, []);
  await svc.nextJob();
  const job = (await call("GET", `/orgs/${S.org}/backups/jobs`, { token: S.owner })).body.find((j: any) => j.recoveryId === r.body.recoveryId);
  assert.equal(job.status, "done", job.error);
  assert.equal(job.restored, 20); assert.equal(job.skipped, 15);
  const inbox = await subjects("INBOX");
  for (let i = 1; i <= 30; i++) assert.ok(inbox.includes(`Report ${i}`), `Report ${i} back`);
  // A backup of the damaged state was taken first, in case the restore was a mistake.
  assert.ok((await call("GET", `/orgs/${S.org}/backups/mailboxes/${S.anita}`, { token: S.owner })).body.some((s: any) => s.kind === "before_restore" && s.status === "done"));
  assert.equal((await call("POST", `/orgs/${S.org}/backups/alerts/${S.alert}/resolve`, { token: S.owner, body: { resolution: "Password reset; restored from backup" } })).status, 200);
  const audit = (await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action LIKE 'backup.%' ORDER BY id", [S.org])).rows.map((x) => x.action);
  for (const a of ["backup.alert.mass_rewrite", "backup.recovery_started", "backup.restored", "backup.alert_resolved", "backup.delete_refused"]) assert.ok(audit.includes(a), a);
});

test("the mailbox owner backs up, restores into a separate folder and downloads an mbox", { skip }, async () => {
  const w = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
  const start = await call("POST", "/webmail/backups", { webmail: w });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await waitSnap(start.body.id);
  assert.equal((await call("POST", "/webmail/backups", { webmail: w })).body.error, "too_soon");
  const mine = (await call("GET", "/webmail/backups", { webmail: w })).body;
  assert.ok(mine.backups.length >= 4);
  const r = await call("POST", `/webmail/backups/${S.first}/restore`, { webmail: w, body: { folders: ["Sent"] } });
  assert.equal(r.status, 202);
  await svc.nextJob();
  const job = (await call("GET", "/webmail/backups", { webmail: w })).body.restores[0];
  assert.equal(job.status, "done"); assert.equal(job.restored, 5); assert.match(job.targetFolder, /^Restored \d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.equal((await subjects(`${job.targetFolder}/Sent`)).length, 5);
  const mbox = await call("GET", `/webmail/backups/${S.first}/download?folder=INBOX`, { webmail: w, raw: true });
  assert.equal(mbox.status, 200);
  assert.equal((mbox.body.match(/^From MAILER-DAEMON /gm) ?? []).length, 30);
  // Other people's backups are out of reach.
  const other = (await db.query("SELECT gen_random_uuid() AS id")).rows[0].id;
  assert.equal((await call("GET", `/webmail/backups/${other}/download`, { webmail: w })).status, 404);
});

test("pruning removes expired, unlocked backups and the stored messages only they used", { skip }, async () => {
  const before = files().length;
  await db.query(`UPDATE mailbox_snapshots SET started_at = started_at - interval '40 days',
    locked_until = CASE WHEN id IN (SELECT good_snapshot_id FROM security_alerts) THEN locked_until END WHERE mailbox_id = $1`, [S.anita]);
  const keepLatest = (await db.query("SELECT id FROM mailbox_snapshots WHERE mailbox_id = $1 AND status = 'done' ORDER BY started_at DESC LIMIT 1", [S.anita])).rows[0].id;
  for (const f of files()) utimesSync(f, new Date(Date.now() - 3 * 86_400_000), new Date(Date.now() - 3 * 86_400_000));
  const r = await svc.prune(S.org);
  assert.ok(r.snapshots >= 3);
  const left = (await db.query("SELECT id FROM mailbox_snapshots WHERE mailbox_id = $1", [S.anita])).rows.map((x) => x.id);
  assert.equal(left.length, 2, "the newest and the locked good one");
  assert.ok(left.includes(keepLatest));
  // Manifests of the pruned backups go; every message the remaining backups need stays.
  assert.ok(r.files >= 1);
  assert.equal(files().length, before - r.files);
  for (const f of files()) assert.ok(statSync(f).size > 0);
});
