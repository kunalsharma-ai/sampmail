import { isIP } from "node:net";
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { dmarcReportPermission } from "../domains/dns-checker.js";
import { PlanService, rateSql, TRIAL_PLAN } from "../billing/plans.js";
import { PlatformAccess } from "./staff.js";
import { FeatureSwitches, PLAN_FEATURES, SWITCHES, type Feature, type Switch } from "./features.js";

/**
 * Super admin for SampMail's own platform team (PLATFORM_ADMIN_EMAILS, with MFA), on Cloud and Core: health of the
 * whole platform, organisations (suspend, plan by agreement, longer trials), people (disable), and on Cloud the price
 * list and plans, and switching features off for everyone. Every action is in the audit log.
 */

const PAGE = 50;

@Injectable()
export class PlatformService {
  constructor(private db: Db, private audit: AuditService, private plans: PlanService, private switches: FeatureSwitches, private staff: PlatformAccess, @Inject(CONFIG) private config: Config) {}

  private cloud() { if (!this.plans.enabled) throw new NotFoundException({ error: "not_found", message: "Plans and billing are part of SampMail Cloud only." }); }

  async overview(user: AuthUser) {
    await this.staff.require(user, "platform.view");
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
      // Money is summed per currency: rupees (India) and US dollars (everyone else).
      const money = async (cur: string) => {
        const m = (await this.db.query(
          `SELECT -- Monthly recurring revenue before tax: direct customers at list price, resellers' clients at wholesale.
                  (SELECT coalesce(sum(s.seats * CASE WHEN o.reseller_org_id IS NULL THEN (${rateSql("$1", "s.billing_cycle")})
                                                     ELSE (CASE WHEN $1 = 'USD' THEN p.reseller_price_usd_cents ELSE p.reseller_price_paise END) END), 0)::bigint
                     FROM subscriptions s JOIN plans p ON p.id = s.plan_id JOIN organisations o ON o.id = s.org_id
                    WHERE s.status IN ('active', 'past_due') AND s.currency = $1) AS mrr,
                  (SELECT coalesce(sum(total_paise), 0)::bigint FROM invoices WHERE status = 'open' AND currency = $1) AS open,
                  (SELECT coalesce(sum(total_paise), 0)::bigint FROM invoices WHERE status = 'open' AND due_at < now() AND currency = $1) AS overdue,
                  (SELECT coalesce(sum(total_paise), 0)::bigint FROM invoices WHERE status = 'paid' AND paid_at > now() - interval '30 days' AND currency = $1) AS paid30`, [cur])).rows[0];
        return { mrr: Number(m.mrr), open: Number(m.open), overdue: Number(m.overdue), paid30: Number(m.paid30) };
      };
      const counts2 = (await this.db.query(
        `SELECT (SELECT count(*)::int FROM subscriptions WHERE status = 'trialing') AS trialing,
                (SELECT count(*)::int FROM subscriptions s JOIN organisations o ON o.id = s.org_id WHERE s.status = 'active' AND o.reseller_org_id IS NULL) AS paying,
                (SELECT count(*)::int FROM subscriptions WHERE status IN ('past_due', 'suspended')) AS overdue,
                (SELECT count(*)::int FROM resellers WHERE status = 'pending') AS resellers_pending`)).rows[0];
      const inr = await money("INR"), usd = await money("USD");
      billing = { ...counts2, mrr_paise: inr.mrr, open_paise: inr.open, overdue_paise: inr.overdue, paid30_paise: inr.paid30,
        usd: { mrr_cents: usd.mrr, open_cents: usd.open, overdue_cents: usd.overdue, paid30_cents: usd.paid30 } };
    }
    return { product: this.config.product, counts, mail, daily, top, billing };
  }

  async organisations(user: AuthUser, q: string, page: number) {
    await this.staff.require(user, "platform.view");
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
    await this.staff.require(user, "platform.view");
    const org = await this.db.one(
      `SELECT o.id, o.name, o.slug, o.created_at, o.require_mfa, o.suspended_at, o.suspended_reason, o.reseller_org_id, r.brand_name AS reseller,
              EXISTS (SELECT 1 FROM resellers x WHERE x.org_id = o.id) AS is_reseller
         FROM organisations o LEFT JOIN resellers r ON r.org_id = o.reseller_org_id WHERE o.id = $1`, [id]);
    if (!org) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    const [members, domains, modules, invoices, audit, usage] = await Promise.all([
      this.db.query("SELECT u.id, u.email, u.name, m.role, u.totp_enabled AS mfa, u.disabled_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY m.role, u.email", [id]),
      this.db.query("SELECT id, name, verified_at, dmarc_report_to FROM domains WHERE org_id = $1 ORDER BY name", [id]),
      this.db.query(`SELECT md.id, md.slug, md.name, md.from_email, md.paused_at, md.hourly_limit, md.daily_limit,
                            (SELECT count(*)::int FROM messages x WHERE x.module_id = md.id AND x.created_at > now() - interval '24 hours') AS sent24h
                       FROM mail_modules md WHERE md.org_id = $1 ORDER BY md.name`, [id]),
      this.plans.enabled ? this.db.query("SELECT id, number, status, currency, total_paise::int, issued_at, due_at, paid_at FROM invoices WHERE org_id = $1 ORDER BY issued_at DESC LIMIT 12", [id]) : Promise.resolve({ rows: [] }),
      this.db.query("SELECT a.action, a.target, a.at, u.email AS actor FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id WHERE a.org_id = $1 ORDER BY a.id DESC LIMIT 25", [id]),
      this.db.query(`SELECT count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS sent30d,
                            count(*) FILTER (WHERE created_at > now() - interval '30 days' AND status IN ('bounced', 'failed'))::int AS bounced30d,
                            count(*) FILTER (WHERE created_at > now() - interval '30 days' AND status = 'complained')::int AS complained30d,
                            count(*) FILTER (WHERE status IN ('queued', 'deferred'))::int AS waiting
                       FROM messages WHERE org_id = $1`, [id]),
    ]);
    const subscription = this.plans.enabled ? await this.plans.subscription(this.db.pool, id) : null;
    return {
      ...org, members: members.rows, domains: domains.rows.map((d) => ({ ...d, dmarc_report_permission: dmarcReportPermission(d.name, d.dmarc_report_to) })), modules: modules.rows, invoices: invoices.rows, audit: audit.rows, usage: usage.rows[0],
      subscription: subscription && { plan: subscription.plan_id, planName: subscription.plan_name, status: subscription.status, seats: subscription.seats, trialEndsAt: subscription.trial_ends_at, periodEnd: subscription.current_period_end, pendingPlan: subscription.pending_plan_id },
    };
  }

  async suspend(user: AuthUser, id: string, suspend: boolean, reason: string | null, ip: string | null) {
    await this.staff.require(user, "platform.orgs");
    if (suspend && !reason) throw new BadRequestException({ error: "invalid_request", message: "Say why: the organisation's people see the reason.", fields: [{ field: "reason", problem: "Required." }] });
    const o = await this.db.one(
      suspend ? "UPDATE organisations SET suspended_at = now(), suspended_reason = $2 WHERE id = $1 RETURNING name"
        : "UPDATE organisations SET suspended_at = NULL, suspended_reason = NULL WHERE id = $1 RETURNING name", suspend ? [id, reason] : [id]);
    if (!o) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    await this.audit.record({ orgId: id, actorId: user.id, action: suspend ? "platform.org_suspended" : "platform.org_restored", target: o.name, detail: suspend ? { reason } : {}, ip });
    return this.organisation(user, id);
  }

  /** The mailbox that gets a domain's DMARC reports. Null: its DMARC record asks for none. */
  async setDmarcReports(user: AuthUser, id: string, domainId: string, reportTo: string | null, ip: string | null) {
    await this.staff.require(user, "platform.orgs");
    const d = await this.db.one("UPDATE domains SET dmarc_report_to = $3 WHERE id = $2 AND org_id = $1 RETURNING name", [id, domainId, reportTo]);
    if (!d) throw new NotFoundException({ error: "not_found", message: "Domain not found in this organisation." });
    await this.audit.record({ orgId: id, actorId: user.id, action: "platform.dmarc_reports_set", target: d.name, detail: { reportTo }, ip });
    return this.organisation(user, id);
  }

  /** Plan by agreement (e.g. Enterprise): no invoice from SampMail's self-serve billing; the contract covers payment. */
  async setPlan(user: AuthUser, id: string, b: { planId: string; seats: number }, ip: string | null) {
    await this.staff.require(user, "platform.orgs"); this.cloud();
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
    await this.staff.require(user, "platform.orgs"); this.cloud();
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
    await this.staff.require(user, "platform.view");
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
    await this.staff.require(user, "platform.users");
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
    await this.staff.require(user, "platform.view"); this.cloud();
    return (await this.db.query(
      `SELECT p.id, p.name, p.description, p.active, p.sort, p.price_paise, p.reseller_price_paise, p.price_usd_cents, p.reseller_price_usd_cents, p.price_confirmed, p.mailbox_quota_mb, p.included_sends, p.features, p.self_serve,
              p.monthly_price_paise, p.monthly_price_usd_cents, p.sends_per_seat, p.ai_actions_per_seat, p.min_seats, p.sso_enforce, p.report_days,
              (SELECT count(*)::int FROM subscriptions s WHERE s.plan_id = p.id AND s.status IN ('active', 'past_due', 'trialing')) AS subscribers,
              (p.id = $1) AS trial_plan
         FROM plans p ORDER BY p.sort, p.id`, [TRIAL_PLAN])).rows;
  }

  /** A new plan, offered at once unless it's created retired. No list price: priced per agreement, set on an organisation. */
  async createPlan(user: AuthUser, b: z.infer<typeof NewPlanBody>, ip: string | null) {
    await this.staff.require(user, "platform.billing"); this.cloud();
    const sort = (await this.db.query("SELECT coalesce(max(sort), 0) + 1 AS n FROM plans")).rows[0].n;
    const r = await this.db.query(
      `INSERT INTO plans (id, name, description, active, price_paise, reseller_price_paise, price_confirmed, mailbox_quota_mb, included_sends, features, self_serve, sort, price_usd_cents, reseller_price_usd_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [b.id, b.name, b.description ?? null, b.active, b.pricePaise, b.resellerPricePaise, b.priceConfirmed, b.mailboxQuotaMb, b.includedSends, b.features, b.pricePaise !== null, b.sort ?? sort,
        b.pricePaise === null ? null : b.priceUsdCents ?? null, b.resellerPriceUsdCents ?? null]);
    if (r.rows.length) await this.setTerms(b.id, b);
    if (!r.rows.length) throw new ConflictException({ error: "plan_exists", message: "A plan with that ID already exists. Pick another.", fields: [{ field: "id", problem: "Already used." }] });
    await this.audit.record({ actorId: user.id, action: "platform.plan_created", target: b.id, detail: { after: b }, ip });
    return this.listPlans(user);
  }

  /** Prices apply from each customer's next renewal (and to new choices at once); invoices already issued don't change. */
  async updatePlan(user: AuthUser, id: string, b: z.infer<typeof PlanBody>, ip: string | null) {
    await this.staff.require(user, "platform.billing"); this.cloud();
    const before = await this.db.one("SELECT name, description, active, sort, price_paise, reseller_price_paise, price_usd_cents, reseller_price_usd_cents, price_confirmed, mailbox_quota_mb, included_sends, features FROM plans WHERE id = $1", [id]);
    if (!before) throw new NotFoundException({ error: "not_found", message: "No such plan." });
    const used = (await this.db.query("SELECT count(*)::int AS n FROM subscriptions WHERE plan_id = $1 OR pending_plan_id = $1", [id])).rows[0].n;
    if (used && (before.price_paise === null) !== (b.pricePaise === null)) {
      throw new BadRequestException({ error: "invalid_request", message: before.price_paise === null ? "Customers have this plan by agreement, so it can't get a list price. Create a new plan instead." : "Customers pay this plan's list price, so it can't become priced per agreement. Create a new plan instead.", fields: [{ field: "pricePaise", problem: "Check the price." }] });
    }
    if (id === TRIAL_PLAN && !b.active) throw new BadRequestException({ error: "trial_plan", message: `New organisations try ${before.name}, so it can't be retired.` });
    await this.db.query(
      `UPDATE plans SET name = $2, description = $3, active = $4, price_paise = $5, reseller_price_paise = $6, price_confirmed = $7, mailbox_quota_mb = $8,
              included_sends = $9, features = $10, self_serve = $11, sort = coalesce($12, sort), price_usd_cents = $13, reseller_price_usd_cents = $14 WHERE id = $1`,
      [id, b.name ?? before.name, b.description === undefined ? before.description : b.description, b.active, b.pricePaise, b.resellerPricePaise, b.priceConfirmed, b.mailboxQuotaMb, b.includedSends, b.features, b.pricePaise !== null, b.sort ?? null,
        b.pricePaise === null ? null : b.priceUsdCents === undefined ? before.price_usd_cents : b.priceUsdCents,
        b.resellerPriceUsdCents === undefined ? before.reseller_price_usd_cents : b.resellerPriceUsdCents]);
    await this.setTerms(id, b);
    await this.audit.record({ actorId: user.id, action: "platform.plan_updated", target: id, detail: { before, after: b }, ip });
    return this.listPlans(user);
  }

  /** Add-on prices, and dedicated IPs customers have bought that the hosting team still has to assign. */
  async addons(user: AuthUser) {
    await this.staff.require(user, "platform.view"); this.cloud();
    const prices = (await this.db.query("SELECT kind, name, unit, unit_size, per_seat, price_paise, price_usd_cents, plans, max_quantity, active, sort FROM addon_prices ORDER BY sort")).rows;
    const ips = (await this.db.query(
      `SELECT a.org_id, o.name AS org_name, a.quantity, coalesce(a.assigned, '{}') AS assigned, a.updated_at
         FROM org_addons a JOIN organisations o ON o.id = a.org_id WHERE a.kind = 'ip' AND (a.quantity > 0 OR cardinality(coalesce(a.assigned, '{}')) > 0) ORDER BY a.updated_at`)).rows;
    return { prices, ips };
  }

  async updateAddon(user: AuthUser, kind: string, b: z.infer<typeof AddonBody>, ip: string | null) {
    await this.staff.require(user, "platform.billing"); this.cloud();
    const before = await this.db.one("SELECT name, price_paise, price_usd_cents, max_quantity, active FROM addon_prices WHERE kind = $1", [kind]);
    if (!before) throw new NotFoundException({ error: "not_found", message: "No such add-on." });
    await this.db.query("UPDATE addon_prices SET name = coalesce($2, name), price_paise = $3, price_usd_cents = $4, max_quantity = coalesce($5, max_quantity), active = $6 WHERE kind = $1",
      [kind, b.name ?? null, b.pricePaise, b.priceUsdCents, b.maxQuantity ?? null, b.active]);
    await this.audit.record({ actorId: user.id, action: "platform.addon_updated", target: kind, detail: { before, after: b }, ip });
    return this.addons(user);
  }

  /** The hosting team records the dedicated IPs it has set up for an organisation. */
  async assignIps(user: AuthUser, orgId: string, ips: string[], ip: string | null) {
    await this.staff.require(user, "platform.infrastructure"); this.cloud();
    const a = await this.db.one("SELECT quantity FROM org_addons WHERE org_id = $1 AND kind = 'ip'", [orgId]);
    if (!a) throw new NotFoundException({ error: "not_found", message: "This organisation hasn't bought a dedicated IP." });
    if (ips.length > a.quantity) throw new BadRequestException({ error: "too_many", message: `They bought ${a.quantity} dedicated IP${a.quantity === 1 ? "" : "s"}.`, fields: [{ field: "ips", problem: `At most ${a.quantity}.` }] });
    await this.db.query("UPDATE org_addons SET assigned = $2, updated_at = now() WHERE org_id = $1 AND kind = 'ip'", [orgId, ips]);
    await this.audit.record({ orgId, actorId: user.id, action: "platform.ips_assigned", detail: { ips }, ip });
    return this.addons(user);
  }

  /** Seats a reseller's clients must hold in total to keep wholesale prices. */
  async setResellerMinimum(user: AuthUser, orgId: string, minSeats: number, ip: string | null) {
    await this.staff.require(user, "platform.billing"); this.cloud();
    const r = await this.db.one("UPDATE resellers SET min_seats = $2, updated_at = now() WHERE org_id = $1 RETURNING brand_name", [orgId, minSeats]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "No such reseller." });
    await this.audit.record({ orgId, actorId: user.id, action: "platform.reseller_minimum", detail: { minSeats }, ip });
    return { orgId, minSeats };
  }

  /** The plan terms an older client may leave out: only the ones sent are changed. */
  private async setTerms(id: string, b: Partial<Record<keyof typeof TERMS, unknown>>) {
    const keys = (Object.keys(TERMS) as (keyof typeof TERMS)[]).filter((k) => b[k] !== undefined);
    if (!keys.length) return;
    await this.db.query(`UPDATE plans SET ${keys.map((k, i) => `${TERMS[k]} = $${i + 2}`).join(", ")} WHERE id = $1`, [id, ...keys.map((k) => b[k])]);
  }

  /** Only a plan nobody has ever had can be deleted; others are retired, so their invoices and history keep making sense. */
  async deletePlan(user: AuthUser, id: string, ip: string | null) {
    await this.staff.require(user, "platform.billing"); this.cloud();
    if (id === TRIAL_PLAN) throw new BadRequestException({ error: "trial_plan", message: "New organisations try this plan, so it can't be deleted." });
    const used = (await this.db.query("SELECT count(*)::int AS n FROM subscriptions WHERE plan_id = $1 OR pending_plan_id = $1", [id])).rows[0].n;
    if (used) throw new ConflictException({ error: "plan_in_use", message: "Organisations are on this plan, so it can't be deleted. Retire it instead: they keep it, and nobody new can choose it." });
    const r = await this.db.query("DELETE FROM plans WHERE id = $1 RETURNING name", [id]).catch((e) => {
      if ((e as { code?: string }).code === "23503") throw new ConflictException({ error: "plan_in_use", message: "This plan is still referenced, so it can't be deleted. Retire it instead." });
      throw e;
    });
    if (!r.rows.length) throw new NotFoundException({ error: "not_found", message: "No such plan." });
    await this.audit.record({ actorId: user.id, action: "platform.plan_deleted", target: id, ip });
    return this.listPlans(user);
  }

  async features(user: AuthUser) {
    await this.staff.require(user, "platform.view");
    return this.switches.list();
  }

  async setFeature(user: AuthUser, key: string, enabled: boolean, ip: string | null) {
    await this.staff.require(user, "platform.features");
    if (!(SWITCHES as readonly string[]).includes(key)) throw new NotFoundException({ error: "not_found", message: "No such feature." });
    await this.switches.set(key as Switch, enabled, user.id);
    await this.audit.record({ actorId: user.id, action: enabled ? "platform.feature_on" : "platform.feature_off", target: key, ip });
    return this.switches.list();
  }
}

