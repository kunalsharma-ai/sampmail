import {
  BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Injectable, Logger, Param, ParseUUIDPipe, Post, Put, Req,
  type OnModuleDestroy,
} from "@nestjs/common";
import type { Request } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { Db, type Queryable } from "../db/db.service.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { heartbeat } from "../common/metrics.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { verifyPassword } from "../crypto/password.js";

/** SHA-256 of the lower-cased address: proves which person a request was about without keeping the address. */
export const subjectHash = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
/** What an erased recipient becomes in kept delivery records (per organisation, so it can't be linked across them). */
export const erasedAddress = (orgId: string, email: string) => `erased-${createHash("sha256").update(`${orgId}:${email.trim().toLowerCase()}`).digest("hex").slice(0, 16)}@erased.invalid`;

const MAX_EXPORT_MESSAGES = 5000;
const Email = z.string().trim().toLowerCase().email("Enter the person's email address.").max(254);
const RetentionBody = z.object({
  messageBodyDays: z.number().int().min(1, "Keep message content at least 1 day.").max(3650),
  messageRecordDays: z.number().int().min(30, "Delivery records are kept at least 30 days, to handle bounces and complaints.").max(3650),
}).refine((b) => b.messageRecordDays >= b.messageBodyDays, { message: "Records must be kept at least as long as message content.", path: ["messageRecordDays"] });
const PersonBody = z.object({ email: Email });
const EraseBody = z.object({ email: Email, confirm: z.literal("ERASE", { error: "Type ERASE to confirm." }) });
const DeleteAccountBody = z.object({ confirmEmail: z.string().trim().toLowerCase(), password: z.string().max(1024).optional() });

