import {
  BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Inject, Injectable, Logger, NotFoundException, Param,
  ParseUUIDPipe, Post, Put, Req, Res, ServiceUnavailableException, type OnModuleDestroy,
} from "@nestjs/common";
import type { Request, Response } from "express";
import type { ImapFlow, ListResponse, SearchObject } from "imapflow";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { WebmailService } from "../webmail/webmail.js";

/** Where Dovecot's lazy_expunge keeps mail deleted from a mailbox on hold (see migration 033 and the hosting guide). */
export const HOLD_FOLDER = "Legal Hold";
export type FolderKind = "trash" | "junk" | "sent" | "all";
export type RetentionRule = { folder: FolderKind; days: number };
const KIND_USE: Record<Exclude<FolderKind, "all">, [string, RegExp]> = { trash: ["\\Trash", /^(trash|deleted( items| messages)?|bin)$/i], junk: ["\\Junk", /^(junk|spam|junk e-?mail|bulk mail)$/i], sent: ["\\Sent", /^sent( items| messages| mail)?$/i] };
/** Folders retention never touches: kept deleted mail, and notes. */
const NEVER = (path: string) => path === HOLD_FOLDER || path.startsWith(`${HOLD_FOLDER}/`) || /^notes$/i.test(path);
const MAX_MAILBOXES = 200, MAX_HITS = 500, MAX_EXPORT = 1000;

