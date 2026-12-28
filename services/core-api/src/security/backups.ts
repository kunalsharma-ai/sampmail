import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Headers, HttpCode, Inject, Injectable, Logger,
  NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req, Res, ServiceUnavailableException, type OnModuleDestroy,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { createHash, createHmac } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { SystemMail } from "../system/system-mail.js";
import { WebmailService } from "../webmail/webmail.js";
import { OrgKeys } from "./keys.js";

/**
 * Mailbox backups and ransomware recovery.
 *
 * A backup ("snapshot") of a mailbox is a manifest (every folder, and each message's flags, date and content id)
 * plus the messages themselves, stored once each (by content) and encrypted with the organisation's data key, so
 * customer-held keys cover backups too. Snapshots are incremental: messages already backed up aren't downloaded
 * again. Each snapshot is locked against deletion for the organisation's "immutable" days, even by owners.
 *
 * Comparing each snapshot with the one before shows mass deletion or mass rewriting (a ransomware or account takeover
 * sign): an alert is raised, administrators are emailed, and the last good snapshot is kept for 90 days.
 */

export interface ManifestMsg { uid: number; id: string; flags: string[]; date: string | null; size: number; mid: string | null }
export interface ManifestFolder { path: string; uidValidity: string; specialUse: string | null; messages: ManifestMsg[] }
export interface Manifest { v: 1; mailbox: string; at: string; folders: ManifestFolder[] }
export interface Changes { previous: number; current: number; added: number; deleted: number; rewritten: number }

/** What changed between two snapshots, by message content. Pure. */
export function compare(prev: Manifest | null, cur: Manifest): Changes {
  const all = (m: Manifest) => m.folders.flatMap((f) => f.messages);
  const c = all(cur);
  if (!prev) return { previous: 0, current: c.length, added: c.length, deleted: 0, rewritten: 0 };
  const p = all(prev);
  const curIds = new Set(c.map((m) => m.id)), prevIds = new Set(p.map((m) => m.id));
  const gone = p.filter((m) => !curIds.has(m.id));
  const goneMids = new Set(gone.map((m) => m.mid).filter(Boolean));
  const fresh = c.filter((m) => !prevIds.has(m.id));
  const rewritten = fresh.filter((m) => m.mid && goneMids.has(m.mid)).length;
  return { previous: p.length, current: c.length, added: fresh.length - rewritten, deleted: gone.length - rewritten, rewritten };
}

/** Alert rule: mass deletion (share of the previous backup gone) or mass rewriting (messages replaced by altered copies). */
export function anomaly(ch: Changes, deletePct: number): "mass_deletion" | "mass_rewrite" | null {
  if (ch.previous < 20) return null;
  if (ch.rewritten >= 10 && ch.rewritten / ch.previous >= 0.2) return "mass_rewrite";
  if ((ch.deleted / ch.previous) * 100 >= deletePct) return "mass_deletion";
  return null;
}

/** mbox (RFC 4155) for one message, as eDiscovery exports it. */
export function mboxEntry(raw: Buffer, from: string, date: Date, folder: string) {
  const when = date.toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) ([\d:]+) GMT$/, "$1 $3 $2 $5 $4");
  const body = raw.toString("binary").replace(/\r\n/g, "\n").replace(/^(>*From )/gm, ">$1");
  return Buffer.from(`From ${from} ${when}\nX-SampMail-Folder: ${folder}\n${body}${body.endsWith("\n") ? "" : "\n"}\n`, "binary");
}

/** Encrypted, content-addressed files on local (durable) storage. */
class BlobStore {
  constructor(private dir: string) {}
  private path(org: string, id: string) { return join(this.dir, org, id.slice(0, 2), id); }
  async has(org: string, id: string) { return stat(this.path(org, id)).then(() => true, () => false); }
  async put(org: string, id: string, data: Buffer) {
    const p = this.path(org, id);
    await mkdir(join(this.dir, org, id.slice(0, 2)), { recursive: true });
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, p);
  }
  get(org: string, id: string) { return readFile(this.path(org, id)); }
  async all(org: string): Promise<{ id: string; mtime: number }[]> {
    const out: { id: string; mtime: number }[] = [];
    for (const sub of await readdir(join(this.dir, org)).catch(() => [] as string[]))
      for (const f of await readdir(join(this.dir, org, sub)).catch(() => [] as string[])) {
        if (f.endsWith(".tmp")) continue;
        out.push({ id: f, mtime: (await stat(join(this.dir, org, sub, f))).mtimeMs });
      }
    return out;
  }
  remove(org: string, id: string) { return rm(this.path(org, id), { force: true }); }
}

interface Policy { enabled: boolean; every_hours: number; keep_days: number; immutable_days: number; alert_delete_pct: number }
const DEFAULT_POLICY: Policy = { enabled: true, every_hours: 24, keep_days: 30, immutable_days: 7, alert_delete_pct: 30 };
const STD_FLAGS = new Set(["\\Seen", "\\Answered", "\\Flagged", "\\Draft", "\\Deleted"]);