@Injectable()
export class PrivacyService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService) {}

  /** Exports and erasures cover everyone's data in the organisation, so they need the permission and a second sign-in step. */
  private async guard(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageCompliance);
    if (!user.totpEnabled && user.ssoMfaOrgId !== orgId)
      throw new ForbiddenException({ error: "mfa_required", message: "Turn on two-step sign-in (MFA) for your account first. Exporting or erasing someone's data needs it." });
  }

  // ---- Organisation settings and request log ----
  async settings(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageCompliance);
    const o = await this.db.one("SELECT message_body_days, message_record_days FROM organisations WHERE id = $1", [orgId]);
    const requests = (await this.db.query(
      `SELECT p.id, p.kind, p.subject_hash, p.summary, p.created_at, u.email AS requested_by
         FROM privacy_requests p LEFT JOIN users u ON u.id = p.requested_by WHERE p.org_id = $1 ORDER BY p.created_at DESC LIMIT 100`, [orgId])).rows;
    return { messageBodyDays: o!.message_body_days, messageRecordDays: o!.message_record_days, requests };
  }

  async setRetention(user: AuthUser, orgId: string, b: z.infer<typeof RetentionBody>, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCompliance);
    await this.db.tx(async (c) => {
      await c.query("UPDATE organisations SET message_body_days = $2, message_record_days = $3 WHERE id = $1", [orgId, b.messageBodyDays, b.messageRecordDays]);
      await this.audit.record({ orgId, actorId: user.id, action: "privacy.retention_changed", detail: { ...b }, ip }, c);
    });
    return this.settings(user, orgId);
  }

  // ---- One person's data in an organisation (data subject access and erasure) ----
  private async personData(q: Queryable, orgId: string, email: string) {
    const contact = (await q.query("SELECT id, email, name, attributes, timezone, created_at FROM contacts WHERE org_id = $1 AND email = $2", [orgId, email])).rows[0] ?? null;
    const lists = contact ? (await q.query(
      `SELECT l.name AS list, m.status, m.source, m.added_at, m.unsubscribed_at FROM list_members m JOIN contact_lists l ON l.id = m.list_id
        WHERE m.contact_id = $1 ORDER BY m.added_at`, [contact.id])).rows : [];
    const messages = (await q.query(
      `SELECT m.id, m.created_at, m.status, m.subject, m.template_slug, md.slug AS module, c.name AS campaign, m.html, m.text_body, m.relay_response,
              coalesce((SELECT json_agg(json_build_object('type', e.type, 'detail', e.detail, 'at', e.at) ORDER BY e.id) FROM message_events e WHERE e.message_id = m.id), '[]') AS events
         FROM messages m LEFT JOIN mail_modules md ON md.id = m.module_id LEFT JOIN campaigns c ON c.id = m.campaign_id
        WHERE m.org_id = $1 AND m.to_email = $2 ORDER BY m.created_at DESC LIMIT ${MAX_EXPORT_MESSAGES + 1}`, [orgId, email])).rows;
    const conversations = (await q.query(
      `SELECT c.id, c.subject, c.status, c.created_at, i.name AS inbox,
              coalesce((SELECT json_agg(json_build_object('kind', x.kind, 'from', x.from_email, 'to', x.to_email, 'subject', x.subject, 'text', x.text_body, 'at', x.created_at) ORDER BY x.created_at)
                          FROM conversation_messages x WHERE x.conversation_id = c.id AND x.kind <> 'note'), '[]') AS messages
         FROM conversations c JOIN shared_inboxes i ON i.id = c.inbox_id WHERE c.org_id = $1 AND c.customer_email = $2 ORDER BY c.created_at`, [orgId, email])).rows;
    const automations = (await q.query(
      `SELECT a.name AS automation, r.status, r.data, r.created_at FROM automation_runs r JOIN automations a ON a.id = r.automation_id
        WHERE r.org_id = $1 AND r.email = $2 ORDER BY r.created_at`, [orgId, email])).rows;
    const suppression = (await q.query("SELECT reason, created_at FROM suppressions WHERE org_id = $1 AND email = $2", [orgId, email])).rows[0] ?? null;
    return { contact, lists, messages, conversations, automations, suppression };
  }

  async exportPerson(user: AuthUser, orgId: string, email: string, ip: string | null) {
    await this.guard(user, orgId);
    const d = await this.personData(this.db.pool, orgId, email);
    const truncated = d.messages.length > MAX_EXPORT_MESSAGES;
    if (truncated) d.messages.length = MAX_EXPORT_MESSAGES;
    const summary = { contact: !!d.contact, lists: d.lists.length, messages: d.messages.length, conversations: d.conversations.length, automations: d.automations.length, truncated };
    await this.db.tx(async (c) => {
      await c.query("INSERT INTO privacy_requests (org_id, kind, subject_hash, requested_by, summary) VALUES ($1, 'export', $2, $3, $4)", [orgId, subjectHash(email), user.id, summary]);
      await this.audit.record({ orgId, actorId: user.id, action: "privacy.exported", target: subjectHash(email).slice(0, 16), detail: summary, ip }, c);
    });
    return { email, exportedAt: new Date().toISOString(), note: truncated ? `Only the newest ${MAX_EXPORT_MESSAGES} messages are included.` : null, ...d };
  }

  /**
   * Erases one person from the organisation: their contact (and list memberships), automation runs and opt-outs, and
   * shared-inbox conversations are deleted; sent-mail records stay for delivery statistics but lose the address,
   * subject and content. The address goes on the suppression list (reason "erasure") so nothing is sent to it again,
   * which is the one thing kept: it's needed to honour the request. Mail in people's own mailboxes is theirs to delete.
   */
  async erasePerson(user: AuthUser, orgId: string, email: string, ip: string | null) {
    await this.guard(user, orgId);
    return this.db.tx(async (c) => {
      const msgIds = (await c.query("SELECT id FROM messages WHERE org_id = $1 AND to_email = $2 AND status NOT IN ('queued', 'sending', 'deferred') FOR UPDATE", [orgId, email])).rows.map((r) => r.id);
      // Mail still waiting to go out to this person is stopped rather than left to send.
      const stopped = (await c.query(
        "UPDATE messages SET status = 'suppressed', next_attempt_at = now() WHERE org_id = $1 AND to_email = $2 AND status IN ('queued', 'deferred') RETURNING id", [orgId, email])).rows.map((r) => r.id);
      const all = [...msgIds, ...stopped];
      if (all.length) {
        await c.query("DELETE FROM webhook_deliveries WHERE message_id = ANY($1)", [all]);
        await c.query("UPDATE message_events SET detail = NULL WHERE message_id = ANY($1)", [all]);
        await c.query(
          `UPDATE messages SET to_email = $2, subject = '', html = '', text_body = '', relay_response = NULL, unsubscribe_url = NULL WHERE id = ANY($1)`,
          [all, erasedAddress(orgId, email)]);
      }
      const conversations = (await c.query("DELETE FROM conversations WHERE org_id = $1 AND customer_email = $2", [orgId, email])).rowCount ?? 0;
      const runs = (await c.query("DELETE FROM automation_runs WHERE org_id = $1 AND email = $2", [orgId, email])).rowCount ?? 0;
      await c.query("DELETE FROM automation_optouts o USING automations a WHERE a.id = o.automation_id AND a.org_id = $1 AND o.email = $2", [orgId, email]);
      const contacts = (await c.query("DELETE FROM contacts WHERE org_id = $1 AND email = $2", [orgId, email])).rowCount ?? 0;
      await c.query(
        `INSERT INTO suppressions (org_id, email, reason) VALUES ($1, $2, 'erasure')
         ON CONFLICT (org_id, email) DO UPDATE SET reason = 'erasure'`, [orgId, email]);
      const summary = { contacts, messagesAnonymised: all.length, queuedStopped: stopped.length, conversations, automationRuns: runs };
      await c.query("INSERT INTO privacy_requests (org_id, kind, subject_hash, requested_by, summary) VALUES ($1, 'erase', $2, $3, $4)", [orgId, subjectHash(email), user.id, summary]);
      await this.audit.record({ orgId, actorId: user.id, action: "privacy.erased", target: subjectHash(email).slice(0, 16), detail: summary, ip }, c);
      return { erased: true, ...summary };
    });
  }

  // ---- A person's own account ----
  async exportAccount(user: AuthUser, ip: string | null) {
    const q = this.db.pool;
    const account = (await q.query("SELECT id, email, name, created_at, totp_enabled FROM users WHERE id = $1", [user.id])).rows[0];
    const [memberships, sessions, passkeys, activity, ai, platform] = await Promise.all([
      q.query(`SELECT o.name AS organisation, m.role, m.created_at FROM memberships m JOIN organisations o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY m.created_at`, [user.id]),
      q.query("SELECT created_at, last_seen_at, expires_at, revoked_at, ip::text, user_agent, state FROM sessions WHERE user_id = $1 ORDER BY created_at DESC", [user.id]),
      q.query("SELECT name, created_at, last_used_at FROM passkeys WHERE user_id = $1 ORDER BY created_at", [user.id]),
      q.query(`SELECT a.at, a.action, a.target, a.detail, a.ip::text, o.name AS organisation FROM audit_events a LEFT JOIN organisations o ON o.id = a.org_id
                WHERE a.actor_id = $1 ORDER BY a.id DESC LIMIT 10000`, [user.id]),
      q.query("SELECT r.created_at, r.task, r.model, o.name AS organisation FROM ai_requests r JOIN organisations o ON o.id = r.org_id WHERE r.user_id = $1 ORDER BY r.id DESC LIMIT 10000", [user.id]),
      q.query("SELECT role, created_at FROM platform_staff WHERE user_id = $1", [user.id]),
    ]);
    const data = {
      exportedAt: new Date().toISOString(),
      account: { ...account, mfaEnabled: account.totp_enabled, totp_enabled: undefined },
      organisations: memberships.rows, sessions: sessions.rows, passkeys: passkeys.rows,
      activity: activity.rows, aiUse: ai.rows, platformRole: platform.rows[0] ?? null,
      note: "Mail in mailboxes is exported from My Email (or any IMAP app). Data an organisation holds about you as a customer or recipient is exported by that organisation.",
    };
    await this.db.tx(async (c) => {
      await c.query("INSERT INTO privacy_requests (org_id, kind, subject_hash, requested_by, summary) VALUES (NULL, 'account_export', $1, $2, $3)",
        [subjectHash(user.email), user.id, { sessions: sessions.rowCount, activity: activity.rowCount }]);
      await this.audit.record({ orgId: null, actorId: user.id, action: "privacy.account_exported", ip }, c);
    });
    return data;
  }

  /**
   * Deletes the signed-in person's account. Refused while they are the only owner of an organisation that still exists
   * (it would be left with nobody in charge). Audit entries keep their opaque id, not the account, so every
   * organisation's audit chain stays verifiable.
   */
  async deleteAccount(user: AuthUser, b: z.infer<typeof DeleteAccountBody>, ip: string | null) {
    if (b.confirmEmail !== user.email.toLowerCase()) throw new BadRequestException({ error: "invalid_request", message: "Type your email address exactly to confirm.", fields: [{ field: "confirmEmail", problem: "Doesn't match your email address." }] });
    const u = await this.db.one("SELECT password_hash FROM users WHERE id = $1", [user.id]);
    if ((user.authMethod ?? "password") === "password" && !(b.password && await verifyPassword(b.password, u!.password_hash)))
      throw new ForbiddenException({ error: "wrong_password", message: "That password isn't right." });
    const solo = (await this.db.query(
      `SELECT o.name FROM memberships m JOIN organisations o ON o.id = m.org_id
        WHERE m.user_id = $1 AND m.role = 'owner'
          AND NOT EXISTS (SELECT 1 FROM memberships x WHERE x.org_id = m.org_id AND x.role = 'owner' AND x.user_id <> $1)`, [user.id])).rows.map((r) => r.name as string);
    if (solo.length) {
      throw new ForbiddenException({ error: "sole_owner", message: `You're the only owner of ${solo.join(", ")}. Make someone else an owner first (Team), or ask SampMail support to close the organisation.`, organisations: solo });
    }
    await this.db.tx(async (c) => {
      const orgs = (await c.query("SELECT org_id FROM memberships WHERE user_id = $1", [user.id])).rows.map((r) => r.org_id as string);
      for (const orgId of orgs) await this.audit.record({ orgId, actorId: user.id, action: "member.account_deleted", ip }, c);
      await c.query("INSERT INTO privacy_requests (org_id, kind, subject_hash, requested_by, summary) VALUES (NULL, 'account_delete', $1, $2, $3)",
        [subjectHash(user.email), user.id, { organisations: orgs.length }]);
      await this.audit.record({ orgId: null, actorId: user.id, action: "privacy.account_deleted", ip }, c);
      // Sessions, memberships, passkeys, resets and SSO links go with the account (ON DELETE CASCADE).
      await c.query("DELETE FROM users WHERE id = $1", [user.id]);
    });
    return { deleted: true };
  }
}