const uuid = new ParseUUIDPipe();
const page = (p?: string) => Math.max(1, Math.min(1000, Number(p) || 1));
const SuspendBody = z.object({ suspend: z.boolean(), reason: z.string().trim().max(300).nullable().optional() });
const DmarcReportsBody = z.object({ reportTo: z.string().trim().toLowerCase().max(254).email("Enter an email address.").nullable() });
const PlanSetBody = z.object({ planId: z.string().min(1).max(40), seats: z.number().int().min(1).max(100_000) });
const TrialBody = z.object({ days: z.number().int().min(1).max(90) });
const DisableBody = z.object({ disable: z.boolean() });
const paise = z.number().int().min(0).max(10_000_000);
const featuresBody = z.object(Object.fromEntries(PLAN_FEATURES.map((f) => [f, z.boolean()])) as Record<Feature, z.ZodBoolean>).strict();
const planFields = {
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).nullable(),
  active: z.boolean(),
  sort: z.number().int().min(0).max(10_000),
  pricePaise: paise.nullable(),
  resellerPricePaise: paise.nullable(),
  // The same plan in US dollars (cents), for customers outside India. Left out by older clients: kept as it is.
  priceUsdCents: paise.nullable().optional(),
  resellerPriceUsdCents: paise.nullable().optional(),
  priceConfirmed: z.boolean(),
  mailboxQuotaMb: z.number().int().min(256).max(1_048_576),
  includedSends: z.number().int().min(0).max(100_000_000).nullable(),
  features: featuresBody,
  // Plan terms (all optional; left out: kept as they are).
  monthlyPricePaise: paise.nullable().optional(),
  monthlyPriceUsdCents: paise.nullable().optional(),
  sendsPerSeat: z.number().int().min(0).max(10_000_000).nullable().optional(),
  aiActionsPerSeat: z.number().int().min(0).max(10_000_000).nullable().optional(),
  minSeats: z.number().int().min(1).max(100_000).optional(),
  ssoEnforce: z.boolean().optional(),
  reportDays: z.number().int().min(1).max(3650).nullable().optional(),
};
/** Request field → plans column, for the optional plan terms. */
const TERMS = {
  monthlyPricePaise: "monthly_price_paise", monthlyPriceUsdCents: "monthly_price_usd_cents", sendsPerSeat: "sends_per_seat",
  aiActionsPerSeat: "ai_actions_per_seat", minSeats: "min_seats", ssoEnforce: "sso_enforce", reportDays: "report_days",
} as const;
const resellerBelowList = (b: { pricePaise: number | null; resellerPricePaise: number | null; priceUsdCents?: number | null; resellerPriceUsdCents?: number | null }) =>
  (b.resellerPricePaise === null || b.pricePaise === null || b.resellerPricePaise <= b.pricePaise)
  && (b.resellerPriceUsdCents == null || b.priceUsdCents == null || b.resellerPriceUsdCents <= b.priceUsdCents);