@Injectable()
export class BackupService {
  private log = new Logger("Backups");
  private store: BlobStore | null;
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private access: AccessService, private audit: AuditService,
    private keys: OrgKeys, private wm: WebmailService, private systemMail: SystemMail) {
    this.store = config.backup?.dir ? new BlobStore(config.backup.dir) : null;
  }

  get available() { return !!this.store && !!this.config.webmail?.master; }
  private need() {
    if (!this.store) throw new ServiceUnavailableException({ error: "backups_unavailable", message: "Backups aren't set up on this server (BACKUP_DIR)." });
    if (!this.config.webmail?.master) throw new ServiceUnavailableException({ error: "master_unavailable", message: "Background mailbox access (a Dovecot master user) isn't set up, so mailboxes can't be backed up or restored." });
    return this.store;
  }
  private masterImap(address: string) { const m = this.config.webmail!.master!; return this.wm.imap(`${address}${m.separator}${m.user}`, m.password); }
  private blobId(org: string, content: Buffer) { return createHmac("sha256", this.config.secretKey).update(`backup:${org}:`).update(createHash("sha256").update(content).digest()).digest("hex"); }

  async policyOf(orgId: string): Promise<Policy> {
    return (await this.db.one("SELECT enabled, every_hours, keep_days, immutable_days, alert_delete_pct FROM backup_policies WHERE org_id = $1", [orgId])) ?? { ...DEFAULT_POLICY };
  }

  async manifest(orgId: string, id: string): Promise<Manifest> {
    const blob = await this.need().get(orgId, id);
    return JSON.parse(gunzipSync(await this.keys.decrypt(orgId, blob, "backup-manifest")).toString("utf8"));
  }
  private async message(orgId: string, id: string) { return this.keys.decrypt(orgId, await this.need().get(orgId, id), "backup"); }

  /** Starts a snapshot (returns its id); `done` resolves when it finishes. Refused while one is running for the mailbox. */
  async start(mailboxId: string, kind: "scheduled" | "manual" | "self" | "before_restore", by: string | null) {
    this.need();
    const mb = await this.db.one("SELECT id, org_id, address::text FROM mailboxes WHERE id = $1 AND status = 'active'", [mailboxId]);
    if (!mb) throw new NotFoundException({ error: "not_found", message: "That mailbox doesn't exist or is suspended." });
    const pol = await this.policyOf(mb.org_id);
    await this.db.query("INSERT INTO backup_policies (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [mb.org_id]);
    let id: string;
    try {
      id = (await this.db.one(
        `INSERT INTO mailbox_snapshots (org_id, mailbox_id, kind, created_by, locked_until) VALUES ($1,$2,$3,$4, now() + make_interval(days => $5)) RETURNING id`,
        [mb.org_id, mb.id, kind, by, pol.immutable_days]))!.id;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "backup_running", message: "A backup of this mailbox is already running." });
      throw e;
    }
    const done = this.run(id, mb.org_id, mb.id, mb.address, pol).catch((e) => this.log.error(`snapshot ${mb.address}: ${(e as Error).message}`));
    return { id, done };
  }

  private async run(id: string, orgId: string, mailboxId: string, address: string, pol: Policy) {
    const store = this.need();
    const prevRow = await this.db.one("SELECT id, manifest FROM mailbox_snapshots WHERE mailbox_id = $1 AND status = 'done' AND id <> $2 ORDER BY started_at DESC LIMIT 1", [mailboxId, id]);
    const prev = prevRow ? await this.manifest(orgId, prevRow.manifest).catch(() => null) : null;
    const known = new Map<string, ManifestMsg>();
    for (const f of prev?.folders ?? []) for (const m of f.messages) known.set(`${f.path}\0${f.uidValidity}\0${m.uid}`, m);
    const man: Manifest = { v: 1, mailbox: address, at: new Date().toISOString(), folders: [] };
    let bytes = 0, fresh = 0;
    const c = this.masterImap(address);
    try {
      await c.connect();
      for (const f of await c.list()) {
        if (f.flags.has("\\Noselect") || f.flags.has("\\NonExistent")) continue;
        const lock = await c.getMailboxLock(f.path, { readOnly: true }).catch(() => null);
        if (!lock) continue;
        try {
          const box = c.mailbox as { exists: number; uidValidity: bigint };
          const mf: ManifestFolder = { path: f.path, uidValidity: String(box.uidValidity), specialUse: f.specialUse ?? null, messages: [] };
          if (box.exists) {
            const need: number[] = [];
            const meta = new Map<number, Omit<ManifestMsg, "id">>();
            for await (const m of c.fetch("1:*", { uid: true, flags: true, internalDate: true, size: true, envelope: true })) {
              const rec = { uid: m.uid, flags: [...(m.flags ?? [])].filter((x) => x !== "\\Recent"), date: m.internalDate ? new Date(m.internalDate).toISOString() : null, size: m.size ?? 0, mid: m.envelope?.messageId ?? null };
              const k = known.get(`${f.path}\0${mf.uidValidity}\0${m.uid}`);
              if (k) mf.messages.push({ ...rec, id: k.id }); else { need.push(m.uid); meta.set(m.uid, rec); }
              bytes += rec.size;
            }
            for (let i = 0; i < need.length; i += 200) {
              for await (const m of c.fetch(need.slice(i, i + 200), { uid: true, source: true }, { uid: true })) {
                if (!m.source) continue;
                const bid = this.blobId(orgId, m.source);
                if (!(await store.has(orgId, bid))) { await store.put(orgId, bid, await this.keys.encrypt(orgId, m.source, "backup")); fresh++; }
                mf.messages.push({ ...meta.get(m.uid)!, id: bid });
              }
            }
            mf.messages.sort((a, b) => a.uid - b.uid);
          }
          man.folders.push(mf);
        } finally { lock.release(); }
      }
    } catch (e) {
      await this.db.query("UPDATE mailbox_snapshots SET status = 'failed', finished_at = now(), error = $2 WHERE id = $1", [id, (e as Error).message.slice(0, 500)]);
      await c.logout().catch(() => c.close());
      throw e;
    }
    await c.logout().catch(() => c.close());
    const manBuf = gzipSync(Buffer.from(JSON.stringify(man)));
    const manId = `m-${this.blobId(orgId, manBuf)}`;
    await store.put(orgId, manId, await this.keys.encrypt(orgId, manBuf, "backup-manifest"));
    const ch = compare(prev, man);
    const total = man.folders.reduce((n, f) => n + f.messages.length, 0);
    await this.db.query(
      `UPDATE mailbox_snapshots SET status = 'done', finished_at = now(), folders = $2, messages = $3, bytes = $4, new_messages = $5, manifest = $6, changes = $7 WHERE id = $1`,
      [id, man.folders.length, total, bytes, fresh, manId, JSON.stringify(ch)]);
    const kind = anomaly(ch, pol.alert_delete_pct);
    if (kind && prevRow) await this.raise(orgId, mailboxId, address, kind, ch, id, prevRow.id);
    return { id, changes: ch };
  }

  private async raise(orgId: string, mailboxId: string, address: string, kind: "mass_deletion" | "mass_rewrite", ch: Changes, snapId: string, goodId: string) {
    // Keep the last good backup well beyond normal pruning.
    await this.db.query("UPDATE mailbox_snapshots SET locked_until = GREATEST(COALESCE(locked_until, now()), now() + interval '90 days') WHERE id = $1", [goodId]);
    const a = await this.db.one(
      "INSERT INTO security_alerts (org_id, mailbox_id, kind, detail, snapshot_id, good_snapshot_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
      [orgId, mailboxId, kind, JSON.stringify({ address, ...ch }), snapId, goodId]);
    await this.audit.record({ orgId, action: `backup.alert.${kind}`, target: address, detail: { ...ch, alert: a!.id } });
    const what = kind === "mass_rewrite" ? `${ch.rewritten} of ${ch.previous} messages were replaced by altered copies` : `${ch.deleted} of ${ch.previous} messages were deleted`;
    const admins = (await this.db.query(
      `SELECT DISTINCT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.role IN ('owner', 'admin', 'security_admin', 'mailbox_admin')`, [orgId])).rows;
    const text = `SampMail noticed something wrong in the mailbox ${address}: since its previous backup, ${what}. This is how ransomware and stolen passwords usually look.\n\n` +
      `What to do now:\n1. Change the mailbox's password and sign it out everywhere.\n2. Open Security → Backups and recovery and restore ${address} from the backup before this happened. The good backup is kept for 90 days.\n`;
    for (const r of admins) await this.systemMail.send(r.email, `Security alert: ${address} changed suddenly`, { text, html: `<p>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>` }, `backup-alert:${a!.id}:${r.email}`).catch(() => null);
  }

  /** Puts a snapshot's messages back. Messages already there (same Message-ID and size) are skipped. */
  async restoreJob(jobId: string) {
    const j = await this.db.one(
      `SELECT j.*, m.address::text AS address, s.manifest, s.started_at AS snap_at FROM restore_jobs j JOIN mailboxes m ON m.id = j.mailbox_id JOIN mailbox_snapshots s ON s.id = j.snapshot_id WHERE j.id = $1`, [jobId]);
    if (!j) return;
    let restored = 0, skipped = 0;
    const c = this.masterImap(j.address);
    try {
      const man = await this.manifest(j.org_id, j.manifest);
      if (j.target === "original") await this.start(j.mailbox_id, "before_restore", j.requested_by).then((x) => x.done).catch(() => null);
      const stamp = new Date(j.snap_at).toISOString().slice(0, 16).replace("T", " ");
      const base = j.target === "folder" ? `Restored ${stamp}` : null;
      await c.connect();
      const existing = new Set((await c.list()).map((f) => f.path));
      for (const f of man.folders) {
        if (j.folders?.length && !j.folders.includes(f.path)) continue;
        if (f.path === "Legal Hold") continue;
        const dest = base ? `${base}/${f.path === "INBOX" ? "Inbox" : f.path}` : f.path;
        if (!existing.has(dest)) { await c.mailboxCreate(dest).catch(() => null); existing.add(dest); }
        const have = new Set<string>();
        const lock = await c.getMailboxLock(dest);
        try {
          if ((c.mailbox as { exists: number }).exists) for await (const m of c.fetch("1:*", { envelope: true, size: true })) have.add(`${m.envelope?.messageId ?? ""}|${m.size}`);
        } finally { lock.release(); }
        for (const m of f.messages) {
          if (have.has(`${m.mid ?? ""}|${m.size}`)) { skipped++; continue; }
          const raw = await this.message(j.org_id, m.id);
          await c.append(dest, raw, m.flags.filter((x) => STD_FLAGS.has(x) || !x.startsWith("\\")), m.date ? new Date(m.date) : undefined);
          have.add(`${m.mid ?? ""}|${m.size}`);
          restored++;
          if (restored % 100 === 0) await this.db.query("UPDATE restore_jobs SET restored = $2, skipped = $3 WHERE id = $1", [jobId, restored, skipped]);
        }
      }
      await this.db.query("UPDATE restore_jobs SET status = 'done', restored = $2, skipped = $3, target_folder = $4, finished_at = now(), claimed_until = NULL WHERE id = $1", [jobId, restored, skipped, base]);
      await this.audit.record({ orgId: j.org_id, actorId: j.requested_by, action: "backup.restored", target: j.address, detail: { job: jobId, snapshot: j.snapshot_id, target: j.target, restored, skipped, byOwner: j.by_owner } });
    } catch (e) {
      await this.db.query("UPDATE restore_jobs SET status = 'failed', restored = $2, skipped = $3, error = $4, finished_at = now(), claimed_until = NULL WHERE id = $1", [jobId, restored, skipped, (e as Error).message.slice(0, 500)]);
    } finally { await c.logout().catch(() => c.close()); }
  }

  private async queueRestore(orgId: string, mailboxId: string, snapId: string, target: "original" | "folder", folders: string[] | null, by: string | null, byOwner: boolean, recoveryId: string | null = null) {
    return (await this.db.one(
      "INSERT INTO restore_jobs (org_id, mailbox_id, snapshot_id, target, folders, requested_by, by_owner, recovery_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
      [orgId, mailboxId, snapId, target, folders, by, byOwner, recoveryId]))!.id as string;
  }

  /** Runs one queued restore job, if any. */
  async nextJob() {
    const j = await this.db.one(
      `UPDATE restore_jobs SET status = 'running', claimed_until = now() + interval '2 hours' WHERE id = (
         SELECT id FROM restore_jobs WHERE status = 'queued' OR (status = 'running' AND claimed_until < now()) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id`);
    if (j) await this.restoreJob(j.id);
    return j?.id ?? null;
  }

  /** Deletes backups past their keep time (never locked ones, never a mailbox's newest), then unused stored messages. */
  async prune(orgId: string) {
    const store = this.need();
    const pol = await this.policyOf(orgId);
    const gone = (await this.db.query(
      `DELETE FROM mailbox_snapshots s WHERE s.org_id = $1 AND s.status IN ('done', 'failed') AND s.started_at < now() - make_interval(days => $2)
         AND (s.locked_until IS NULL OR s.locked_until < now())
         AND s.id <> (SELECT id FROM mailbox_snapshots x WHERE x.mailbox_id = s.mailbox_id AND x.status = 'done' ORDER BY started_at DESC LIMIT 1)
         AND NOT EXISTS (SELECT 1 FROM restore_jobs j WHERE j.snapshot_id = s.id AND j.status IN ('queued', 'running'))
       RETURNING id`, [orgId, pol.keep_days])).rowCount ?? 0;
    const keep = new Set<string>();
    for (const r of (await this.db.query("SELECT manifest FROM mailbox_snapshots WHERE org_id = $1 AND manifest IS NOT NULL", [orgId])).rows) {
      keep.add(r.manifest);
      const m = await this.manifest(orgId, r.manifest).catch(() => null);
      if (!m) return { snapshots: gone, files: 0 }; // can't read a manifest (key unavailable?): delete nothing
      for (const f of m.folders) for (const x of f.messages) keep.add(x.id);
    }
    let files = 0;
    for (const b of await store.all(orgId)) if (!keep.has(b.id) && b.mtime < Date.now() - 86_400_000) { await store.remove(orgId, b.id); files++; }
    await this.db.query("UPDATE backup_policies SET last_pruned_at = now() WHERE org_id = $1", [orgId]);
    return { snapshots: gone, files };
  }

  // ---- Organisation admins ----
  private async guard(user: AuthUser, orgId: string, mfa = false) {
    await this.access.require(user, orgId, CAN.manageBackups);
    if (mfa && !user.totpEnabled && user.ssoMfaOrgId !== orgId)
      throw new ForbiddenException({ error: "mfa_required", message: "Turn on two-step sign-in (MFA) for your account first. Restoring and deleting backups need it." });
  }
  private snap = (s: any) => ({ id: s.id, kind: s.kind, status: s.status, startedAt: s.started_at, finishedAt: s.finished_at, folders: s.folders, messages: s.messages, bytes: Number(s.bytes), newMessages: s.new_messages, lockedUntil: s.locked_until, error: s.error, changes: s.changes });
  private job = (j: any) => ({ id: j.id, mailboxId: j.mailbox_id, address: j.address, snapshotId: j.snapshot_id, target: j.target, folders: j.folders, status: j.status, restored: j.restored, skipped: j.skipped, targetFolder: j.target_folder, error: j.error, recoveryId: j.recovery_id, createdAt: j.created_at, finishedAt: j.finished_at });

  async overview(user: AuthUser, orgId: string) {
    await this.guard(user, orgId);
    const p = await this.policyOf(orgId);
    const mbs = (await this.db.query(
      `SELECT m.id, m.address::text, m.status, s.started_at, s.status AS snap_status, s.messages, s.bytes,
              (SELECT count(*)::int FROM mailbox_snapshots x WHERE x.mailbox_id = m.id AND x.status = 'done') AS count
         FROM mailboxes m LEFT JOIN LATERAL (SELECT * FROM mailbox_snapshots x WHERE x.mailbox_id = m.id ORDER BY started_at DESC LIMIT 1) s ON true
        WHERE m.org_id = $1 ORDER BY m.address LIMIT 2000`, [orgId])).rows;
    const alerts = (await this.db.query(
      `SELECT a.*, m.address::text AS address, g.started_at AS good_at FROM security_alerts a LEFT JOIN mailboxes m ON m.id = a.mailbox_id LEFT JOIN mailbox_snapshots g ON g.id = a.good_snapshot_id
        WHERE a.org_id = $1 ORDER BY a.resolved_at IS NULL DESC, a.created_at DESC LIMIT 50`, [orgId])).rows;
    const jobs = (await this.db.query("SELECT j.*, m.address::text AS address FROM restore_jobs j JOIN mailboxes m ON m.id = j.mailbox_id WHERE j.org_id = $1 ORDER BY j.created_at DESC LIMIT 30", [orgId])).rows;
    return {
      available: this.available,
      policy: { enabled: p.enabled, everyHours: p.every_hours, keepDays: p.keep_days, immutableDays: p.immutable_days, alertDeletePct: p.alert_delete_pct },
      mailboxes: mbs.map((m) => ({ id: m.id, address: m.address, status: m.status, lastBackupAt: m.started_at, lastStatus: m.snap_status, messages: m.messages, bytes: m.bytes == null ? null : Number(m.bytes), backups: m.count })),
      alerts: alerts.map((a) => ({ id: a.id, mailboxId: a.mailbox_id, address: a.address, kind: a.kind, detail: a.detail, goodSnapshotId: a.good_snapshot_id, goodAt: a.good_at, createdAt: a.created_at, resolvedAt: a.resolved_at, resolution: a.resolution })),
      jobs: jobs.map(this.job),
    };
  }

  async setPolicy(user: AuthUser, orgId: string, b: PolicyInput, ip: string | null) {
    await this.guard(user, orgId, true);
    const cur = await this.policyOf(orgId);
    // Shortening protection could be an attacker's first move, so it's recorded with the old values.
    await this.db.query(
      `INSERT INTO backup_policies (org_id, enabled, every_hours, keep_days, immutable_days, alert_delete_pct, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (org_id) DO UPDATE SET enabled = EXCLUDED.enabled, every_hours = EXCLUDED.every_hours, keep_days = EXCLUDED.keep_days, immutable_days = EXCLUDED.immutable_days,
         alert_delete_pct = EXCLUDED.alert_delete_pct, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [orgId, b.enabled, b.everyHours, b.keepDays, b.immutableDays, b.alertDeletePct, user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "backup.policy_updated", detail: { before: cur, after: b }, ip });
    return this.overview(user, orgId);
  }

  private async mailboxIn(orgId: string, mailboxId: string) {
    const m = await this.db.one("SELECT id, address::text FROM mailboxes WHERE id = $1 AND org_id = $2", [mailboxId, orgId]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "That mailbox isn't in this organisation." });
    return m;
  }
  async snapshots(user: AuthUser, orgId: string, mailboxId: string) {
    await this.guard(user, orgId); await this.mailboxIn(orgId, mailboxId);
    return (await this.db.query("SELECT * FROM mailbox_snapshots WHERE mailbox_id = $1 ORDER BY started_at DESC LIMIT 200", [mailboxId])).rows.map(this.snap);
  }
  async runNow(user: AuthUser, orgId: string, mailboxId: string, ip: string | null) {
    await this.guard(user, orgId);
    const m = await this.mailboxIn(orgId, mailboxId);
    const r = await this.start(mailboxId, "manual", user.id);
    await this.audit.record({ orgId, actorId: user.id, action: "backup.started", target: m.address, ip });
    return { id: r.id };
  }
  private async snapIn(orgId: string, id: string) {
    const s = await this.db.one("SELECT s.*, m.address::text AS address FROM mailbox_snapshots s JOIN mailboxes m ON m.id = s.mailbox_id WHERE s.id = $1 AND s.org_id = $2", [id, orgId]);
    if (!s) throw new NotFoundException({ error: "not_found", message: "That backup doesn't exist." });
    if (s.status !== "done") throw new BadRequestException({ error: "not_ready", message: "That backup didn't finish, so it can't be used." });
    return s;
  }
  async folders(orgId: string, id: string) {
    const s = await this.snapIn(orgId, id);
    const m = await this.manifest(orgId, s.manifest);
    return m.folders.map((f) => ({ path: f.path, specialUse: f.specialUse, messages: f.messages.length, bytes: f.messages.reduce((n, x) => n + x.size, 0) }));
  }
  async adminFolders(user: AuthUser, orgId: string, id: string) { await this.guard(user, orgId); return this.folders(orgId, id); }

  async restore(user: AuthUser, orgId: string, id: string, b: RestoreInput, ip: string | null) {
    await this.guard(user, orgId, true);
    const s = await this.snapIn(orgId, id);
    const job = await this.queueRestore(orgId, s.mailbox_id, s.id, b.target, b.folders ?? null, user.id, false);
    await this.audit.record({ orgId, actorId: user.id, action: "backup.restore_requested", target: s.address, detail: { snapshot: s.id, target: b.target, folders: b.folders }, ip });
    return { jobId: job };
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.guard(user, orgId, true);
    const s = await this.db.one("SELECT s.id, s.locked_until, m.address::text AS address FROM mailbox_snapshots s JOIN mailboxes m ON m.id = s.mailbox_id WHERE s.id = $1 AND s.org_id = $2", [id, orgId]);
    if (!s) throw new NotFoundException({ error: "not_found", message: "That backup doesn't exist." });
    if (s.locked_until && new Date(s.locked_until) > new Date()) {
      await this.audit.record({ orgId, actorId: user.id, action: "backup.delete_refused", target: s.address, detail: { snapshot: id, lockedUntil: s.locked_until }, ip });
      throw new ForbiddenException({ error: "backup_locked", message: `This backup is locked until ${new Date(s.locked_until).toUTCString()} and can't be deleted by anyone before then. That's what stops an attacker with admin access from wiping backups.` });
    }
    await this.db.query("DELETE FROM mailbox_snapshots WHERE id = $1", [id]);
    await this.audit.record({ orgId, actorId: user.id, action: "backup.deleted", target: s.address, detail: { snapshot: id }, ip });
    return { ok: true };
  }

  /** Ransomware recovery: put mailboxes back as they were at a moment, from each one's last backup before it. */
  async recover(user: AuthUser, orgId: string, b: RecoverInput, ip: string | null) {
    await this.guard(user, orgId, true);
    const before = new Date(b.before);
    const mbs = (await this.db.query(
      `SELECT m.id, m.address::text, s.id AS snap, s.finished_at FROM mailboxes m
         LEFT JOIN LATERAL (SELECT id, finished_at FROM mailbox_snapshots x WHERE x.mailbox_id = m.id AND x.status = 'done' AND x.finished_at <= $2 ORDER BY x.finished_at DESC LIMIT 1) s ON true
        WHERE m.org_id = $1 AND m.status = 'active' ${b.mailboxIds?.length ? "AND m.id = ANY($3::uuid[])" : ""} ORDER BY m.address`,
      b.mailboxIds?.length ? [orgId, before, b.mailboxIds] : [orgId, before])).rows;
    if (b.mailboxIds?.length && mbs.length !== new Set(b.mailboxIds).size) throw new NotFoundException({ error: "not_found", message: "One of those mailboxes isn't in this organisation (or is suspended)." });
    const recoveryId = (await this.db.one("SELECT gen_random_uuid() AS id"))!.id as string;
    const queued: { address: string; backupAt: string; jobId: string }[] = [], noBackup: string[] = [];
    for (const m of mbs) {
      if (!m.snap) { noBackup.push(m.address); continue; }
      queued.push({ address: m.address, backupAt: m.finished_at, jobId: await this.queueRestore(orgId, m.id, m.snap, b.target, null, user.id, false, recoveryId) });
    }
    await this.audit.record({ orgId, actorId: user.id, action: "backup.recovery_started", detail: { recoveryId, before: b.before, target: b.target, mailboxes: queued.map((q) => q.address), noBackup }, ip });
    return { recoveryId, queued, noBackup };
  }

  async resolveAlert(user: AuthUser, orgId: string, id: string, resolution: string, ip: string | null) {
    await this.guard(user, orgId);
    const r = await this.db.one("UPDATE security_alerts SET resolved_at = now(), resolved_by = $3, resolution = $4 WHERE id = $1 AND org_id = $2 AND resolved_at IS NULL RETURNING id", [id, orgId, user.id, resolution]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That alert doesn't exist or was already resolved." });
    await this.audit.record({ orgId, actorId: user.id, action: "backup.alert_resolved", detail: { alert: id, resolution }, ip });
    return { ok: true };
  }

  async jobs(user: AuthUser, orgId: string) {
    await this.guard(user, orgId);
    return (await this.db.query("SELECT j.*, m.address::text AS address FROM restore_jobs j JOIN mailboxes m ON m.id = j.mailbox_id WHERE j.org_id = $1 ORDER BY j.created_at DESC LIMIT 100", [orgId])).rows.map(this.job);
  }

  /** All (or some folders') messages of a snapshot as one mbox file. */
  async mbox(orgId: string, id: string, folder: string | null, res: Response, name: string) {
    const s = await this.snapIn(orgId, id);
    const m = await this.manifest(orgId, s.manifest);
    res.setHeader("content-type", "application/mbox");
    res.setHeader("content-disposition", `attachment; filename="${name}-${new Date(s.started_at).toISOString().slice(0, 10)}${folder ? `-${folder.replace(/[^\w.-]+/g, "_")}` : ""}.mbox"`);
    for (const f of m.folders) {
      if (folder && f.path !== folder) continue;
      for (const x of f.messages) res.write(mboxEntry(await this.message(orgId, x.id), "MAILER-DAEMON", x.date ? new Date(x.date) : new Date(), f.path));
    }
    res.end();
  }

  // ---- Mailbox owners (webmail) ----
  private async own(address: string) { return (await this.db.one("SELECT id, org_id FROM mailboxes WHERE address = $1", [address]))!; }
  async mine(address: string) {
    const mb = await this.own(address);
    const snaps = (await this.db.query("SELECT * FROM mailbox_snapshots WHERE mailbox_id = $1 ORDER BY started_at DESC LIMIT 100", [mb.id])).rows.map(this.snap);
    const jobs = (await this.db.query("SELECT j.*, $2::text AS address FROM restore_jobs j WHERE j.mailbox_id = $1 ORDER BY created_at DESC LIMIT 20", [mb.id, address])).rows.map(this.job);
    return { available: this.available, backups: snaps, restores: jobs };
  }
  async backUpMine(address: string) {
    const mb = await this.own(address);
    const recent = await this.db.one("SELECT 1 FROM mailbox_snapshots WHERE mailbox_id = $1 AND kind = 'self' AND started_at > now() - interval '1 hour'", [mb.id]);
    if (recent) throw new BadRequestException({ error: "too_soon", message: "You backed up in the last hour. Automatic backups run too." });
    const r = await this.start(mb.id, "self", null);
    await this.audit.record({ orgId: mb.org_id, action: "backup.started_by_owner", target: address });
    return { id: r.id };
  }
  private async ownSnap(address: string, id: string) {
    const mb = await this.own(address);
    const s = await this.db.one("SELECT id FROM mailbox_snapshots WHERE id = $1 AND mailbox_id = $2", [id, mb.id]);
    if (!s) throw new NotFoundException({ error: "not_found", message: "That backup doesn't exist." });
    return mb;
  }
  async myFolders(address: string, id: string) { const mb = await this.ownSnap(address, id); return this.folders(mb.org_id, id); }
  /** People restore into a separate "Restored …" folder only, so nothing they have now is touched. */
  async restoreMine(address: string, id: string, folders: string[] | null) {
    const mb = await this.ownSnap(address, id);
    await this.snapIn(mb.org_id, id);
    const job = await this.queueRestore(mb.org_id, mb.id, id, "folder", folders, null, true);
    await this.audit.record({ orgId: mb.org_id, action: "backup.restore_requested_by_owner", target: address, detail: { snapshot: id, folders } });
    return { jobId: job };
  }
  async downloadMine(address: string, id: string, folder: string | null, res: Response) {
    const mb = await this.ownSnap(address, id);
    await this.audit.record({ orgId: mb.org_id, action: "backup.downloaded_by_owner", target: address, detail: { snapshot: id, folder } });
    return this.mbox(mb.org_id, id, folder, res, address.split("@")[0]);
  }
}

/** Takes due backups, runs restore jobs, and prunes once a day per organisation. Safe on several servers. */
@Injectable()
export class BackupWorker implements OnModuleDestroy {
  private log = new Logger("BackupWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private db: Db, private backups: BackupService) {}
  start(intervalMs = 60_000) { this.timer = setInterval(() => { if (this.backups.available) void this.tick().catch((e) => this.log.error(e)); }, intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      // A server that stopped mid-backup leaves it "running": give up on it after 6 hours.
      await this.db.query("UPDATE mailbox_snapshots SET status = 'failed', finished_at = now(), error = 'Stopped before finishing.' WHERE status = 'running' AND started_at < now() - interval '6 hours'");
      const due = await this.db.one(
        `SELECT m.id FROM mailboxes m LEFT JOIN backup_policies p ON p.org_id = m.org_id
          WHERE m.status = 'active' AND COALESCE(p.enabled, true)
            AND NOT EXISTS (SELECT 1 FROM mailbox_snapshots s WHERE s.mailbox_id = m.id AND (s.status = 'running'
                  OR (s.status = 'done' AND s.kind <> 'before_restore' AND s.started_at > now() - make_interval(hours => COALESCE(p.every_hours, 24)))
                  OR (s.status = 'failed' AND s.started_at > now() - interval '1 hour')))
          ORDER BY (SELECT max(started_at) FROM mailbox_snapshots s WHERE s.mailbox_id = m.id) NULLS FIRST LIMIT 1`);
      if (due) await this.backups.start(due.id, "scheduled", null).then((r) => r.done).catch(() => null);
      await this.backups.nextJob();
      const p = await this.db.one("UPDATE backup_policies SET last_pruned_at = now() WHERE org_id = (SELECT org_id FROM backup_policies WHERE last_pruned_at IS NULL OR last_pruned_at < now() - interval '1 day' LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING org_id");
      if (p) await this.backups.prune(p.org_id).catch((e) => this.log.warn(`prune ${p.org_id}: ${(e as Error).message}`));
    } finally { this.running = false; }
  }
}

const PolicyBody = z.object({
  enabled: z.boolean(), everyHours: z.number().int().min(1).max(168), keepDays: z.number().int().min(1).max(3650),
  immutableDays: z.number().int().min(0).max(365), alertDeletePct: z.number().int().min(5).max(100),
}).refine((p) => p.immutableDays <= p.keepDays, { message: "Backups can't be locked for longer than they're kept.", path: ["immutableDays"] });
type PolicyInput = z.infer<typeof PolicyBody>;
const RestoreBody = z.object({ target: z.enum(["original", "folder"]), folders: z.array(z.string().min(1).max(500)).max(500).optional().nullable() });
type RestoreInput = z.infer<typeof RestoreBody>;
const RecoverBody = z.object({ before: z.string().datetime({ offset: true }), mailboxIds: z.array(z.string().uuid()).max(2000).optional().nullable(), target: z.enum(["original", "folder"]).default("original") });
type RecoverInput = z.infer<typeof RecoverBody>;
const ResolveBody = z.object({ resolution: z.string().trim().min(3, "Say what was done, for the record.").max(500) });
const OwnRestoreBody = z.object({ folders: z.array(z.string().min(1).max(500)).max(500).optional().nullable() });
const uuid = new ParseUUIDPipe();

@Controller("orgs/:orgId/backups")
export class BackupsController {
  constructor(private b: BackupService) {}
  @Get() overview(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.b.overview(u, o); }
  @Put("policy") policy(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(PolicyBody)) body: PolicyInput, @Req() r: Request) { return this.b.setPolicy(u, o, body, clientIp(r)); }
  @Get("mailboxes/:mb") snapshots(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("mb", uuid) mb: string) { return this.b.snapshots(u, o, mb); }
  @Post("mailboxes/:mb/run") @HttpCode(202) run(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("mb", uuid) mb: string, @Req() r: Request) { return this.b.runNow(u, o, mb, clientIp(r)); }
  @Get("snapshots/:id/folders") folders(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.b.adminFolders(u, o, id); }
  @Post("snapshots/:id/restore") @HttpCode(202) restore(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(RestoreBody)) body: RestoreInput, @Req() r: Request) { return this.b.restore(u, o, id, body, clientIp(r)); }
  @Delete("snapshots/:id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.b.remove(u, o, id, clientIp(r)); }
  @Post("recover") @HttpCode(202) recover(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(RecoverBody)) body: RecoverInput, @Req() r: Request) { return this.b.recover(u, o, body, clientIp(r)); }
  @Post("alerts/:id/resolve") @HttpCode(200) resolve(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ResolveBody)) body: z.infer<typeof ResolveBody>, @Req() r: Request) { return this.b.resolveAlert(u, o, id, body.resolution, clientIp(r)); }
  @Get("jobs") jobs(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.b.jobs(u, o); }
}

/** Mailbox owners: their own backups (webmail session). */
@Controller("webmail/backups")
export class WebmailBackupsController {
  constructor(private b: BackupService, private wm: WebmailService) {}
  @Public() @Get() async mine(@Headers("x-webmail-session") h: string | undefined) { return this.b.mine((await this.wm.session(h)).address); }
  @Public() @Post() @HttpCode(202) async now(@Headers("x-webmail-session") h: string | undefined) { return this.b.backUpMine((await this.wm.session(h)).address); }
  @Public() @Get(":id/folders") async folders(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string) { return this.b.myFolders((await this.wm.session(h)).address, id); }
  @Public() @Post(":id/restore") @HttpCode(202) async restore(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string, @Body(new Zod(OwnRestoreBody)) body: z.infer<typeof OwnRestoreBody>) { return this.b.restoreMine((await this.wm.session(h)).address, id, body.folders ?? null); }
  @Public() @Get(":id/download") async download(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string, @Query("folder") folder: string | undefined, @Res() res: Response) {
    return this.b.downloadMine((await this.wm.session(h)).address, id, folder || null, res);
  }
}