/**
 * Retention sweep, hourly: clears the content of finished messages after each organisation's message_body_days,
 * deletes delivery records after message_record_days, and removes expired sign-in sessions, webmail sessions and
 * password-reset links (with their IP addresses) 90 days after they ended.
 */
@Injectable()
export class PrivacyWorker implements OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private log = new Logger("PrivacyWorker");
  constructor(private db: Db) {}

  start(intervalMs = 3_600_000) {
    const run = () => void this.sweep().then(() => heartbeat("privacy"), (e) => { heartbeat("privacy", false); this.log.error(e); });
    setTimeout(run, 60_000).unref?.();
    this.timer = setInterval(run, intervalMs);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async sweep(batch = 5000) {
    const out = { bodiesCleared: 0, recordsDeleted: 0, sessionsDeleted: 0 };
    for (;;) {
      const n = (await this.db.query(
        `UPDATE messages m SET html = '', text_body = ''
          WHERE m.id IN (SELECT x.id FROM messages x JOIN organisations o ON o.id = x.org_id
                          WHERE x.created_at < now() - make_interval(days => o.message_body_days)
                            AND x.status NOT IN ('queued', 'sending', 'deferred') AND (x.html <> '' OR x.text_body <> '') LIMIT $1)`, [batch])).rowCount ?? 0;
      out.bodiesCleared += n;
      if (n < batch) break;
    }
    for (;;) {
      const n = (await this.db.query(
        `DELETE FROM messages WHERE id IN (SELECT x.id FROM messages x JOIN organisations o ON o.id = x.org_id
                                            WHERE x.created_at < now() - make_interval(days => o.message_record_days)
                                              AND x.status NOT IN ('queued', 'sending', 'deferred') LIMIT $1)`, [batch])).rowCount ?? 0;
      out.recordsDeleted += n;
      if (n < batch) break;
    }
    out.sessionsDeleted += (await this.db.query("DELETE FROM sessions WHERE coalesce(revoked_at, expires_at) < now() - interval '90 days'")).rowCount ?? 0;
    out.sessionsDeleted += (await this.db.query("DELETE FROM webmail_sessions WHERE coalesce(revoked_at, expires_at) < now() - interval '90 days'")).rowCount ?? 0;
    await this.db.query("DELETE FROM password_resets WHERE coalesce(used_at, expires_at) < now() - interval '90 days'");
    return out;
  }
}