const belowList = { message: "The reseller price can't be above the list price.", path: ["resellerPricePaise"] };
// Older clients send only prices, limits and features: name, description and sort stay as they are, and the plan stays offered.
const PlanBody = z.object({ ...planFields, name: planFields.name.optional(), description: planFields.description.optional(), sort: planFields.sort.optional(), active: z.boolean().default(true) }).refine(resellerBelowList, belowList);
const NewPlanBody = z.object({ ...planFields, id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, "Lower-case letters, digits and dashes, starting with a letter."), sort: planFields.sort.optional(), description: planFields.description.optional() })
  .refine(resellerBelowList, belowList)
  .refine((b) => b.pricePaise === null || b.priceUsdCents != null, { message: "Set the US$ price too: customers outside India pay in US dollars.", path: ["priceUsdCents"] });
const FeatureBody = z.object({ enabled: z.boolean() });
const AddonBody = z.object({ name: z.string().trim().min(1).max(60).optional(), pricePaise: paise, priceUsdCents: paise, maxQuantity: z.number().int().min(1).max(100_000).optional(), active: z.boolean() });
const ipAddress = z.string().trim().refine((x) => isIP(x) !== 0, "Enter an IPv4 or IPv6 address.");

@Controller("platform")
export class PlatformController {
  constructor(private p: PlatformService) {}
  @Get("overview") overview(@CurrentUser() u: AuthUser) { return this.p.overview(u); }
  @Get("orgs") orgs(@CurrentUser() u: AuthUser, @Query("q") q = "", @Query("page") pg?: string) { return this.p.organisations(u, String(q).slice(0, 100), page(pg)); }
  @Get("orgs/:id") org(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string) { return this.p.organisation(u, id); }
  @Post("orgs/:id/suspension") @HttpCode(200) suspend(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(SuspendBody)) b: z.infer<typeof SuspendBody>, @Req() r: Request) { return this.p.suspend(u, id, b.suspend, b.reason ?? null, clientIp(r)); }
  @Put("orgs/:id/domains/:domainId/dmarc-reports") dmarcReports(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Param("domainId", uuid) domainId: string, @Body(new Zod(DmarcReportsBody)) b: z.infer<typeof DmarcReportsBody>, @Req() r: Request) { return this.p.setDmarcReports(u, id, domainId, b.reportTo, clientIp(r)); }
  @Put("orgs/:id/plan") plan(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(PlanSetBody)) b: z.infer<typeof PlanSetBody>, @Req() r: Request) { return this.p.setPlan(u, id, b, clientIp(r)); }
  @Post("orgs/:id/trial") @HttpCode(200) trial(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(TrialBody)) b: z.infer<typeof TrialBody>, @Req() r: Request) { return this.p.extendTrial(u, id, b.days, clientIp(r)); }
  @Get("users") users(@CurrentUser() u: AuthUser, @Query("q") q = "", @Query("page") pg?: string) { return this.p.users(u, String(q).slice(0, 100), page(pg)); }
  @Post("users/:id/disabled") @HttpCode(200) disable(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(DisableBody)) b: z.infer<typeof DisableBody>, @Req() r: Request) { return this.p.disableUser(u, id, b.disable, clientIp(r)); }
  @Get("plans") plans(@CurrentUser() u: AuthUser) { return this.p.listPlans(u); }
  @Get("addons") addons(@CurrentUser() u: AuthUser) { return this.p.addons(u); }
  @Put("addons/:kind") updateAddon(@CurrentUser() u: AuthUser, @Param("kind") k: string, @Body(new Zod(AddonBody)) b: z.infer<typeof AddonBody>, @Req() r: Request) { return this.p.updateAddon(u, k, b, clientIp(r)); }
  @Put("orgs/:id/ips") assignIps(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(z.object({ ips: z.array(ipAddress).max(100) }))) b: { ips: string[] }, @Req() r: Request) { return this.p.assignIps(u, id, b.ips, clientIp(r)); }
  @Put("resellers/:id/minimum") resellerMinimum(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(z.object({ minSeats: z.number().int().min(0).max(100_000) }))) b: { minSeats: number }, @Req() r: Request) { return this.p.setResellerMinimum(u, id, b.minSeats, clientIp(r)); }
  @Post("plans") createPlan(@CurrentUser() u: AuthUser, @Body(new Zod(NewPlanBody)) b: z.infer<typeof NewPlanBody>, @Req() r: Request) { return this.p.createPlan(u, b, clientIp(r)); }
  @Delete("plans/:id") deletePlan(@CurrentUser() u: AuthUser, @Param("id") id: string, @Req() r: Request) { return this.p.deletePlan(u, id, clientIp(r)); }
  @Get("features") features(@CurrentUser() u: AuthUser) { return this.p.features(u); }
  @Put("features/:key") setFeature(@CurrentUser() u: AuthUser, @Param("key") k: string, @Body(new Zod(FeatureBody)) b: z.infer<typeof FeatureBody>, @Req() r: Request) { return this.p.setFeature(u, k, b.enabled, clientIp(r)); }
  @Put("plans/:id") updatePlan(@CurrentUser() u: AuthUser, @Param("id") id: string, @Body(new Zod(PlanBody)) b: z.infer<typeof PlanBody>, @Req() r: Request) { return this.p.updatePlan(u, id, b, clientIp(r)); }
}
