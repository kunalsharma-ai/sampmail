import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { PlanService } from "../billing/plans.js";

/**
 * Super admin for SampMail's own platform team (PLATFORM_ADMIN_EMAILS, with MFA), on Cloud and Core: health of the
 * whole platform, organisations (suspend, plan by agreement, longer trials), people (disable), and on Cloud the price
 * list. Every action is in the audit log.
 */

export function requirePlatformAdmin(config: Config, user: AuthUser) {
  if (!config.platformAdmins?.includes(user.email.toLowerCase())) throw new ForbiddenException({ error: "forbidden", message: "Only SampMail's platform team can do this." });
  if (!user.totpEnabled) throw new ForbiddenException({ error: "mfa_required", message: "Turn on two-step sign-in (MFA) for your account first; platform actions need it." });
}

const PAGE = 50;

@Injectable()
export class PlatformService {
  constructor(private db: Db, private audit: AuditService, private plans: PlanService, @Inject(CONFIG) private config: Config) {}

  private check(user: AuthUser) { requirePlatformAdmin(this.config, user); }
  private cloud() { if (!this.plans.enabled) throw new NotFoundException({ error: "not_found", message: "Plans and billing are part of SampMail Cloud only." }); }

  async overview(user: AuthUser) {
    this.check(user);
    const counts = (await this.db.query(
      `SELECT (SELECT count(*)::int FROM organisations) AS organisations,
              (SELECT count(*)::int FROM organisations WHERE suspended_at IS NOT NULL) AS suspended,
              (SELECT count(*)::int FROM users WHERE disabled_at IS NULL) AS users,
              (SELECT count(*)::int FROM users WHERE disabled_at IS NULL AND totp_enabled) AS users_mfa,
              (SELECT count(*)::int FROM mailboxes) AS mailboxes,
              (SELECT count(*)::int FROM domains WHERE verified_at IS NOT NULL) AS domains,
              (SELECT count(*)::int FROM mail_modules) AS modules`)).rows[0];
    const mail = (await this.db.query(
      `SELECT count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS last24h,
              count(*) FILTER (WHERE created_at > now() - interval '24 hours' AND status = 'accepted')::int AS accepted24h,
              count(*) FILTER (WHERE created_at > now() - interval '24 hours' AND status IN ('bounced', 'failed'))::int AS bounced24h,
              count(*) FILTER (WHERE created_at > now() - interval '24 hours' AND status = 'complained')::int AS complained24h,
              count(*) FILTER (WHERE status IN ('queued', 'deferred', 'sending'))::int AS waiting,
              extract(epoch FROM now() - min(created_at) FILTER (WHERE status IN ('queued', 'deferred')))::int AS oldest_waiting_s
         FROM messages WHERE created_at > now() - interval '8 days'`)).rows[0];
    const daily = (await this.db.query(
      `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') AS day, count(*)::int AS n,
              count(*) FILTER (WHERE status IN ('bounced', 'failed'))::int AS bounced
         FROM messages WHERE created_at > now() - interval '7 days' GROUP BY 1 ORDER BY 1`)).rows;
    const top = (await this.db.query(
      `SELECT o.id, o.name, count(*)::int AS sent, count(*) FILTER (WHERE m.status IN ('bounced', 'failed'))::int AS bounced,
              count(*) FILTER (WHERE m.status = 'complained')::int AS complained
         FROM messages m JOIN organisations o ON o.id = m.org_id WHERE m.created_at > now() - interval '24 hours'
        GROUP BY o.id, o.name ORDER BY sent DESC LIMIT 10`)).rows;
    let billing = null;
    if (this.plans.enabled) {
      billing = (await this.db.query(
        `SELECT (SELECT count(*)::int FROM subscriptions WHERE status = 'trialing') AS trialing,
                (SELECT count(*)::int FROM subscriptions s JOIN organisations o ON o.id = s.org_id WHERE s.status = 'active' AND o.reseller_org_id IS NULL) AS paying,
                (SELECT count(*)::int FROM subscriptions WHERE status IN ('past_due', 'suspended')) AS overdue,
                -- Monthly recurring revenue before GST: direct customers at list price, resellers' clients at wholesale.
                (SELECT coalesce(sum(s.seats * CASE WHEN o.reseller_org_id IS NULL THEN p.price_paise ELSE p.reseller_price_paise END), 0)::bigint
                   FROM subscriptions s JOIN plans p ON p.id = s.plan_id JOIN organisations o ON o.id = s.org_id
                  WHERE s.status IN ('active', 'past_due')) AS mrr_paise,
                (SELECT coalesce(sum(total_paise), 0)::bigint FROM invoices WHERE status = 'open') AS open_paise,
                (SELECT coalesce(sum(total_paise), 0)::bigint FROM invoices WHERE status = 'open' AND due_at < now()) AS overdue_paise,
                (SELECT coalesce(sum(total_paise), 0)::bigint FROM invoices WHERE status = 'paid' AND paid_at > now() - interval '30 days') AS paid30_paise,
                (SELECT count(*)::int FROM resellers WHERE status = 'pending') AS resellers_pending`)).rows[0];
      for (const k of ["mrr_paise", "open_paise", "overdue_paise", "paid30_paise"]) billing[k] = Number(billing[k]);
    }
    return { product: this.config.product, counts, mail, daily, top, billing };
  }

