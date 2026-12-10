import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { PlanService } from "../billing/plans.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN, type Permission } from "../orgs/access.service.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import type { AuthUser } from "../common/auth.js";
import { render, variablesIn } from "./render.js";

const MOD_COLS = "m.id, m.slug, m.name, m.from_email, m.from_name, m.hourly_limit, m.daily_limit, m.paused_at, m.created_at, m.webhook_url, m.product, m.redact_bodies, m.pool_id";

@Injectable()
export class ModulesService {
  constructor(private db: Db, private audit: AuditService, private access: AccessService, private plans: PlanService) {}

  async module(user: AuthUser, orgId: string, moduleId: string, roles: Permission = CAN.view) {
    // Changing a module respects a member's module scope; reading doesn't.
    if (roles === CAN.view) await this.access.require(user, orgId, roles);
    else await this.access.requireOn(user, orgId, roles, { type: "module", id: moduleId });
    const m = await this.db.one(`SELECT ${MOD_COLS} FROM mail_modules m WHERE m.id = $1 AND m.org_id = $2`, [moduleId, orgId]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Module not found in this organisation." });
    return m;
  }

  async create(user: AuthUser, orgId: string, b: { slug: string; name: string; fromEmail: string; fromName: string; hourlyLimit: number; dailyLimit: number }, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    const domain = b.fromEmail.split("@")[1];
    const d = await this.db.one("SELECT id, verified_at FROM domains WHERE org_id = $1 AND name = $2", [orgId, domain]);
    if (!d) throw new BadRequestException({ error: "unknown_domain", message: `Add ${domain} under Domains first.` });
    if (!d.verified_at) throw new BadRequestException({ error: "domain_not_verified", message: `Prove you own ${domain} (Domains → Check DNS now) before sending from it.` });
    if (b.hourlyLimit > b.dailyLimit) throw new BadRequestException({ error: "invalid_request", message: "The hourly limit can't be higher than the daily limit.", fields: [{ field: "hourlyLimit", problem: "Must not exceed the daily limit." }] });
    const m = await this.db.one(
      `INSERT INTO mail_modules (org_id, slug, name, from_email, from_name, domain_id, hourly_limit, daily_limit)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (org_id, slug) DO NOTHING
       RETURNING id, slug, name, from_email, from_name, hourly_limit, daily_limit, paused_at, created_at, webhook_url`,
      [orgId, b.slug, b.name, b.fromEmail, b.fromName, d.id, b.hourlyLimit, b.dailyLimit]);
    if (!m) throw new ConflictException({ error: "slug_taken", message: `A module called “${b.slug}” already exists.` });
    await this.audit.record({ orgId, actorId: user.id, action: "module.created", target: b.slug, detail: { from: b.fromEmail, hourlyLimit: b.hourlyLimit, dailyLimit: b.dailyLimit }, ip });
    return m;
  }

  async list(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const r = await this.db.query(
      `SELECT ${MOD_COLS},
         (SELECT count(*) FROM messages x WHERE x.module_id = m.id AND x.created_at > now() - interval '1 day' AND x.status <> 'suppressed')::int AS sent_24h,
         (SELECT count(*) FROM messages x WHERE x.module_id = m.id AND x.status IN ('queued', 'deferred', 'sending'))::int AS waiting
       FROM mail_modules m WHERE m.org_id = $1 ORDER BY m.name`, [orgId]);
    return r.rows;
  }

  async update(user: AuthUser, orgId: string, moduleId: string, b: { paused?: boolean; hourlyLimit?: number; dailyLimit?: number; fromName?: string }, ip: string | null) {
    const m = await this.module(user, orgId, moduleId, CAN.manageModules);
    const hourly = b.hourlyLimit ?? m.hourly_limit, daily = b.dailyLimit ?? m.daily_limit;
    if (hourly > daily) throw new BadRequestException({ error: "invalid_request", message: "The hourly limit can't be higher than the daily limit." });
    const u = await this.db.one(
      `UPDATE mail_modules SET hourly_limit = $2, daily_limit = $3, from_name = COALESCE($4, from_name),
         paused_at = CASE WHEN $5::boolean IS NULL THEN paused_at WHEN $5 THEN COALESCE(paused_at, now()) ELSE NULL END
       WHERE id = $1 RETURNING id, slug, name, from_email, from_name, hourly_limit, daily_limit, paused_at, created_at, webhook_url`,
      [moduleId, hourly, daily, b.fromName ?? null, b.paused ?? null]);
    const action = b.paused === true ? "module.paused" : b.paused === false ? "module.resumed" : "module.updated";
    await this.audit.record({ orgId, actorId: user.id, action, target: m.slug, detail: b, ip });
    return u;
  }

  async createKey(user: AuthUser, orgId: string, moduleId: string, b: { name: string; allowedIps: string[]; sandbox?: boolean }, ip: string | null) {
    await this.plans.requireFeature(orgId, "transactional");
    const m = await this.module(user, orgId, moduleId, CAN.manageModules);
    // Sandbox keys look different (smk_test_…) so nobody mistakes one for a live key in their configuration.
    const key = newToken(b.sandbox ? "smk_test" : "smk");
    const row = await this.db.one(
      "INSERT INTO api_keys (org_id, module_id, name, last4, key_hash, allowed_ips, created_by, sandbox) VALUES ($1,$2,$3,$4,$5,$6::cidr[],$7,$8) RETURNING id, name, last4, allowed_ips, created_at, sandbox",
      [orgId, moduleId, b.name, key.slice(-4), sha256(key), b.allowedIps, user.id, !!b.sandbox]);
    await this.audit.record({ orgId, actorId: user.id, action: "api_key.created", target: `${m.slug} …${row.last4}`, detail: { name: b.name, allowedIps: b.allowedIps, sandbox: !!b.sandbox }, ip });
    return { ...row, key, notice: b.sandbox ? "Copy this sandbox key now. Messages sent with it are simulated: nothing is ever delivered." : "Copy this key now. SampMail stores only a fingerprint and can't show it again." };
  }

  async keys(user: AuthUser, orgId: string, moduleId: string) {
    await this.module(user, orgId, moduleId);
    return (await this.db.query("SELECT id, name, last4, allowed_ips, created_at, last_used_at, revoked_at, sandbox FROM api_keys WHERE module_id = $1 ORDER BY created_at DESC", [moduleId])).rows;
  }

  async revokeKey(user: AuthUser, orgId: string, moduleId: string, keyId: string, ip: string | null) {
    const m = await this.module(user, orgId, moduleId, CAN.manageModules);
    const r = await this.db.one("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND module_id = $2 AND revoked_at IS NULL RETURNING last4", [keyId, moduleId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That key doesn't exist or is already revoked." });
    await this.audit.record({ orgId, actorId: user.id, action: "api_key.revoked", target: `${m.slug} …${r.last4}`, ip });
    return { ok: true };
  }

  async putTemplate(user: AuthUser, orgId: string, moduleId: string, slug: string, b: { kind: "transactional" | "otp"; subject: string; html: string; text: string }, ip: string | null) {
    const m = await this.module(user, orgId, moduleId, CAN.manageModules);
    const vars = variablesIn(b.subject, b.html, b.text);
    if (b.kind === "otp" && !vars.includes("code")) throw new BadRequestException({ error: "invalid_request", message: "An OTP template must contain {{code}}." });
    const t = await this.db.one(
      `INSERT INTO mail_templates (module_id, slug, kind, subject, html, text_body, variables) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (module_id, slug) DO UPDATE SET kind = $3, subject = $4, html = $5, text_body = $6, variables = $7, updated_at = now()
       RETURNING slug, kind, subject, html, text_body AS text, variables, updated_at`,
      [moduleId, slug, b.kind, b.subject, b.html, b.text, vars]);
    await this.audit.record({ orgId, actorId: user.id, action: "template.saved", target: `${m.slug}/${slug}`, ip });
    return t;
  }

  async templates(user: AuthUser, orgId: string, moduleId: string) {
    await this.module(user, orgId, moduleId);
    return (await this.db.query("SELECT slug, kind, subject, html, text_body AS text, variables, updated_at FROM mail_templates WHERE module_id = $1 ORDER BY slug", [moduleId])).rows;
  }

  async preview(user: AuthUser, orgId: string, moduleId: string, slug: string, vars: Record<string, string>) {
    await this.module(user, orgId, moduleId);
    const t = await this.db.one("SELECT subject, html, text_body, variables FROM mail_templates WHERE module_id = $1 AND slug = $2", [moduleId, slug]);
    if (!t) throw new NotFoundException({ error: "not_found", message: "Template not found." });
    return { ...render(t, vars), missing: (t.variables as string[]).filter((v) => !(v in vars)) };
  }

  /** Newest first, 100 at a time. Filter by status and/or recipient; page with `before` (created_at of the last row). */
  async messages(user: AuthUser, orgId: string, moduleId: string, f: { status?: string; q?: string; before?: string } = {}) {
    await this.module(user, orgId, moduleId);
    const where = ["x.module_id = $1"], args: unknown[] = [moduleId];
    if (f.status) { args.push(f.status); where.push(`x.status = $${args.length}`); }
    if (f.q) { args.push(`%${f.q.replace(/[\\%_]/g, (c) => "\\" + c)}%`); where.push(`x.to_email ILIKE $${args.length}`); }
    if (f.before) { args.push(f.before); where.push(`x.created_at < $${args.length}`); }
    return (await this.db.query(
      `SELECT x.id, x.template_slug, x.to_email, CASE WHEN t.kind = 'otp' THEN regexp_replace(x.subject, '[0-9]{4,}', '••••••', 'g') ELSE x.subject END AS subject, x.status, x.attempts, x.relay_response, x.created_at
         FROM messages x LEFT JOIN mail_templates t ON t.module_id = x.module_id AND t.slug = x.template_slug
        WHERE ${where.join(" AND ")} ORDER BY x.created_at DESC LIMIT 100`, args)).rows;
  }

  /** One message with its event timeline. The body isn't returned and codes in OTP subjects are masked: people reading logs shouldn't see one-time codes. */
  async message(user: AuthUser, orgId: string, moduleId: string, messageId: string) {
    await this.module(user, orgId, moduleId);
    const m = await this.db.one(
      `SELECT x.id, x.template_slug, x.to_email, CASE WHEN t.kind = 'otp' THEN regexp_replace(x.subject, '[0-9]{4,}', '••••••', 'g') ELSE x.subject END AS subject, x.status, x.attempts, x.relay_response, x.expires_at, x.next_attempt_at, x.created_at
         FROM messages x LEFT JOIN mail_templates t ON t.module_id = x.module_id AND t.slug = x.template_slug
        WHERE x.id = $1 AND x.module_id = $2`, [messageId, moduleId]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Message not found for this module." });
    const events = (await this.db.query("SELECT type, detail, at FROM message_events WHERE message_id = $1 ORDER BY id", [messageId])).rows;
    return { ...m, events };
  }

  async suppressions(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.db.query("SELECT email, reason, created_at FROM suppressions WHERE org_id = $1 ORDER BY created_at DESC LIMIT 500", [orgId])).rows;
  }

  async suppress(user: AuthUser, orgId: string, email: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    await this.db.query("INSERT INTO suppressions (org_id, email, reason) VALUES ($1,$2,'manual') ON CONFLICT DO NOTHING", [orgId, email]);
    await this.audit.record({ orgId, actorId: user.id, action: "suppression.added", target: email, ip });
    return { ok: true };
  }

  async unsuppress(user: AuthUser, orgId: string, email: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.removeSuppressions);
    const r = await this.db.one("DELETE FROM suppressions WHERE org_id = $1 AND email = $2 RETURNING reason", [orgId, email]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That address isn't on the suppression list." });
    await this.audit.record({ orgId, actorId: user.id, action: "suppression.removed", target: email, detail: { reason: r.reason }, ip });
    return { ok: true };
  }
}
