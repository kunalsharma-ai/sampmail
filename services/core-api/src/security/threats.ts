import {
  BadRequestException, Body, Controller, Get, Headers, HttpCode, Inject, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe, Post, Put,
  Query, Req, Res, ServiceUnavailableException, UnauthorizedException, type OnModuleDestroy,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { Worker } from "node:worker_threads";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { sha256 } from "../crypto/tokens.js";
import { DNS_RESOLVER } from "../domains/domains.service.js";
import type { DnsResolver } from "../domains/dns-checker.js";
import { WebmailService } from "../webmail/webmail.js";
import { OrgKeys } from "./keys.js";
import { matchImpersonation, matchLookalike, permutations, registrable, type Person } from "./lookalike.js";
import { flatten } from "./inspect.js";
import { editHeaders } from "./headers.js";
import type { ScanResult } from "./scan-worker.js";
import { stampFor, THREAT_HEADER } from "./stamp.js";

export type Action = "off" | "warn" | "quarantine";
export type Kind = "lookalike" | "impersonation" | "spoof" | "attachment";
export interface Reason { kind: Kind; severity: "high" | "medium"; detail: string; file?: string; code?: string }
export interface Verdict { action: "deliver" | "warn" | "quarantine"; kinds: Kind[]; score: number; reasons: Reason[] }

const RANK = { deliver: 0, warn: 1, quarantine: 2 } as const;
const SCAN_TIMEOUT_MS = 20_000, MAX_WORKERS = 4;

/** Runs the parse-and-inspect step in a fresh worker thread with a memory cap and a time limit. */
export class Scanner {
  private running = 0;
  private queue: (() => void)[] = [];
  async scan(raw: Buffer): Promise<ScanResult> {
    if (this.running >= MAX_WORKERS) await new Promise<void>((r) => this.queue.push(r));
    this.running++;
    const w = new Worker(new URL("./scan-worker.js", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 64, stackSizeMb: 8 } });
    try {
      return await new Promise<ScanResult>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout")), SCAN_TIMEOUT_MS);
        w.once("message", (m: { ok: boolean; result?: ScanResult; error?: string }) => { clearTimeout(t); if (m.ok) resolve(m.result!); else reject(new Error(m.error)); });
        w.once("error", (e) => { clearTimeout(t); reject(e); });
        w.once("exit", (code) => { clearTimeout(t); reject(new Error(`worker stopped (${code})`)); });
        w.postMessage(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      });
    } finally {
      void w.terminate();
      this.running--;
      this.queue.shift()?.();
    }
  }
}

/** From Authentication-Results (added by Rspamd on this server): did DMARC fail for this From domain? */
export function dmarcFailed(authResults: string | null, fromDomain: string): boolean {
  if (!authResults) return false;
  const m = /\bdmarc=(\w+)(?:[^;]*?header\.from=([^\s;]+))?/i.exec(authResults);
  return !!m && /^(fail|reject|quarantine)$/i.test(m[1]) && (!m[2] || m[2].toLowerCase() === fromDomain.toLowerCase());
}

interface Settings { lookalike_action: Action; impersonation_action: Action; attachment_action: Action; vips: Person[]; protected_domains: string[]; trusted_senders: string[]; quarantine_days: number }
const DEFAULTS: Settings = { lookalike_action: "quarantine", impersonation_action: "warn", attachment_action: "quarantine", vips: [], protected_domains: [], trusted_senders: [], quarantine_days: 30 };