  async organisations(user: AuthUser, q: string, page: number) {
    this.check(user);
    const like = `%${q.replace(/[%_\\]/g, (c) => "\\" + c)}%`;
    const rows = (await this.db.query(
      `SELECT o.id, o.name, o.slug, o.created_at, o.suspended_at, o.suspended_reason, r.brand_name AS reseller,
              s.plan_id, s.status AS plan_status, s.seats, s.trial_ends_at,
              (SELECT count(*)::int FROM memberships m WHERE m.org_id = o.id) AS members,
              (SELECT count(*)::int FROM mailboxes b WHERE b.org_id = o.id) AS mailboxes,
              (SELECT count(*)::int FROM messages x WHERE x.org_id = o.id AND x.created_at > now() - interval '30 days') AS sent30d,
              (SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = o.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1) AS owner_email
         FROM organisations o LEFT JOIN subscriptions s ON s.org_id = o.id LEFT JOIN resellers r ON r.org_id = o.reseller_org_id
        WHERE $1 = '%%' OR o.name ILIKE $1 OR o.slug ILIKE $1
           OR EXISTS (SELECT 1 FROM domains d WHERE d.org_id = o.id AND d.name::text ILIKE $1)
           OR EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = o.id AND u.email::text ILIKE $1)
        ORDER BY o.created_at DESC LIMIT $2 OFFSET $3`, [like, PAGE + 1, (page - 1) * PAGE])).rows;
    return { rows: rows.slice(0, PAGE), more: rows.length > PAGE };
  }