export function foldersFor(list: Pick<ListResponse, "path" | "flags" | "specialUse">[], kind: FolderKind) {
  const real = list.filter((f) => !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent") && !NEVER(f.path));
  if (kind === "all") return real.map((f) => f.path);
  const [use, re] = KIND_USE[kind];
  return real.filter((f) => f.specialUse === use || re.test(f.path.split("/").pop() ?? "")).map((f) => f.path);
}

const addrs = (a?: { name?: string; address?: string }[]) => (a ?? []).map((x) => x.address ?? "").filter(Boolean);

@Injectable()
export class ComplianceService {
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private access: AccessService, private audit: AuditService, private wm: WebmailService) {}

  get available() { return !!this.config.webmail?.master; }

  masterImap(address: string) {
    const m = this.config.webmail?.master;
    if (!m) throw new ServiceUnavailableException({ error: "master_unavailable", message: "Background mailbox access (a Dovecot master user) isn't set up on this server, so SampMail can't reach mailboxes for retention or eDiscovery." });
    return this.wm.imap(`${address}${m.separator}${m.user}`, m.password);
  }

  /** Compliance work reads other people's mail, so it needs the permission and a second sign-in step. */
  private async guard(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageCompliance);
    if (!user.totpEnabled && user.ssoMfaOrgId !== orgId)
      throw new ForbiddenException({ error: "mfa_required", message: "Turn on two-step sign-in (MFA) for your account first. Legal holds and eDiscovery need it." });
  }

  // ---- Retention ----
  async retention(user: AuthUser, orgId: string) {
    await this.guard(user, orgId);
    const r = await this.db.one("SELECT rules, updated_at, last_run_at, last_result FROM retention_policies WHERE org_id = $1", [orgId]);
    return { available: this.available, rules: (r?.rules ?? []) as RetentionRule[], updatedAt: r?.updated_at ?? null, lastRunAt: r?.last_run_at ?? null, lastResult: r?.last_result ?? null };
  }

  async setRetention(user: AuthUser, orgId: string, rules: RetentionRule[], ip: string | null) {
    await this.guard(user, orgId);
    const kinds = new Set<string>();
    rules.forEach((r, i) => {
      if (kinds.has(r.folder)) throw new BadRequestException({ error: "invalid", fields: [{ field: `rules.${i}.folder`, problem: "There's already a rule for these folders." }] });
      kinds.add(r.folder);
      if (r.folder === "all" && r.days < 30) throw new BadRequestException({ error: "invalid", fields: [{ field: `rules.${i}.days`, problem: "A rule for all mail must keep it at least 30 days." }] });
    });
    await this.db.query(
      `INSERT INTO retention_policies (org_id, rules, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET rules = EXCLUDED.rules, updated_by = EXCLUDED.updated_by, updated_at = now()`, [orgId, JSON.stringify(rules), user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "retention.updated", detail: { rules }, ip });
    return this.retention(user, orgId);
  }

  // ---- Legal hold ----
  async holds(user: AuthUser, orgId: string) {
    await this.guard(user, orgId);
    const rows = (await this.db.query(
      `SELECT h.id, h.mailbox_id, m.address::text AS address, h.reason, h.created_at, cu.email AS created_by, h.released_at, ru.email AS released_by
         FROM mailbox_holds h JOIN mailboxes m ON m.id = h.mailbox_id LEFT JOIN users cu ON cu.id = h.created_by LEFT JOIN users ru ON ru.id = h.released_by
        WHERE h.org_id = $1 ORDER BY h.released_at IS NULL DESC, h.created_at DESC LIMIT 200`, [orgId])).rows;
    return rows.map((r) => ({ id: r.id, mailboxId: r.mailbox_id, address: r.address, reason: r.reason, createdAt: r.created_at, createdBy: r.created_by, releasedAt: r.released_at, releasedBy: r.released_by, active: !r.released_at }));
  }

  async hold(user: AuthUser, orgId: string, b: { mailboxIds: string[]; reason: string }, ip: string | null) {
    await this.guard(user, orgId);
    const mbs = (await this.db.query("SELECT id, address::text FROM mailboxes WHERE org_id = $1 AND id = ANY($2::uuid[])", [orgId, b.mailboxIds])).rows;
    if (mbs.length !== new Set(b.mailboxIds).size) throw new NotFoundException({ error: "not_found", message: "One of those mailboxes isn't in this organisation." });
    const placed: string[] = [];
    await this.db.tx(async (q) => {
      for (const m of mbs) {
        const r = await q.query("INSERT INTO mailbox_holds (org_id, mailbox_id, reason, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id", [orgId, m.id, b.reason, user.id]);
        if (r.rowCount) { placed.push(m.address); await this.audit.record({ orgId, actorId: user.id, action: "hold.placed", target: m.address, detail: { reason: b.reason }, ip }, q); }
      }
    });
    return { placed, alreadyHeld: mbs.map((m) => m.address).filter((a) => !placed.includes(a)) };
  }

  async release(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.guard(user, orgId);
    const r = await this.db.one(
      `UPDATE mailbox_holds h SET released_at = now(), released_by = $3 FROM mailboxes m
        WHERE h.id = $1 AND h.org_id = $2 AND h.released_at IS NULL AND m.id = h.mailbox_id RETURNING m.address::text AS address`, [id, orgId, user.id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That hold doesn't exist or was already released." });
    await this.audit.record({ orgId, actorId: user.id, action: "hold.released", target: r.address, ip });
    return { ok: true };
  }

  // ---- eDiscovery ----
  private async targets(orgId: string, mailboxIds?: string[]) {
    const rows = (await this.db.query(
      `SELECT id, address::text FROM mailboxes WHERE org_id = $1 AND status = 'active' ${mailboxIds?.length ? "AND id = ANY($2::uuid[])" : ""} ORDER BY address LIMIT ${MAX_MAILBOXES + 1}`,
      mailboxIds?.length ? [orgId, mailboxIds] : [orgId])).rows as { id: string; address: string }[];
    if (rows.length > MAX_MAILBOXES) throw new BadRequestException({ error: "too_many", message: `Pick at most ${MAX_MAILBOXES} mailboxes per search.` });
    return rows;
  }

  async search(user: AuthUser, orgId: string, b: SearchInput, ip: string | null) {
    await this.guard(user, orgId);
    if (!this.available) this.masterImap("");
    const crit: SearchObject = {};
    if (b.from) crit.from = b.from; if (b.to) crit.to = b.to; if (b.subject) crit.subject = b.subject; if (b.text) crit.text = b.text;
    if (b.since) crit.since = new Date(b.since); if (b.before) crit.before = new Date(b.before);
    if (!Object.keys(crit).length) throw new BadRequestException({ error: "invalid", message: "Enter at least one thing to search for." });
    const mbs = await this.targets(orgId, b.mailboxIds);
    const hits: { mailboxId: string; address: string; folder: string; uid: number; deleted: boolean; from: string[]; to: string[]; subject: string; date: string | null; size: number }[] = [];
    const failed: string[] = [];
    let truncated = false;
    for (const mb of mbs) {
      if (truncated) break;
      const c = this.masterImap(mb.address);
      try {
        await c.connect();
        const folders = (await c.list()).filter((f) => !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent") && (b.includeDeleted || f.path !== HOLD_FOLDER));
        for (const f of folders) {
          const lock = await c.getMailboxLock(f.path, { readOnly: true }).catch(() => null);
          if (!lock) continue;
          try {
            if (!(c.mailbox as { exists: number }).exists) continue;
            const uids = ((await c.search(crit, { uid: true })) || []).sort((x, y) => y - x);
            if (!uids.length) continue;
            const room = MAX_HITS - hits.length;
            if (uids.length > room) truncated = true;
            for await (const m of c.fetch(uids.slice(0, room), { uid: true, envelope: true, size: true, internalDate: true }, { uid: true }))
              hits.push({ mailboxId: mb.id, address: mb.address, folder: f.path, uid: m.uid, deleted: f.path === HOLD_FOLDER, from: addrs(m.envelope?.from), to: addrs(m.envelope?.to), subject: m.envelope?.subject ?? "", date: (m.envelope?.date ?? m.internalDate) ? new Date(m.envelope?.date ?? m.internalDate!).toISOString() : null, size: m.size ?? 0 });
          } finally { lock.release(); }
          if (truncated) break;
        }
      } catch { failed.push(mb.address); } finally { await c.logout().catch(() => c.close()); }
    }
    hits.sort((x, y) => (y.date ?? "").localeCompare(x.date ?? ""));
    await this.audit.record({ orgId, actorId: user.id, action: "ediscovery.searched", detail: { criteria: { ...b, mailboxIds: undefined }, mailboxes: mbs.map((m) => m.address), hits: hits.length }, ip });
    return { hits, searched: mbs.length, truncated, failed };
  }

  /** The chosen messages as one mbox file (RFC 4155), for review tools and lawyers. */
  async export(user: AuthUser, orgId: string, items: { mailboxId: string; folder: string; uid: number }[], ip: string | null) {
    await this.guard(user, orgId);
    const mbs = new Map((await this.targets(orgId, [...new Set(items.map((i) => i.mailboxId))])).map((m) => [m.id, m.address]));
    const parts: Buffer[] = [];
    let count = 0;
    const byMailbox = new Map<string, Map<string, number[]>>();
    for (const i of items) {
      if (!mbs.has(i.mailboxId)) throw new NotFoundException({ error: "not_found", message: "One of those messages is in a mailbox outside this organisation." });
      const f = byMailbox.get(i.mailboxId) ?? new Map<string, number[]>(); byMailbox.set(i.mailboxId, f);
      f.set(i.folder, [...(f.get(i.folder) ?? []), i.uid]);
    }
    for (const [id, folders] of byMailbox) {
      const c = this.masterImap(mbs.get(id)!);
      await c.connect();
      try {
        for (const [folder, uids] of folders) {
          const lock = await c.getMailboxLock(folder, { readOnly: true }).catch(() => null);
          if (!lock) continue;
          try {
            for await (const m of c.fetch(uids, { uid: true, source: true, envelope: true, internalDate: true }, { uid: true })) {
              if (!m.source) continue;
              const from = addrs(m.envelope?.from)[0] ?? "MAILER-DAEMON";
              const when = new Date(m.internalDate ?? Date.now()).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) ([\d:]+) GMT$/, "$1 $3 $2 $5 $4");
              const body = m.source.toString("binary").replace(/\r\n/g, "\n").replace(/^(>*From )/gm, ">$1");
              parts.push(Buffer.from(`From ${from} ${when}\nX-SampMail-Mailbox: ${mbs.get(id)}\nX-SampMail-Folder: ${folder}\n${body}${body.endsWith("\n") ? "" : "\n"}\n`, "binary"));
              count++;
            }
          } finally { lock.release(); }
        }
      } finally { await c.logout().catch(() => c.close()); }
    }
    await this.audit.record({ orgId, actorId: user.id, action: "ediscovery.exported", detail: { messages: count, mailboxes: [...byMailbox.keys()].map((k) => mbs.get(k)) }, ip });
    return { count, mbox: Buffer.concat(parts) };
  }
}