/** Decides what to do with one message, from what the worker found. Pure apart from its inputs. */
export function judge(s: ScanResult | null, scanError: string | null, ctx: { settings: Settings; ownDomains: string[]; people: Person[] }): Verdict {
  const reasons: Reason[] = [];
  const st = ctx.settings;
  const acts: Record<Kind, Action> = { lookalike: st.lookalike_action, spoof: st.lookalike_action, impersonation: st.impersonation_action, attachment: st.attachment_action };
  if (!s) {
    // A message the worker couldn't finish (too complex, or built to crash parsers) is held when attachments are checked.
    reasons.push({ kind: "attachment", severity: "high", code: "scan_failed", detail: `The message couldn't be checked completely (${scanError}), so it was held to be safe.` });
  } else {
    const from = s.fromAddress, fromDomain = from.split("@")[1] ?? "";
    const trusted = st.trusted_senders.some((t) => (t.includes("@") ? t.toLowerCase() === from : registrable(fromDomain) === registrable(t)));
    if (!trusted) {
      const protectedDomains = [...ctx.ownDomains, ...st.protected_domains];
      const lk = fromDomain ? matchLookalike(fromDomain, protectedDomains) : null;
      if (lk) reasons.push({ kind: "lookalike", severity: "high", code: lk.technique, detail: lk.explanation });
      for (const r of s.replyTo) {
        const d = r.split("@")[1] ?? "";
        const m = d && d !== fromDomain ? matchLookalike(d, protectedDomains) : null;
        if (m) { reasons.push({ kind: "lookalike", severity: "high", code: `reply_to_${m.technique}`, detail: `Replies would go to ${r}: ${m.explanation}` }); break; }
      }
      if (fromDomain && ctx.ownDomains.some((d) => registrable(d) === registrable(fromDomain)) && dmarcFailed(s.authResults, fromDomain))
        reasons.push({ kind: "spoof", severity: "high", code: "dmarc_fail", detail: `The message claims to be from ${from}, your own domain, but failed the DMARC check: it was sent from somewhere else.` });
      const imp = matchImpersonation(s.fromName, from, [...st.vips, ...ctx.people], ctx.ownDomains);
      if (imp) reasons.push({ kind: "impersonation", severity: imp.score >= 80 ? "high" : "medium", code: "display_name", detail: imp.explanation });
    }
    // Attachments are checked even from trusted senders: their mailboxes get broken into too.
    for (const a of s.attachments) for (const f of flatten(a)) reasons.push({ kind: "attachment", severity: f.severity, code: f.code, detail: f.detail, file: f.file });
  }
  let action: Verdict["action"] = "deliver";
  const kinds = new Set<Kind>();
  for (const r of reasons) {
    const a = acts[r.kind];
    if (a === "off") continue;
    kinds.add(r.kind);
    const want: Verdict["action"] = a === "quarantine" && r.severity === "high" ? "quarantine" : "warn";
    if (RANK[want] > RANK[action]) action = want;
  }
  const counted = reasons.filter((r) => acts[r.kind] !== "off");
  const score = Math.min(100, counted.reduce((n, r) => n + (r.severity === "high" ? 60 : 25), 0));
  return { action, kinds: [...kinds], score, reasons: counted };
}