  async organisation(user: AuthUser, id: string) {
    this.check(user);
    const org = await this.db.one(
      `SELECT o.id, o.name, o.slug, o.created_at, o.require_mfa, o.suspended_at, o.suspended_reason, o.reseller_org_id, r.brand_name AS reseller,
              EXISTS (SELECT 1 FROM resellers x WHERE x.org_id = o.id) AS is_reseller
         FROM organisations o LEFT JOIN resellers r ON r.org_id = o.reseller_org_id WHERE o.id = $1`, [id]);
    if (!org) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    const [members, domains, modules, invoices, audit, usage] = await Promise.all([
      this.db.query("SELECT u.id, u.email, u.name, m.role, u.totp_enabled AS mfa, u.disabled_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY m.role, u.email", [id]),
      this.db.query("SELECT id, name, verified_at FROM domains WHERE org_id = $1 ORDER BY name", [id]),
      this.db.query(`SELECT md.id, md.slug, md.name, md.from_email, md.paused_at, md.hourly_limit, md.daily_limit,
                            (SELECT count(*)::int FROM messages x WHERE x.module_id = md.id AND x.created_at > now() - interval '24 hours') AS sent24h
                       FROM mail_modules md WHERE md.org_id = $1 ORDER BY md.name`, [id]),
      this.plans.enabled ? this.db.query("SELECT id, number, status, total_paise::int, issued_at, due_at, paid_at FROM invoices WHERE org_id = $1 ORDER BY issued_at DESC LIMIT 12", [id]) : Promise.resolve({ rows: [] }),
      this.db.query("SELECT a.action, a.target, a.at, u.email AS actor FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id WHERE a.org_id = $1 ORDER BY a.id DESC LIMIT 25", [id]),
      this.db.query(`SELECT count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS sent30d,
                            count(*) FILTER (WHERE created_at > now() - interval '30 days' AND status IN ('bounced', 'failed'))::int AS bounced30d,
                            count(*) FILTER (WHERE created_at > now() - interval '30 days' AND status = 'complained')::int AS complained30d,
                            count(*) FILTER (WHERE status IN ('queued', 'deferred'))::int AS waiting
                       FROM messages WHERE org_id = $1`, [id]),
    ]);
    const subscription = this.plans.enabled ? await this.plans.subscription(this.db.pool, id) : null;
    return {
      ...org, members: members.rows, domains: domains.rows, modules: modules.rows, invoices: invoices.rows, audit: audit.rows, usage: usage.rows[0],
      subscription: subscription && { plan: subscription.plan_id, planName: subscription.plan_name, status: subscription.status, seats: subscription.seats, trialEndsAt: subscription.trial_ends_at, periodEnd: subscription.current_period_end, pendingPlan: subscription.pending_plan_id },
    };
  }

  async suspend(user: AuthUser, id: string, suspend: boolean, reason: string | null, ip: string | null) {
    this.check(user);
    if (suspend && !reason) throw new BadRequestException({ error: "invalid_request", message: "Say why: the organisation's people see the reason.", fields: [{ field: "reason", problem: "Required." }] });
    const o = await this.db.one(
      suspend ? "UPDATE organisations SET suspended_at = now(), suspended_reason = $2 WHERE id = $1 RETURNING name"
        : "UPDATE organisations SET suspended_at = NULL, suspended_reason = NULL WHERE id = $1 RETURNING name", suspend ? [id, reason] : [id]);
    if (!o) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    await this.audit.record({ orgId: id, actorId: user.id, action: suspend ? "platform.org_suspended" : "platform.org_restored", target: o.name, detail: suspend ? { reason } : {}, ip });
    return this.organisation(user, id);
  }

  /** Plan by agreement (e.g. Enterprise): no invoice from SampMail's self-serve billing; the contract covers payment. */
  async setPlan(user: AuthUser, id: string, b: { planId: string; seats: number }, ip: string | null) {
    this.check(user); this.cloud();
    await this.db.tx(async (c) => {
      const s = await this.plans.subscription(c, id, true);
      if (!s) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
      if (s.reseller_org_id) throw new ConflictException({ error: "managed_by_reseller", message: `${s.brand_name} manages this organisation's plan.` });
      const p = (await c.query("SELECT id, price_paise FROM plans WHERE id = $1", [b.planId])).rows[0];
      if (!p) throw new NotFoundException({ error: "not_found", message: "No such plan." });
      if (p.price_paise !== null) throw new BadRequestException({ error: "self_serve_plan", message: "Self-serve plans are chosen by the customer in Billing, so they're invoiced correctly. Use this for plans by agreement (Enterprise)." });
      await c.query(
        `UPDATE subscriptions SET plan_id = $2, seats = $3, status = 'active', trial_ends_at = NULL, cancel_at_period_end = false, pending_plan_id = NULL, pending_seats = NULL,
                current_period_start = CASE WHEN status IN ('trialing', 'expired', 'cancelled') THEN now() ELSE current_period_start END,
                current_period_end = CASE WHEN status IN ('trialing', 'expired', 'cancelled') THEN now() + interval '1 month' ELSE current_period_end END,
                updated_at = now() WHERE org_id = $1`, [id, p.id, b.seats]);
    });
    await this.audit.record({ orgId: id, actorId: user.id, action: "platform.plan_set", target: b.planId, detail: { seats: b.seats }, ip });
    return this.organisation(user, id);
  }

