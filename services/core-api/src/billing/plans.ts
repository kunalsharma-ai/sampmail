import { HttpException, HttpStatus, Inject, Injectable } from "@nestjs/common";
import type pg from "pg";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { FEATURE_INFO, FeatureSwitches, featureOff, PLAN_FEATURES, type Feature } from "../platform/features.js";

/**
 * What an organisation's plan allows, and the checks that keep usage inside it. Only SampMail Cloud has plans:
 * on Core every check passes, because Frequent Research's own modules aren't billed.
 */

export type { Feature };
export const FEATURE_NAMES = Object.fromEntries(PLAN_FEATURES.map((f) => [f, FEATURE_INFO[f].name])) as Record<Feature, string>;
/** New organisations try this plan; it can't be retired or deleted. */
export const TRIAL_PLAN = "business";
export const TRIAL_DAYS = 14;
export const TRIAL_SEATS = 5;
/** Sends allowed while trying SampMail: enough to test properly, too few to be worth abusing. */
export const TRIAL_SENDS = 1000;

type Q = Pick<pg.PoolClient, "query">;
export type Cycle = "monthly" | "yearly";
/** Months a billing period covers. */
export const cycleMonths = (c: Cycle) => (c === "yearly" ? 12 : 1);
/**
 * SQL for a plan's per-user monthly rate in the given currency and billing cycle: the list price is the yearly rate;
 * monthly billing uses the monthly price where one is set.
 */
export const rateSql = (cur: string, cycle: string, p = "p") =>
  `CASE WHEN ${cur} = 'USD' THEN (CASE WHEN ${cycle} = 'monthly' THEN coalesce(${p}.monthly_price_usd_cents, ${p}.price_usd_cents) ELSE ${p}.price_usd_cents END)
        ELSE (CASE WHEN ${cycle} = 'monthly' THEN coalesce(${p}.monthly_price_paise, ${p}.price_paise) ELSE ${p}.price_paise END) END`;
/** Sends a plan includes each month for this many seats: per seat, but never below the plan's floor. NULL: no cap. */
export const includedSendsFor = (p: { included_sends: number | null; sends_per_seat: number | null }, seats: number) =>
  p.included_sends === null ? null : Math.max(p.included_sends, (p.sends_per_seat ?? 0) * seats);
/**
 * Start of the current monthly allowance window. Allowances reset monthly even on yearly billing: the window starts on
 * the period's start day in the latest month that has begun.
 */
export function allowanceWindow(periodStart: Date, now = new Date()) {
  const add = (d: Date, m: number) => { const x = new Date(d); const day = x.getUTCDate(); x.setUTCDate(1); x.setUTCMonth(x.getUTCMonth() + m); x.setUTCDate(Math.min(day, new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate())); return x; };
  let start = new Date(periodStart);
  for (let m = 1; m <= 12; m++) { const next = add(periodStart, m); if (next > now) return { start, end: next }; start = next; }
  return { start, end: add(periodStart, 13) };
}
export interface Entitlements {
  plan: { id: string; name: string; features: Record<Feature, boolean>; mailbox_quota_mb: number };
  status: string; seats: number; includedSends: number | null; periodStart: Date; periodEnd: Date;
  /** The monthly allowance window (same as the period on monthly billing). */
  windowStart: Date; windowEnd: Date;
  /** AI actions a month for the whole organisation; null: the server's own cap applies. */
  aiActions: number | null;
  cycle: Cycle;
  /** Sending and creating are stopped (trial over, or unpaid for too long). */
  blocked: string | null;
}

export const suspendedText = (reason: string | null) => `SampMail's platform team has suspended this organisation${reason ? ` (${reason})` : ""}, so nothing can be sent. Contact SampMail support.`;
const paymentRequired = (error: string, message: string) => new HttpException({ error, message }, HttpStatus.PAYMENT_REQUIRED);