/** Applies retention rules about once a day per organisation. Safe to run on several servers. */
@Injectable()
export class RetentionWorker implements OnModuleDestroy {
  private log = new Logger("RetentionWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private db: Db, private compliance: ComplianceService, private audit: AuditService) {}

  start(intervalMs = 15 * 60_000) {
    if (!this.compliance.available) return;
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** Runs one organisation that's due (or the given one now). Returns what it deleted. */
  async tick(orgId?: string) {
    if (this.running) return null;
    this.running = true;
    try {
      const p = await this.db.one(
        `UPDATE retention_policies SET claimed_until = now() + interval '1 hour'
          WHERE org_id = (SELECT org_id FROM retention_policies WHERE jsonb_array_length(rules) > 0 AND (claimed_until IS NULL OR claimed_until < now())
                          AND ${orgId ? "org_id = $1" : "(last_run_at IS NULL OR last_run_at < now() - interval '23 hours')"} ORDER BY last_run_at NULLS FIRST LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING org_id, rules`, orgId ? [orgId] : []);
      if (!p) return null;
      const rules = p.rules as RetentionRule[];
      const mbs = (await this.db.query(
        `SELECT m.id, m.address::text, EXISTS (SELECT 1 FROM mailbox_holds h WHERE h.mailbox_id = m.id AND h.released_at IS NULL) AS held
           FROM mailboxes m WHERE m.org_id = $1 AND m.status = 'active' ORDER BY m.address`, [p.org_id])).rows;
      const result = { deleted: 0, mailboxes: 0, skippedOnHold: [] as string[], failed: [] as string[] };
      for (const mb of mbs) {
        if (mb.held) { result.skippedOnHold.push(mb.address); continue; }
        const c = this.compliance.masterImap(mb.address);
        try {
          await c.connect();
          const list = await c.list();
          let n = 0;
          for (const r of rules) for (const folder of foldersFor(list, r.folder)) n += await this.purge(c, folder, r.days);
          result.deleted += n; result.mailboxes++;
        } catch (e) { result.failed.push(mb.address); this.log.warn(`retention ${mb.address}: ${(e as Error).message}`); }
        finally { await c.logout().catch(() => c.close()); }
      }
      await this.db.query("UPDATE retention_policies SET last_run_at = now(), last_result = $2, claimed_until = NULL WHERE org_id = $1", [p.org_id, JSON.stringify(result)]);
      await this.audit.record({ orgId: p.org_id, action: "retention.applied", detail: result });
      return result;
    } finally { this.running = false; }
  }

  private async purge(c: ImapFlow, folder: string, days: number) {
    const lock = await c.getMailboxLock(folder).catch(() => null);
    if (!lock) return 0;
    try {
      if (!(c.mailbox as { exists: number }).exists) return 0;
      const uids = (await c.search({ before: new Date(Date.now() - days * 86_400_000) }, { uid: true })) || [];
      if (uids.length) await c.messageDelete(uids, { uid: true });
      return uids.length;
    } finally { lock.release(); }
  }
}

const SearchBody = z.object({
  mailboxIds: z.array(z.string().uuid()).max(MAX_MAILBOXES).optional(),
  from: z.string().trim().max(200).optional(), to: z.string().trim().max(200).optional(),
  subject: z.string().trim().max(200).optional(), text: z.string().trim().max(200).optional(),
  since: z.string().date().optional(), before: z.string().date().optional(),
  includeDeleted: z.boolean().default(true),
});
type SearchInput = z.infer<typeof SearchBody>;
const ExportBody = z.object({ items: z.array(z.object({ mailboxId: z.string().uuid(), folder: z.string().min(1).max(500), uid: z.number().int().positive() })).min(1).max(MAX_EXPORT) });
const RetentionBody = z.object({ rules: z.array(z.object({ folder: z.enum(["trash", "junk", "sent", "all"]), days: z.number().int().min(1).max(36500) })).max(4) });
const HoldBody = z.object({ mailboxIds: z.array(z.string().uuid()).min(1).max(500), reason: z.string().trim().min(3, "Say why, for the record (a case or matter name).").max(500) });
const uuid = new ParseUUIDPipe();

@Controller("orgs/:orgId/compliance")
export class ComplianceController {
  constructor(private c: ComplianceService) {}
  @Get("retention") retention(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.c.retention(u, o); }
  @Put("retention") setRetention(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(RetentionBody)) b: z.infer<typeof RetentionBody>, @Req() r: Request) { return this.c.setRetention(u, o, b.rules, clientIp(r)); }
  @Get("holds") holds(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.c.holds(u, o); }
  @Post("holds") @HttpCode(201) hold(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(HoldBody)) b: z.infer<typeof HoldBody>, @Req() r: Request) { return this.c.hold(u, o, b, clientIp(r)); }
  @Post("holds/:id/release") @HttpCode(200) release(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.c.release(u, o, id, clientIp(r)); }
  @Post("search") @HttpCode(200) search(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(SearchBody)) b: SearchInput, @Req() r: Request) { return this.c.search(u, o, b, clientIp(r)); }
  @Post("export") @HttpCode(200)
  async export(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(ExportBody)) b: z.infer<typeof ExportBody>, @Req() r: Request, @Res() res: Response) {
    const out = await this.c.export(u, o, b.items, clientIp(r));
    res.setHeader("content-type", "application/mbox");
    res.setHeader("content-disposition", `attachment; filename="ediscovery-${new Date().toISOString().slice(0, 10)}.mbox"`);
    res.setHeader("x-message-count", String(out.count));
    res.end(out.mbox);
  }
}