  async extendTrial(user: AuthUser, id: string, days: number, ip: string | null) {
    this.check(user); this.cloud();
    const s = await this.plans.subscription(this.db.pool, id);
    if (!s) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    if (!["trialing", "expired"].includes(s.status)) throw new ConflictException({ error: "not_trial", message: "Only a trial (or one that just ended) can be extended." });
    await this.db.query(
      `UPDATE subscriptions SET status = 'trialing', trial_ends_at = greatest(trial_ends_at, now()) + make_interval(days => $2),
              current_period_end = greatest(trial_ends_at, now()) + make_interval(days => $2), updated_at = now() WHERE org_id = $1`, [id, days]);
    await this.audit.record({ orgId: id, actorId: user.id, action: "platform.trial_extended", detail: { days }, ip });
    return this.organisation(user, id);
  }

  async users(user: AuthUser, q: string, page: number) {
    this.check(user);
    const like = `%${q.replace(/[%_\\]/g, (c) => "\\" + c)}%`;
    const rows = (await this.db.query(
      `SELECT u.id, u.email, u.name, u.totp_enabled AS mfa, u.created_at, u.disabled_at,
              (SELECT count(*)::int FROM memberships m WHERE m.user_id = u.id) AS organisations,
              (SELECT max(s.last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen_at
         FROM users u WHERE $1 = '%%' OR u.email::text ILIKE $1 OR u.name ILIKE $1
        ORDER BY u.created_at DESC LIMIT $2 OFFSET $3`, [like, PAGE + 1, (page - 1) * PAGE])).rows;
    return { rows: rows.slice(0, PAGE).map((r) => ({ ...r, platformAdmin: this.config.platformAdmins?.includes(r.email.toLowerCase()) ?? false })), more: rows.length > PAGE };
  }

  async disableUser(user: AuthUser, id: string, disable: boolean, ip: string | null) {
    this.check(user);
    if (id === user.id) throw new BadRequestException({ error: "self", message: "You can't disable your own account." });
    const u = await this.db.tx(async (c) => {
      const r = (await c.query(`UPDATE users SET disabled_at = ${disable ? "now()" : "NULL"} WHERE id = $1 RETURNING email`, [id])).rows[0];
      if (!r) throw new NotFoundException({ error: "not_found", message: "No such person." });
      if (disable) await c.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [id]);
      return r;
    });
    await this.audit.record({ actorId: user.id, action: disable ? "platform.user_disabled" : "platform.user_enabled", target: u.email, ip });
    return { id, disabled: disable };
  }

  async listPlans(user: AuthUser) {
    this.check(user); this.cloud();
    return (await this.db.query(
      `SELECT p.id, p.name, p.price_paise, p.reseller_price_paise, p.price_confirmed, p.mailbox_quota_mb, p.included_sends, p.features, p.self_serve,
              (SELECT count(*)::int FROM subscriptions s WHERE s.plan_id = p.id AND s.status IN ('active', 'past_due', 'trialing')) AS subscribers
         FROM plans p ORDER BY p.sort`)).rows;
  }

  /** Prices apply from each customer's next renewal (and to new choices at once); invoices already issued don't change. */
  async updatePlan(user: AuthUser, id: string, b: z.infer<typeof PlanBody>, ip: string | null) {
    this.check(user); this.cloud();
    const before = await this.db.one("SELECT price_paise, reseller_price_paise, price_confirmed, mailbox_quota_mb, included_sends, features FROM plans WHERE id = $1", [id]);
    if (!before) throw new NotFoundException({ error: "not_found", message: "No such plan." });
    if ((id === "enterprise") !== (b.pricePaise === null)) throw new BadRequestException({ error: "invalid_request", message: id === "enterprise" ? "Enterprise is priced per agreement, so it has no list price." : "Self-serve plans need a price.", fields: [{ field: "pricePaise", problem: "Check the price." }] });
    await this.db.query(
      `UPDATE plans SET price_paise = $2, reseller_price_paise = $3, price_confirmed = $4, mailbox_quota_mb = $5, included_sends = $6, features = $7 WHERE id = $1`,
      [id, b.pricePaise, b.resellerPricePaise, b.priceConfirmed, b.mailboxQuotaMb, b.includedSends, b.features]);
    await this.audit.record({ actorId: user.id, action: "platform.plan_updated", target: id, detail: { before, after: b }, ip });
    return this.listPlans(user);
  }
}