@Injectable()
export class PlanService {
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private switches: FeatureSwitches) {}

  get enabled() { return this.config.product === "cloud"; }

  /** The organisation's subscription row, starting a trial of Business the first time it's needed. */
  async subscription(q: Q, orgId: string, lock = false) {
    await q.query(
      `INSERT INTO subscriptions (org_id, plan_id, status, seats, trial_ends_at, current_period_start, current_period_end, currency)
       SELECT o.id, $4, 'trialing', $2, o.created_at + make_interval(days => $3), o.created_at, o.created_at + make_interval(days => $3),
              CASE WHEN coalesce(o.signup_country, $5) = 'IN' THEN 'INR' ELSE 'USD' END
         FROM organisations o WHERE o.id = $1 ON CONFLICT (org_id) DO NOTHING`, [orgId, TRIAL_SEATS, TRIAL_DAYS, TRIAL_PLAN, this.config.geo?.defaultCountry ?? "IN"]);
    return (await q.query(`SELECT s.*, p.name AS plan_name, p.features, p.included_sends, p.sends_per_seat, p.ai_actions_per_seat, p.min_seats, p.sso_enforce, p.report_days, p.mailbox_quota_mb,
               ${rateSql("s.currency", "s.billing_cycle")} AS price_paise,
               CASE WHEN s.currency = 'USD' THEN p.reseller_price_usd_cents ELSE p.reseller_price_paise END AS reseller_price_paise,
               o.reseller_org_id, o.suspended_at, o.suspended_reason, r.brand_name, r.support_email, r.status AS reseller_status, rs.status AS reseller_sub_status
        FROM subscriptions s JOIN plans p ON p.id = s.plan_id JOIN organisations o ON o.id = s.org_id
        LEFT JOIN resellers r ON r.org_id = o.reseller_org_id LEFT JOIN subscriptions rs ON rs.org_id = o.reseller_org_id
        WHERE s.org_id = $1${lock ? " FOR UPDATE OF s" : ""}`, [orgId])).rows[0];
  }

  async entitlements(q: Q, orgId: string, lock = false): Promise<Entitlements | null> {
    if (!this.enabled) {
      // Core has no plans; only a suspension by the platform team stops an organisation.
      const o = (await q.query("SELECT suspended_reason FROM organisations WHERE id = $1 AND suspended_at IS NOT NULL", [orgId])).rows[0];
      if (!o) return null;
      const all = Object.fromEntries(PLAN_FEATURES.map((f) => [f, true])) as Record<Feature, boolean>;
      return { plan: { id: "core", name: "Core", features: all, mailbox_quota_mb: Number.MAX_SAFE_INTEGER }, status: "suspended", seats: Number.MAX_SAFE_INTEGER, includedSends: null, periodStart: new Date(0), periodEnd: new Date(0), windowStart: new Date(0), windowEnd: new Date(0), aiActions: null, cycle: "monthly", blocked: suspendedText(o.suspended_reason) };
    }
    const s = await this.subscription(q, orgId, lock);
    const now = Date.now();
    const trialOver = s.status === "trialing" && s.trial_ends_at.getTime() <= now;
    const contact = s.reseller_org_id ? ` Contact ${s.brand_name} (${s.support_email}).` : "";
    const blocked = s.suspended_at ? suspendedText(s.suspended_reason) : s.reseller_org_id
      ? (s.status !== "active" ? `${s.brand_name} has paused this organisation's service.${contact}`
        : s.reseller_status === "suspended" || ["suspended", "cancelled", "expired"].includes(s.reseller_sub_status) ? `Service through ${s.brand_name} is paused.${contact}` : null)
      : trialOver || s.status === "expired" ? "Your free trial has ended. Choose a plan in Billing to keep sending."
      : s.status === "suspended" ? "Sending is paused because an invoice is more than 14 days overdue. Pay it in Billing to carry on."
      : s.status === "cancelled" ? "This organisation's plan was cancelled. Choose a plan in Billing to start again."
      : null;
    const trialing = s.status === "trialing";
    // Add-ons bought on a paid plan: more sends, AI actions and mailbox storage.
    const add = trialing ? {} : Object.fromEntries((await q.query(
      "SELECT a.kind, a.quantity * p.unit_size AS extra FROM org_addons a JOIN addon_prices p ON p.kind = a.kind WHERE a.org_id = $1 AND a.quantity > 0", [orgId])).rows.map((r) => [r.kind, Number(r.extra)])) as Record<string, number>;
    const sends = trialing ? TRIAL_SENDS : includedSendsFor(s, s.seats);
    const w = trialing ? { start: s.current_period_start, end: s.current_period_end } : allowanceWindow(s.current_period_start);
    return {
      plan: { id: s.plan_id, name: s.plan_name, features: s.features, mailbox_quota_mb: s.mailbox_quota_mb + (add.storage ?? 0) },
      status: trialOver ? "expired" : s.status, seats: s.seats,
      includedSends: sends === null ? null : sends + (add.sends ?? 0),
      periodStart: s.current_period_start, periodEnd: s.current_period_end, windowStart: w.start, windowEnd: w.end,
      aiActions: s.ai_actions_per_seat === null ? null : s.ai_actions_per_seat * s.seats + (add.ai ?? 0),
      cycle: s.billing_cycle, blocked,
    };
  }

  /** Emails sent through senders in the current billing period (suppressed ones were never sent). */
  async sendsUsed(q: Q, orgId: string, since: Date) {
    return (await q.query("SELECT count(*)::int AS n FROM messages WHERE org_id = $1 AND module_id IS NOT NULL AND created_at >= $2 AND status <> 'suppressed'", [orgId, since])).rows[0].n as number;
  }

  /** Throws unless the plan includes the feature and the organisation is in good standing. */
  async requireFeature(orgId: string, f: Feature, q: Q = this.db.pool) {
    await this.switches.require(f);
    const e = await this.entitlements(q, orgId);
    if (!e) return;
    if (e.blocked) throw paymentRequired("plan_blocked", e.blocked);
    if (e.plan.features[f] === false) throw paymentRequired("plan_feature", `${FEATURE_NAMES[f]} isn't part of the ${e.plan.name} plan. Upgrade in Billing to use it.`);
  }

  /**
   * How many more emails the organisation may send in this period (Infinity: no cap). Locks the subscription row, so
   * call it inside the transaction that inserts the messages: concurrent senders then can't both use the last few.
   */
  async sendRoom(c: Q, orgId: string, feature: Feature): Promise<number> {
    if (!(await this.switches.isOn(feature))) return 0;
    const e = await this.entitlements(c, orgId, true);
    if (!e) return Infinity;
    if (e.blocked || e.plan.features[feature] === false) return 0;
    if (e.includedSends === null) return Infinity;
    return Math.max(0, e.includedSends - await this.sendsUsed(c, orgId, e.windowStart));
  }

  /** For a single API send: throws a clear error when there's no room. */
  async takeSend(c: Q, orgId: string) {
    if (!(await this.switches.isOn("transactional", c))) throw featureOff("transactional");
    const e = await this.entitlements(c, orgId, true);
    if (!e) return;
    if (e.blocked) throw paymentRequired("plan_blocked", e.blocked);
    if (e.plan.features.transactional === false) throw paymentRequired("plan_feature", `${FEATURE_NAMES.transactional} isn't part of the ${e.plan.name} plan. Upgrade in Billing to use it.`);
    if (e.includedSends !== null && await this.sendsUsed(c, orgId, e.windowStart) >= e.includedSends) {
      throw new HttpException({ error: "plan_limit", message: `This organisation has sent the ${e.includedSends.toLocaleString("en-IN")} emails its ${e.status === "trialing" ? "trial" : "plan"} includes until ${e.windowEnd.toISOString().slice(0, 10)}. Upgrade in Billing to send more.` }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /** Mailboxes are seats: one per person. */
  async requireSeat(orgId: string, q: Q = this.db.pool) {
    const e = await this.entitlements(q, orgId);
    if (!e) return;
    if (e.blocked) throw paymentRequired("plan_blocked", e.blocked);
    const used = (await q.query("SELECT count(*)::int AS n FROM mailboxes WHERE org_id = $1", [orgId])).rows[0].n;
    if (used >= e.seats) throw paymentRequired("plan_seats", `All ${e.seats} mailboxes on your plan are in use. Add seats in Billing, or remove a mailbox you no longer need.`);
  }

  /** The largest mailbox the plan allows, in MB (Core: no limit beyond the API's own). */
  async maxQuotaMb(orgId: string): Promise<number | null> {
    const e = await this.entitlements(this.db.pool, orgId);
    return e ? e.plan.mailbox_quota_mb : null;
  }
}