const uuid = new ParseUUIDPipe();

@Controller("orgs/:orgId/privacy")
export class OrgPrivacyController {
  constructor(private p: PrivacyService) {}
  @Get() settings(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.p.settings(u, o); }
  @Put("retention") retention(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(RetentionBody)) b: z.infer<typeof RetentionBody>, @Req() r: Request) { return this.p.setRetention(u, o, b, clientIp(r)); }
  @Post("export") @HttpCode(200) exportPerson(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(PersonBody)) b: z.infer<typeof PersonBody>, @Req() r: Request) { return this.p.exportPerson(u, o, b.email, clientIp(r)); }
  @Post("erase") @HttpCode(200) erasePerson(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(EraseBody)) b: z.infer<typeof EraseBody>, @Req() r: Request) { return this.p.erasePerson(u, o, b.email, clientIp(r)); }
}

@Controller("me")
export class AccountPrivacyController {
  constructor(private p: PrivacyService) {}
  @Get("export") exportAccount(@CurrentUser() u: AuthUser, @Req() r: Request) { return this.p.exportAccount(u, clientIp(r)); }
  @Post("delete") @HttpCode(200) deleteAccount(@CurrentUser() u: AuthUser, @Body(new Zod(DeleteAccountBody)) b: z.infer<typeof DeleteAccountBody>, @Req() r: Request) { return this.p.deleteAccount(u, b, clientIp(r)); }
}