const uuid = new ParseUUIDPipe();
const page = (p?: string) => Math.max(1, Math.min(1000, Number(p) || 1));
const SuspendBody = z.object({ suspend: z.boolean(), reason: z.string().trim().max(300).nullable().optional() });
const PlanSetBody = z.object({ planId: z.string().min(1).max(40), seats: z.number().int().min(1).max(100_000) });
const TrialBody = z.object({ days: z.number().int().min(1).max(90) });
const DisableBody = z.object({ disable: z.boolean() });
const paise = z.number().int().min(0).max(10_000_000);
const PlanBody = z.object({
  pricePaise: paise.nullable(),
  resellerPricePaise: paise.nullable(),
  priceConfirmed: z.boolean(),
  mailboxQuotaMb: z.number().int().min(256).max(1_048_576),
  includedSends: z.number().int().min(0).max(100_000_000).nullable(),
  features: z.object({ transactional: z.boolean(), campaigns: z.boolean(), automation: z.boolean(), sharedInboxes: z.boolean() }).strict(),
}).refine((b) => b.resellerPricePaise === null || b.pricePaise === null || b.resellerPricePaise <= b.pricePaise, { message: "The reseller price can't be above the list price.", path: ["resellerPricePaise"] });

@Controller("platform")
export class PlatformController {
  constructor(private p: PlatformService) {}
  @Get("overview") overview(@CurrentUser() u: AuthUser) { return this.p.overview(u); }
  @Get("orgs") orgs(@CurrentUser() u: AuthUser, @Query("q") q = "", @Query("page") pg?: string) { return this.p.organisations(u, String(q).slice(0, 100), page(pg)); }
  @Get("orgs/:id") org(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string) { return this.p.organisation(u, id); }
  @Post("orgs/:id/suspension") @HttpCode(200) suspend(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(SuspendBody)) b: z.infer<typeof SuspendBody>, @Req() r: Request) { return this.p.suspend(u, id, b.suspend, b.reason ?? null, clientIp(r)); }
  @Put("orgs/:id/plan") plan(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(PlanSetBody)) b: z.infer<typeof PlanSetBody>, @Req() r: Request) { return this.p.setPlan(u, id, b, clientIp(r)); }
  @Post("orgs/:id/trial") @HttpCode(200) trial(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(TrialBody)) b: z.infer<typeof TrialBody>, @Req() r: Request) { return this.p.extendTrial(u, id, b.days, clientIp(r)); }
  @Get("users") users(@CurrentUser() u: AuthUser, @Query("q") q = "", @Query("page") pg?: string) { return this.p.users(u, String(q).slice(0, 100), page(pg)); }
  @Post("users/:id/disabled") @HttpCode(200) disable(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(DisableBody)) b: z.infer<typeof DisableBody>, @Req() r: Request) { return this.p.disableUser(u, id, b.disable, clientIp(r)); }
  @Get("plans") plans(@CurrentUser() u: AuthUser) { return this.p.listPlans(u); }
  @Put("plans/:id") updatePlan(@CurrentUser() u: AuthUser, @Param("id") id: string, @Body(new Zod(PlanBody)) b: z.infer<typeof PlanBody>, @Req() r: Request) { return this.p.updatePlan(u, id, b, clientIp(r)); }
}