@Injectable()
export class ThreatService {
  private log = new Logger("Threats");
  readonly scanner = new Scanner();
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private access: AccessService, private audit: AuditService, private keys: OrgKeys,
    private wm: WebmailService, @Inject(DNS_RESOLVER) private dns: DnsResolver) {}

  async settingsOf(orgId: string): Promise<Settings> {
    const r = await this.db.one("SELECT lookalike_action, impersonation_action, attachment_action, vips, protected_domains, trusted_senders, quarantine_days FROM threat_settings WHERE org_id = $1", [orgId]);
    return r ? { ...r } : { ...DEFAULTS };
  }
  private async context(orgId: string) {
    const settings = await this.settingsOf(orgId);
    const ownDomains = (await this.db.query("SELECT name::text FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL", [orgId])).rows.map((r) => r.name as string);
    // Colleagues' names, from mailboxes: two-part names only (matchImpersonation ignores single names).
    const people = (await this.db.query("SELECT name, array_agg(address::text) AS addresses FROM mailboxes WHERE org_id = $1 AND name LIKE '% %' GROUP BY name LIMIT 5000", [orgId])).rows as Person[];
    return { settings, ownDomains, people };
  }

  /**
   * Checks one incoming message for a mailbox and returns what to deliver: the message (stamped, and tagged in the
   * subject when it carries a warning), or in its place a notice that it was quarantined.
   */
  async scan(rcpt: string, raw: Buffer): Promise<{ action: Verdict["action"]; message: Buffer; eventId: string | null }> {
    // Senders can't pass off their own stamp: ours is signed, and any copy they add is removed.
    const cleaned = editHeaders(raw, { remove: [THREAT_HEADER] });
    // user+tag@domain is delivered to user@domain.
    const mb = await this.db.one("SELECT id, org_id, address::text FROM mailboxes WHERE address = $1 OR address = regexp_replace($1, '\\+[^@]*@', '@') ORDER BY address = $1 DESC LIMIT 1", [rcpt.toLowerCase()]);
    if (!mb) return { action: "deliver", message: cleaned, eventId: null };
    let parsed: ScanResult | null = null, err: string | null = null;
    try { parsed = await this.scanner.scan(raw); } catch (e) { err = (e as Error).message; this.log.warn(`scan for ${rcpt} failed: ${err}`); }
    const ctx = await this.context(mb.org_id);
    const v = judge(parsed, err, ctx);
    if (v.action === "deliver") return { action: "deliver", message: cleaned, eventId: null };

    const fromAddress = parsed?.fromAddress || "(unknown sender)", subject = parsed?.subject ?? "";
    let action = v.action, quarantineId: string | null = null;
    if (action === "quarantine") {
      try {
        const content = await this.keys.encrypt(mb.org_id, raw, "quarantine");
        quarantineId = (await this.db.one(
          `INSERT INTO quarantine (org_id, mailbox_id, recipient, from_address, subject, reasons, size, content, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(days => $9)) RETURNING id`,
          [mb.org_id, mb.id, mb.address, fromAddress, subject.slice(0, 500), JSON.stringify(v.reasons), raw.length, content, ctx.settings.quarantine_days]))!.id;
      } catch (e) {
        // The key service is down (customer-held keys): the message can't be stored safely, so it's delivered with the warning instead.
        this.log.error(`quarantine for ${rcpt} not stored: ${(e as Error).message}`);
        action = "warn";
        v.reasons.push({ kind: v.kinds[0] ?? "attachment", severity: "medium", code: "not_held", detail: "This message should have been held, but the organisation's encryption key couldn't be reached, so it was delivered with this warning instead." });
      }
    }
    const eventId = (await this.db.one(
      `INSERT INTO threat_events (org_id, mailbox_id, recipient, from_address, from_name, subject, message_id, kinds, action, score, reasons, quarantine_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [mb.org_id, mb.id, mb.address, fromAddress, parsed?.fromName?.slice(0, 300) ?? null, subject.slice(0, 500), parsed?.messageId ?? null, v.kinds, action, v.score, JSON.stringify(v.reasons), quarantineId]))!.id as string;
    const stamp = stampFor(this.config.secretKey, eventId, action);

    if (action === "warn") {
      const tag = v.kinds.includes("attachment") ? "[Caution: risky attachment]" : v.kinds.includes("impersonation") ? "[Caution: outside sender]" : "[Caution: lookalike sender]";
      return { action, eventId, message: editHeaders(cleaned, { add: [[THREAT_HEADER, stamp]], subjectTag: tag }) };
    }
    return { action, eventId, message: await this.notice(mb.address, fromAddress, subject, v.reasons, stamp, quarantineId!) };
  }

  private async notice(rcpt: string, from: string, subject: string, reasons: Reason[], stamp: string, quarantineId: string): Promise<Buffer> {
    const domain = rcpt.split("@")[1];
    const lines = reasons.slice(0, 8).map((r) => `• ${r.file ? `${r.file}: ` : ""}${r.detail}`);
    const text = [
      `A message to you was held because it looks dangerous.`, ``, `From: ${from}`, `Subject: ${subject || "(no subject)"}`, ``, `Why it was held:`, ...lines, ``,
      `If you were expecting it, ask your administrator to check it and release it to your inbox (quote reference ${quarantineId.slice(0, 8)}).`,
      `You can also ask for it from your webmail's Security tab. Don't contact the sender using details from the held message.`,
    ].join("\n");
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
    const html = `<div style="font-family:system-ui,sans-serif;max-width:560px"><h2 style="color:#c2185b;margin:0 0 8px">A message to you was held</h2><p>It looks dangerous, so SampMail kept it away from your inbox.</p>
<table style="font-size:14px"><tr><td style="color:#666;padding-right:8px">From</td><td>${esc(from)}</td></tr><tr><td style="color:#666;padding-right:8px">Subject</td><td>${esc(subject || "(no subject)")}</td></tr></table>
<p style="margin-bottom:4px"><b>Why it was held</b></p><ul>${reasons.slice(0, 8).map((r) => `<li>${r.file ? `<b>${esc(r.file)}</b>: ` : ""}${esc(r.detail)}</li>`).join("")}</ul>
<p>If you were expecting it, ask your administrator to check and release it (reference <code>${quarantineId.slice(0, 8)}</code>), or ask from your webmail's Security tab.</p></div>`;
    const mail = new MailComposer({
      from: { name: "SampMail Security", address: `postmaster@${domain}` }, to: rcpt, subject: `Held for your safety: ${subject || "(no subject)"}`.slice(0, 250), text, html,
      headers: { [THREAT_HEADER]: stamp, "X-SampMail-Quarantine-Id": quarantineId, "Auto-Submitted": "auto-generated" },
    });
    return mail.compile().build();
  }

  // ---- Organisation admin ----
  async settings(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const s = await this.settingsOf(orgId);
    const own = (await this.db.query("SELECT name::text FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL ORDER BY name", [orgId])).rows.map((r) => r.name);
    return { lookalikeAction: s.lookalike_action, impersonationAction: s.impersonation_action, attachmentAction: s.attachment_action, vips: s.vips, protectedDomains: s.protected_domains, trustedSenders: s.trusted_senders, quarantineDays: s.quarantine_days, ownDomains: own, releaseAvailable: !!this.config.webmail?.master };
  }
  async saveSettings(user: AuthUser, orgId: string, b: SettingsInput, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageThreats);
    await this.db.query(
      `INSERT INTO threat_settings (org_id, lookalike_action, impersonation_action, attachment_action, vips, protected_domains, trusted_senders, quarantine_days, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (org_id) DO UPDATE SET lookalike_action = EXCLUDED.lookalike_action, impersonation_action = EXCLUDED.impersonation_action, attachment_action = EXCLUDED.attachment_action,
         vips = EXCLUDED.vips, protected_domains = EXCLUDED.protected_domains, trusted_senders = EXCLUDED.trusted_senders, quarantine_days = EXCLUDED.quarantine_days, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [orgId, b.lookalikeAction, b.impersonationAction, b.attachmentAction, JSON.stringify(b.vips), b.protectedDomains, b.trustedSenders, b.quarantineDays, user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "threats.settings_updated", detail: { ...b, vips: b.vips.map((v) => v.name) }, ip });
    return this.settings(user, orgId);
  }

  /** Try the identity firewall on a sender without sending mail: "what would happen to mail from this name and address?" */
  async check(user: AuthUser, orgId: string, b: { fromName: string; fromAddress: string; replyTo?: string | null }) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const ctx = await this.context(orgId);
    return judge({ fromAddress: b.fromAddress.toLowerCase(), fromName: b.fromName, replyTo: b.replyTo ? [b.replyTo.toLowerCase()] : [], subject: "", messageId: null, authResults: null, attachments: [] }, null, ctx);
  }

  async events(user: AuthUser, orgId: string, q: { kind?: Kind; limit: number; before?: string }) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const rows = (await this.db.query(
      `SELECT id, recipient::text, from_address, from_name, subject, kinds, action, score, reasons, quarantine_id, created_at FROM threat_events
        WHERE org_id = $1 AND ($2::text IS NULL OR $2 = ANY(kinds)) AND ($3::timestamptz IS NULL OR created_at < $3) ORDER BY created_at DESC LIMIT $4`,
      [orgId, q.kind ?? null, q.before ?? null, q.limit])).rows;
    return rows.map((r) => ({ id: r.id, recipient: r.recipient, fromAddress: r.from_address, fromName: r.from_name, subject: r.subject, kinds: r.kinds, action: r.action, score: r.score, reasons: r.reasons, quarantineId: r.quarantine_id, at: r.created_at }));
  }

  async summary(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const k = (await this.db.query(
      `SELECT k AS kind, count(*)::int AS n, count(*) FILTER (WHERE action = 'quarantine')::int AS held FROM threat_events, unnest(kinds) k
        WHERE org_id = $1 AND created_at > now() - interval '30 days' GROUP BY k`, [orgId])).rows;
    const q = (await this.db.one(
      `SELECT count(*) FILTER (WHERE status = 'held')::int AS held, count(*) FILTER (WHERE status = 'held' AND release_requested_at IS NOT NULL)::int AS requested FROM quarantine WHERE org_id = $1`, [orgId]))!;
    const l = (await this.db.one("SELECT count(*) FILTER (WHERE NOT dismissed)::int AS open FROM lookalike_domains WHERE org_id = $1", [orgId]))!;
    return { last30Days: Object.fromEntries(k.map((r) => [r.kind, { total: r.n, held: r.held }])), quarantineHeld: q.held, releaseRequests: q.requested, lookalikeDomains: l.open };
  }

  // ---- Quarantine ----
  private qrow = (r: any) => ({ id: r.id, recipient: r.recipient, fromAddress: r.from_address, subject: r.subject, reasons: r.reasons, size: r.size, status: r.status, releaseRequestedAt: r.release_requested_at, decidedBy: r.decided_by_email ?? null, decidedAt: r.decided_at, expiresAt: r.expires_at, at: r.created_at });

  async quarantine(user: AuthUser, orgId: string, status: string) {
    await this.access.require(user, orgId, CAN.manageThreats);
    return (await this.db.query(
      `SELECT q.*, q.recipient::text, u.email AS decided_by_email FROM quarantine q LEFT JOIN users u ON u.id = q.decided_by
        WHERE q.org_id = $1 AND ($2 = 'all' OR q.status = $2) ORDER BY q.release_requested_at IS NULL, q.created_at DESC LIMIT 300`, [orgId, status])).rows.map(this.qrow);
  }

  /** A held message's headers and plain text, for deciding whether to release it. Links and attachments are not opened. */
  async preview(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const r = await this.db.one("SELECT org_id, content, status FROM quarantine WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!r?.content) throw new NotFoundException({ error: "not_found", message: "That held message doesn't exist or was already removed." });
    const raw = await this.keys.decrypt(orgId, r.content, "quarantine");
    const { simpleParser } = await import("mailparser");
    const p = await simpleParser(raw, { skipHtmlToText: false, skipImageLinks: true });
    await this.audit.record({ orgId, actorId: user.id, action: "quarantine.previewed", target: id, ip });
    const head = raw.toString("latin1").split(/\r?\n\r?\n/)[0].slice(0, 20_000);
    return { headers: head, text: (p.text ?? "").slice(0, 20_000), attachments: (p.attachments ?? []).map((a) => ({ filename: a.filename ?? "(no name)", contentType: a.contentType, size: a.size })) };
  }

  async release(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const m = this.config.webmail?.master;
    if (!m) throw new ServiceUnavailableException({ error: "master_unavailable", message: "Background mailbox access (a Dovecot master user) isn't set up on this server, so held mail can't be put into mailboxes." });
    const r = await this.db.one("SELECT id, recipient::text, content, status FROM quarantine WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!r || r.status !== "held" || !r.content) throw new NotFoundException({ error: "not_found", message: "That message isn't held any more." });
    const raw = await this.keys.decrypt(orgId, r.content, "quarantine");
    const ev = await this.db.one("SELECT id FROM threat_events WHERE quarantine_id = $1", [id]);
    const stamp = ev ? stampFor(this.config.secretKey, ev.id, "released") : null;
    const msg = editHeaders(raw, { remove: [THREAT_HEADER], add: stamp ? [[THREAT_HEADER, stamp]] : [] });
    const c = this.wm.imap(`${r.recipient}${m.separator}${m.user}`, m.password);
    try { await c.connect(); await c.append("INBOX", msg, [], new Date()); }
    catch (e) { throw new ServiceUnavailableException({ error: "imap_unavailable", message: `Couldn't put it into ${r.recipient}'s inbox: ${(e as Error).message}` }); }
    finally { await c.logout().catch(() => c.close()); }
    await this.db.query("UPDATE quarantine SET status = 'released', content = NULL, decided_by = $2, decided_at = now() WHERE id = $1", [id, user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "quarantine.released", target: r.recipient, detail: { id }, ip });
    return { ok: true, deliveredTo: r.recipient };
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const r = await this.db.one("UPDATE quarantine SET status = 'deleted', content = NULL, decided_by = $3, decided_at = now() WHERE id = $1 AND org_id = $2 AND status = 'held' RETURNING recipient::text", [id, orgId, user.id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That message isn't held any more." });
    await this.audit.record({ orgId, actorId: user.id, action: "quarantine.deleted", target: r.recipient, detail: { id }, ip });
    return { ok: true };
  }

  // ---- Mailbox owners (webmail) ----
  async mine(address: string) {
    return (await this.db.query(
      `SELECT q.*, q.recipient::text, NULL AS decided_by_email FROM quarantine q JOIN mailboxes m ON m.id = q.mailbox_id WHERE m.address = $1 ORDER BY q.created_at DESC LIMIT 100`, [address])).rows.map(this.qrow);
  }
  async requestRelease(address: string, id: string) {
    const r = await this.db.one(
      `UPDATE quarantine q SET release_requested_at = now() FROM mailboxes m WHERE q.id = $1 AND m.id = q.mailbox_id AND m.address = $2 AND q.status = 'held' RETURNING q.org_id`, [id, address]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That message isn't held any more." });
    await this.audit.record({ orgId: r.org_id, action: "quarantine.release_requested", target: address, detail: { id } });
    return { ok: true };
  }
  // ---- Lookalike watch ----
  async lookalikes(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const scan = await this.db.one("SELECT last_run_at, checked FROM lookalike_scans WHERE org_id = $1", [orgId]);
    const rows = (await this.db.query("SELECT domain::text, lookalike::text, technique, has_mx, addresses, first_seen, last_seen, dismissed FROM lookalike_domains WHERE org_id = $1 ORDER BY dismissed, has_mx DESC, first_seen DESC", [orgId])).rows;
    return { lastRunAt: scan?.last_run_at ?? null, checked: scan?.checked ?? 0, domains: rows.map((r) => ({ domain: r.domain, lookalike: r.lookalike, technique: r.technique, hasMx: r.has_mx, addresses: r.addresses, firstSeen: r.first_seen, lastSeen: r.last_seen, dismissed: r.dismissed })) };
  }
  async dismiss(user: AuthUser, orgId: string, lookalike: string, dismissed: boolean, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageThreats);
    const r = await this.db.query("UPDATE lookalike_domains SET dismissed = $3 WHERE org_id = $1 AND lookalike = $2", [orgId, lookalike, dismissed]);
    if (!r.rowCount) throw new NotFoundException({ error: "not_found", message: "That domain isn't on the list." });
    await this.audit.record({ orgId, actorId: user.id, action: dismissed ? "lookalike.dismissed" : "lookalike.restored", target: lookalike, ip });
    return { ok: true };
  }
  async runWatchNow(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageThreats);
    await this.watch(orgId);
    return this.lookalikes(user, orgId);
  }

  /** Looks up likely lookalikes of every verified domain (and protected partner domain) in DNS; records the registered ones. */
  async watch(orgId: string) {
    const s = await this.settingsOf(orgId);
    const own = (await this.db.query("SELECT name::text FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL", [orgId])).rows.map((r) => r.name as string);
    const targets = [...new Set([...own, ...s.protected_domains].map(registrable))];
    let checked = 0;
    for (const d of targets) {
      const cands = permutations(d, 300);
      for (let i = 0; i < cands.length; i += 15) {
        await Promise.all(cands.slice(i, i + 15).map(async (c) => {
          checked++;
          const [mx, a] = await Promise.all([this.dns.resolveMx(c.domain).catch(() => []), (this.dns.resolve4?.(c.domain) ?? Promise.resolve([] as string[])).catch(() => [] as string[])]);
          if (!mx.length && !a.length) return;
          await this.db.query(
            `INSERT INTO lookalike_domains (org_id, domain, lookalike, technique, has_mx, addresses) VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (org_id, lookalike) DO UPDATE SET has_mx = EXCLUDED.has_mx, addresses = EXCLUDED.addresses, last_seen = now()`,
            [orgId, d, c.domain, c.technique, mx.length > 0, [...mx.map((m) => `MX ${m.exchange}`), ...a.map((x) => `A ${x}`)].slice(0, 10)]);
        }));
      }
    }
    await this.db.query(
      `INSERT INTO lookalike_scans (org_id, last_run_at, checked) VALUES ($1, now(), $2) ON CONFLICT (org_id) DO UPDATE SET last_run_at = now(), checked = EXCLUDED.checked, claimed_until = NULL`, [orgId, checked]);
    return checked;
  }
}

/** Daily lookalike watch per organisation, and removal of held mail past its keep time. Safe on several servers. */
@Injectable()
export class ThreatWorker implements OnModuleDestroy {
  private log = new Logger("ThreatWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private db: Db, private threats: ThreatService) {}
  start(intervalMs = 10 * 60_000) { this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.db.query("UPDATE quarantine SET status = 'expired', content = NULL WHERE status = 'held' AND expires_at < now()");
      const o = await this.db.one(
        `INSERT INTO lookalike_scans (org_id, claimed_until)
           SELECT d.org_id, now() + interval '1 hour' FROM domains d LEFT JOIN lookalike_scans s ON s.org_id = d.org_id
            WHERE d.verified_at IS NOT NULL AND (s.org_id IS NULL OR ((s.last_run_at IS NULL OR s.last_run_at < now() - interval '23 hours') AND (s.claimed_until IS NULL OR s.claimed_until < now())))
            ORDER BY s.last_run_at NULLS FIRST LIMIT 1
         ON CONFLICT (org_id) DO UPDATE SET claimed_until = EXCLUDED.claimed_until RETURNING org_id`);
      if (o) await this.threats.watch(o.org_id);
    } finally { this.running = false; }
  }
}

const ActionE = z.enum(["off", "warn", "quarantine"]);
const DomainE = z.string().trim().toLowerCase().regex(/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Enter a domain like example.com.");
const SettingsBody = z.object({
  lookalikeAction: ActionE, impersonationAction: ActionE, attachmentAction: ActionE,
  vips: z.array(z.object({ name: z.string().trim().min(3).max(120).refine((n) => n.split(/\s+/).length >= 2, "Give at least a first and last name."), addresses: z.array(z.string().trim().toLowerCase().email()).max(10) })).max(200),
  protectedDomains: z.array(DomainE).max(100),
  trustedSenders: z.array(z.string().trim().toLowerCase().refine((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) || DomainE.safeParse(s).success, "Enter an email address or a domain.")).max(500),
  quarantineDays: z.number().int().min(1).max(365),
});
type SettingsInput = z.infer<typeof SettingsBody>;
const CheckBody = z.object({ fromName: z.string().max(200).default(""), fromAddress: z.string().trim().email(), replyTo: z.string().trim().email().optional().nullable() });
const EventsQuery = z.object({ kind: z.enum(["lookalike", "impersonation", "spoof", "attachment"]).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().datetime().optional() });
const uuid = new ParseUUIDPipe();

@Controller("orgs/:orgId/security")
export class ThreatsController {
  constructor(private t: ThreatService) {}
  @Get("threats/settings") settings(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.t.settings(u, o); }
  @Put("threats/settings") save(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(SettingsBody)) b: SettingsInput, @Req() r: Request) { return this.t.saveSettings(u, o, b, clientIp(r)); }
  @Post("threats/check") @HttpCode(200) check(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(CheckBody)) b: z.infer<typeof CheckBody>) { return this.t.check(u, o, b); }
  @Get("threats/events") events(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Query(new Zod(EventsQuery)) q: z.infer<typeof EventsQuery>) { return this.t.events(u, o, q); }
  @Get("threats/summary") summary(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.t.summary(u, o); }
  @Get("quarantine") quarantine(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Query("status") s?: string) { return this.t.quarantine(u, o, ["held", "released", "deleted", "expired", "all"].includes(s ?? "") ? s! : "held"); }
  @Get("quarantine/:id") preview(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.t.preview(u, o, id, clientIp(r)); }
  @Post("quarantine/:id/release") @HttpCode(200) release(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.t.release(u, o, id, clientIp(r)); }
  @Post("quarantine/:id/delete") @HttpCode(200) remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.t.remove(u, o, id, clientIp(r)); }
  @Get("lookalikes") lookalikes(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.t.lookalikes(u, o); }
  @Post("lookalikes/run") @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.t.runWatchNow(u, o); }
  @Post("lookalikes/:domain/dismiss") @HttpCode(200) dismiss(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("domain") d: string, @Body() b: { dismissed?: boolean }, @Req() r: Request) { return this.t.dismiss(u, o, d.toLowerCase(), b?.dismissed !== false, clientIp(r)); }
}

/** Mailbox owners: their own held mail (webmail session). */
@Controller("webmail/quarantine")
export class WebmailQuarantineController {
  constructor(private t: ThreatService, private wm: WebmailService) {}
  @Public() @Get() async mine(@Headers("x-webmail-session") h: string | undefined) { return this.t.mine((await this.wm.session(h)).address); }
  @Public() @Post(":id/request") @HttpCode(200) async request(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string) { return this.t.requestRelease((await this.wm.session(h)).address, id); }
}

/**
 * The mail server's delivery step (Dovecot Sieve filter, see docs/infrastructure/threat-protection.md) posts each
 * incoming message here and delivers whatever comes back.
 */
@Controller("relay")
export class RelayScanController {
  private tokenHash: Buffer | null;
  constructor(private t: ThreatService, @Inject(CONFIG) config: Config) { this.tokenHash = config.relayInboundToken ? sha256(config.relayInboundToken) : null; }
  @Public() @Post("scan") @HttpCode(200)
  async scan(@Headers("authorization") auth: string | undefined, @Query("rcpt") rcpt: string | undefined, @Req() req: Request, @Res() res: Response) {
    const given = /^Bearer (\S+)$/.exec(auth ?? "")?.[1];
    if (!this.tokenHash || !given || !timingSafeEqual(sha256(given), this.tokenHash)) throw new UnauthorizedException({ error: "unauthenticated", message: "Relay token missing or wrong." });
    if (!rcpt || !/^[^@\s]+@[^@\s]+$/.test(rcpt)) throw new BadRequestException({ error: "invalid_request", message: "Give the recipient mailbox as ?rcpt=." });
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new BadRequestException({ error: "invalid_request", message: "Send the raw message with Content-Type: message/rfc822." });
    const out = await this.t.scan(rcpt, req.body);
    res.setHeader("content-type", "message/rfc822");
    res.setHeader("x-sampmail-action", out.action);
    res.end(out.message);
  }
}
