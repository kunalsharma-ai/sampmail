import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Injectable, Logger, NotFoundException, type OnModuleDestroy, Param, ParseUUIDPipe, Post, Put, Req, ServiceUnavailableException } from "@nestjs/common";
import type { Request } from "express";
import type pg from "pg";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { financialYear, gst, money, prorate, SAC_CODE, validGstin } from "./money.js";
import { cycleMonths, PlanService, rateSql, TRIAL_SENDS, type Cycle } from "./plans.js";
import { paymentMethods } from "./payment-methods.js";
import { BillingSettings } from "./settings.js";
import { PlatformAccess } from "../platform/staff.js";

/**
 * SampMail Cloud billing: choosing a plan and seats, GST invoices, and what happens when they aren't paid.
 * Invoices are paid online, by UPI or by bank transfer: see payments.ts.
 */

const DUE_DAYS = 7;
const SUSPEND_AFTER_DAYS = 14;
const dateIn = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
export type Line = { description: string; sac: string; quantity: number; unit_paise: number; amount_paise: number };

/** Marks a locked, open invoice paid and brings the organisation back to active once nothing else is overdue. */
export async function settleInvoice(c: pg.PoolClient, i: { id: string; org_id: string }, reference: string) {
  await c.query("UPDATE invoices SET status = 'paid', paid_at = now(), payment_ref = $2 WHERE id = $1", [i.id, reference]);
  // A wallet top-up: the money goes into the communication wallet once, when its invoice is paid.
  const t = (await c.query("UPDATE wallet_topups SET credited_at = now() WHERE invoice_id = $1 AND credited_at IS NULL RETURNING org_id, amount_minor, currency", [i.id])).rows[0];
  if (t) await c.query("INSERT INTO wallet_ledger (org_id, kind, amount_minor, currency, description, ref) VALUES ($1, 'topup', $2, $3, 'Wallet top-up', $4)", [t.org_id, t.amount_minor, t.currency, reference]);
  const still = (await c.query("SELECT 1 FROM invoices WHERE org_id = $1 AND status = 'open' AND due_at < now()", [i.org_id])).rowCount;
  if (!still) await c.query("UPDATE subscriptions SET status = 'active', updated_at = now() WHERE org_id = $1 AND status IN ('past_due', 'suspended')", [i.org_id]);
}

@Injectable()
export class BillingService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private plans: PlanService, private staff: PlatformAccess, private settings: BillingSettings) {}

  private requireCloud() {
    if (!this.plans.enabled) throw new NotFoundException({ error: "not_found", message: "Billing is part of SampMail Cloud only." });
  }

  async listPlans() {
    this.requireCloud();
    return (await this.db.query("SELECT id, name, description, price_paise, price_usd_cents, monthly_price_paise, monthly_price_usd_cents, price_confirmed, mailbox_quota_mb, included_sends, sends_per_seat, ai_actions_per_seat, min_seats, sso_enforce, report_days, features, self_serve FROM plans WHERE active ORDER BY sort, id")).rows;
  }

  async overview(user: AuthUser, orgId: string) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const s = await this.plans.subscription(this.db.pool, orgId);
    const e = (await this.plans.entitlements(this.db.pool, orgId))!;
    const usage = (await this.db.query(
      `SELECT (SELECT count(*)::int FROM mailboxes WHERE org_id = $1) AS mailboxes,
              (SELECT count(*)::int FROM shared_inboxes WHERE org_id = $1) AS shared_inboxes,
              (SELECT count(*)::int FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL) AS domains`, [orgId])).rows[0];
    const profile = await this.db.one("SELECT legal_name, gstin, tax_id, address, state_code, country, email FROM billing_profiles WHERE org_id = $1", [orgId]);
    const seller = await this.settings.seller();
    const overdue = await this.db.one("SELECT count(*)::int AS n, coalesce(sum(total_paise), 0)::bigint AS total FROM invoices WHERE org_id = $1 AND status = 'open' AND due_at < now()", [orgId]);
    return {
      subscription: {
        plan: s.plan_id, planName: s.plan_name, currency: s.currency, cycle: s.billing_cycle, pendingCycle: s.pending_cycle, status: e.status, seats: s.seats, trialEndsAt: s.trial_ends_at, periodStart: s.current_period_start, periodEnd: s.current_period_end,
        cancelAtPeriodEnd: s.cancel_at_period_end, pendingPlan: s.pending_plan_id, pendingSeats: s.pending_seats, blocked: e.blocked,
      },
      usage: { ...usage, seats: s.seats, sends: await this.plans.sendsUsed(this.db.pool, orgId, e.windowStart), includedSends: e.includedSends, trialSends: TRIAL_SENDS,
        windowStart: e.windowStart, windowEnd: e.windowEnd, aiActions: e.aiActions, aiUsed: await this.aiUsed(orgId) },
      profile: profile ?? null,
      managedBy: s.reseller_org_id ? { name: s.brand_name, supportEmail: s.support_email } : null,
      overdue: { invoices: overdue.n, totalPaise: Number(overdue.total) },
      canInvoice: !!seller,
      // Invoices to buyers outside India carry no GST when the seller has an export Letter of Undertaking.
      exportTaxFree: !!seller?.lut,
      payment: paymentMethods(seller, await this.settings.gateway(), s.currency),
    };
  }

  /**
   * Billing details. The country decides the price list: India pays in rupees with GST, everywhere else in US dollars.
   * It can change freely until the first invoice; after that only support can move an organisation between lists.
   */
  async setProfile(user: AuthUser, orgId: string, b: z.infer<typeof ProfileBody>, ip: string | null) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const country = b.country ?? "IN";
    const india = country === "IN";
    if (india && (!b.stateCode || b.stateCode === "96")) throw new BadRequestException({ error: "invalid_request", message: "Choose your state; it decides how GST is charged.", fields: [{ field: "stateCode", problem: "Choose a state." }] });
    if (!india && b.gstin) throw new BadRequestException({ error: "invalid_request", message: "A GSTIN is only for businesses in India. Put your VAT or tax number in Tax ID instead.", fields: [{ field: "gstin", problem: "Only for India." }] });
    const stateCode = india ? b.stateCode! : "96";
    const currency = india ? "INR" : "USD";
    const s = await this.plans.subscription(this.db.pool, orgId);
    if (s.currency !== currency && !s.reseller_org_id) {
      const billed = (await this.db.query("SELECT 1 FROM invoices WHERE org_id = $1 LIMIT 1", [orgId])).rowCount;
      if (billed) throw new ConflictException({ error: "currency_locked", message: `This organisation is billed in ${s.currency === "INR" ? "rupees" : "US dollars"}. To move your billing to another country, contact SampMail support.`, fields: [{ field: "country", problem: "Contact support to change." }] });
      await this.db.query("UPDATE subscriptions SET currency = $2, updated_at = now() WHERE org_id = $1", [orgId, currency]);
    }
    b = { ...b, stateCode };
    if (b.gstin && b.gstin.slice(0, 2) !== b.stateCode) throw new BadRequestException({ error: "invalid_request", message: "The GSTIN's first two digits are its state code; they don't match the state you chose.", fields: [{ field: "stateCode", problem: `Your GSTIN is registered in state ${b.gstin.slice(0, 2)}.` }] });
    await this.db.query(
      `INSERT INTO billing_profiles (org_id, legal_name, gstin, address, state_code, email, country, tax_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (org_id) DO UPDATE SET legal_name = $2, gstin = $3, address = $4, state_code = $5, email = $6, country = $7, tax_id = $8, updated_at = now()`,
      [orgId, b.legalName, b.gstin || null, b.address, b.stateCode, b.email, country, b.taxId || null]);
    await this.audit.record({ orgId, actorId: user.id, action: "billing.profile_updated", target: b.legalName, ip });
    return this.overview(user, orgId);
  }

  /** Issues a GST invoice inside the caller's transaction. */
  async issue(c: pg.PoolClient, orgId: string, lines: Line[], period: { start: Date; end: Date } | null) {
    const seller = await this.settings.seller(c);
    if (!seller) throw new ServiceUnavailableException({ error: "billing_unavailable", message: "Invoices can't be issued yet: SampMail's own billing details aren't configured. Contact support." });
    const b = (await c.query("SELECT legal_name, gstin, tax_id, address, state_code, country, email FROM billing_profiles WHERE org_id = $1", [orgId])).rows[0];
    if (!b) throw new BadRequestException({ error: "billing_profile_needed", message: "Add your billing details (legal name, address, country) first; they go on the invoice." });
    const currency = (await c.query("SELECT currency FROM subscriptions WHERE org_id = $1", [orgId])).rows[0]?.currency ?? "INR";
    const subtotal = lines.reduce((a, l) => a + l.amount_paise, 0);
    // Outside India it's an export of services: without IGST under the seller's Letter of Undertaking, with it otherwise.
    const exportLut = b.country !== "IN" ? seller.lut ?? null : null;
    const tax = gst(subtotal, seller.stateCode, b.state_code, { lut: exportLut });
    const fy = financialYear(new Date());
    const seq = (await c.query("INSERT INTO invoice_counters (fy, last) VALUES ($1, 1) ON CONFLICT (fy) DO UPDATE SET last = invoice_counters.last + 1 RETURNING last", [fy])).rows[0].last;
    const number = `${seller.invoicePrefix}/${fy}/${String(seq).padStart(5, "0")}`;
    const inv = (await c.query(
      `INSERT INTO invoices (org_id, number, status, seller, buyer, lines, subtotal_paise, cgst_paise, sgst_paise, igst_paise, total_paise, period_start, period_end, due_at, currency)
       VALUES ($1,$2,'open',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now() + make_interval(days => $13), $14) RETURNING id, number, total_paise, currency`,
      [orgId, number, { legalName: seller.legalName, gstin: seller.gstin, address: seller.address, stateCode: seller.stateCode, email: seller.email, bankDetails: seller.bankDetails ?? null, exportLut },
        { legalName: b.legal_name, gstin: b.gstin, taxId: b.tax_id, address: b.address, stateCode: b.state_code, country: b.country, email: b.email },
        JSON.stringify(lines), subtotal, tax.cgst, tax.sgst, tax.igst, tax.total, period?.start ?? null, period?.end ?? null, DUE_DAYS, currency])).rows[0];
    return inv as { id: string; number: string; total_paise: string; currency: string };
  }

  /** AI actions used this calendar month (India time), as the AI Centre counts them. */
  async aiUsed(orgId: string) {
    return (await this.db.one("SELECT count(*)::int AS n FROM ai_requests WHERE org_id = $1 AND created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'", [orgId]))!.n as number;
  }

  /**
   * Invoice lines for an organisation's add-ons over a period: price × quantity (× seats for per-mailbox add-ons) ×
   * months. With applyPending, decreases scheduled for this period's start take effect first.
   */
  async addonLines(c: pg.PoolClient, orgId: string, currency: string, seats: number, start: Date, end: Date, months: number, applyPending = false): Promise<Line[]> {
    if (applyPending) await c.query("UPDATE org_addons SET quantity = pending_quantity, pending_quantity = NULL, updated_at = now() WHERE org_id = $1 AND pending_quantity IS NOT NULL", [orgId]);
    const rows = (await c.query(
      `SELECT a.kind, a.quantity, p.name, p.unit, p.per_seat, CASE WHEN $2 = 'USD' THEN p.price_usd_cents ELSE p.price_paise END AS price
         FROM org_addons a JOIN addon_prices p ON p.kind = a.kind WHERE a.org_id = $1 AND a.quantity > 0 ORDER BY p.sort`, [orgId, currency])).rows;
    return rows.map((a) => this.addonLine(a, a.quantity, seats, start, end, months, currency));
  }

  addonLine(a: { name: string; unit: string; per_seat: boolean; price: number }, quantity: number, seats: number, start: Date, end: Date, months: number, currency: string, amount?: number, note = ""): Line {
    const units = quantity * (a.per_seat ? seats : 1);
    const unit = a.price * months;
    return {
      description: `${a.name}: ${quantity} × ${a.unit}${a.per_seat ? ` for ${seats} mailbox${seats === 1 ? "" : "es"}` : ""} at ${money(a.price, currency)} a month${months > 1 ? ` × ${months} months` : ""}, ${dateIn(start)} to ${dateIn(end)}${note}`,
      sac: SAC_CODE, quantity: units, unit_paise: unit, amount_paise: amount ?? units * unit,
    };
  }

  /** One invoice line for a plan: seats × the monthly rate × the months in the period (12 on yearly billing). */
  planLine(p: { name: string; price_paise: number; currency?: string }, seats: number, start: Date, end: Date, amount?: number, note = "", months = 1): Line {
    const per = `${money(p.price_paise, p.currency ?? "INR")} per month${months > 1 ? ` × ${months} months (yearly billing)` : ""}`;
    const unit = p.price_paise * months;
    return { description: `${p.name} plan, ${seats} user${seats === 1 ? "" : "s"} × ${per}, ${dateIn(start)} to ${dateIn(end)}${note}`, sac: SAC_CODE, quantity: seats, unit_paise: unit, amount_paise: amount ?? seats * unit };
  }

  /**
   * A reseller's clients for a new billing period: applies their scheduled changes, moves them to the reseller's
   * period, and returns the invoice lines (wholesale price) for the clients that are active.
   */
  async rollClients(c: pg.PoolClient, resellerOrgId: string, start: Date, end: Date): Promise<Line[]> {
    const rows = (await c.query(
      `SELECT cs.org_id, o.name, coalesce(cs.pending_seats, cs.seats) AS seats, cs.status, p.name AS plan_name, rs.currency,
              CASE WHEN rs.currency = 'USD' THEN p.reseller_price_usd_cents ELSE p.reseller_price_paise END AS reseller_price_paise,
              CASE WHEN rs.currency = 'USD' THEN p.price_usd_cents ELSE p.price_paise END AS list_price
         FROM subscriptions cs JOIN organisations o ON o.id = cs.org_id JOIN plans p ON p.id = coalesce(cs.pending_plan_id, cs.plan_id)
         JOIN subscriptions rs ON rs.org_id = o.reseller_org_id
        WHERE o.reseller_org_id = $1 ORDER BY o.name FOR UPDATE OF cs`, [resellerOrgId])).rows;
    await c.query(
      `UPDATE subscriptions cs SET plan_id = coalesce(pending_plan_id, plan_id), seats = coalesce(pending_seats, seats), pending_plan_id = NULL, pending_seats = NULL,
              current_period_start = $2, current_period_end = $3, updated_at = now()
         FROM organisations o WHERE o.id = cs.org_id AND o.reseller_org_id = $1`, [resellerOrgId, start, end]);
    const active = rows.filter((r) => r.status === "active" && r.reseller_price_paise !== null);
    // Wholesale prices hold while the clients have the reseller's minimum seats in total (25 by default).
    const min = (await c.query("SELECT min_seats FROM resellers WHERE org_id = $1", [resellerOrgId])).rows[0]?.min_seats ?? 0;
    const below = active.reduce((n, r) => n + r.seats, 0) < min;
    return active.map((r) => this.clientLine(r.name, { name: r.plan_name, price_paise: below ? r.list_price ?? r.reseller_price_paise : r.reseller_price_paise, currency: r.currency }, r.seats, start, end, undefined, "", below));
  }

  clientLine(client: string, p: { name: string; price_paise: number; currency?: string }, seats: number, start: Date, end: Date, amount?: number, note = "", listPrice = false): Line {
    const l = this.planLine(p, seats, start, end, amount, note);
    return { ...l, description: `Client ${client}: ${l.description.replace(" per month", listPrice ? " per month (list price: below the reseller minimum)" : " per month (reseller price)")}` };
  }

  async choose(user: AuthUser, orgId: string, b: { planId: string; seats: number; cycle?: Cycle }, ip: string | null) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const result = await this.db.tx(async (c) => {
      const s = await this.plans.subscription(c, orgId, true);
      if (s.reseller_org_id) throw managed(s);
      const fresh = ["trialing", "expired", "cancelled"].includes(s.status);
      // Resellers bill their clients monthly with one invoice, so a reseller stays on monthly billing.
      const isReseller = (await c.query("SELECT 1 FROM resellers WHERE org_id = $1", [orgId])).rowCount;
      const cycle: Cycle = b.cycle ?? s.billing_cycle;
      if (cycle === "yearly" && isReseller) throw new BadRequestException({ error: "reseller_monthly", message: "Resellers are billed monthly, together with their clients.", fields: [{ field: "cycle", problem: "Monthly only for resellers." }] });
      // A switch between monthly and yearly starts with the next period; until then prices are the current cycle's.
      const priceCycle = fresh ? cycle : s.billing_cycle;
      const p = (await c.query(`SELECT id, name, ${rateSql("$2", "$3", "plans")} AS price_paise, $2::text AS currency, self_serve, active, min_seats FROM plans WHERE id = $1`, [b.planId, s.currency, priceCycle])).rows[0];
      if (!p) throw new NotFoundException({ error: "not_found", message: "No such plan." });
      if (!p.active && p.id !== s.plan_id) throw new BadRequestException({ error: "plan_retired", message: `${p.name} isn't offered any more. Choose another plan.` });
      if (!p.self_serve || p.price_paise === null) throw new BadRequestException({ error: "contact_sales", message: `${p.name} is set up with our team. Write to us and we'll prepare it.` });
      if (b.seats < p.min_seats) throw new BadRequestException({ error: "too_few_seats", message: `${p.name} starts at ${p.min_seats} seats.`, fields: [{ field: "seats", problem: `At least ${p.min_seats}.` }] });
      const boxes = (await c.query("SELECT count(*)::int AS n FROM mailboxes WHERE org_id = $1", [orgId])).rows[0].n;
      if (b.seats < boxes) throw new BadRequestException({ error: "too_few_seats", message: `You have ${boxes} mailboxes, so you need at least ${boxes} seats. Remove mailboxes first to go lower.`, fields: [{ field: "seats", problem: `At least ${boxes}.` }] });
      const now = new Date();
      if (fresh) {
        const months = cycleMonths(cycle);
        const end = (await c.query("SELECT now() + make_interval(months => $1) AS e", [months])).rows[0].e as Date;
        // A reseller starting again brings its clients onto the new period and pays for them with it.
        const inv = await this.issue(c, orgId, [this.planLine(p, b.seats, now, end, undefined, "", months), ...await this.addonLines(c, orgId, s.currency, b.seats, now, end, months, true), ...await this.rollClients(c, orgId, now, end)], { start: now, end });
        await c.query(
          `UPDATE subscriptions SET plan_id = $2, seats = $3, status = 'active', trial_ends_at = NULL, current_period_start = now(), current_period_end = $4,
                  cancel_at_period_end = false, pending_plan_id = NULL, pending_seats = NULL, billing_cycle = $5, pending_cycle = NULL, updated_at = now() WHERE org_id = $1`, [orgId, p.id, b.seats, end, cycle]);
        return { change: "started", invoice: inv };
      }
      const months = cycleMonths(s.billing_cycle);
      const cycleChange = cycle !== s.billing_cycle ? cycle : null;
      if (s.status !== "active") throw new ConflictException({ error: "overdue", message: "Pay the overdue invoice first; then you can change your plan." });
      const oldPeriod = s.seats * s.price_paise * months, newPeriod = b.seats * p.price_paise * months;
      if (newPeriod > oldPeriod) {
        // Upgrades and extra seats apply now; the difference is charged for the rest of this period. Per-mailbox
        // add-ons (storage) follow the extra seats.
        const diff = prorate(newPeriod - oldPeriod, s.current_period_start, s.current_period_end, now);
        const lines: Line[] = diff > 0 ? [this.planLine(p, b.seats, now, s.current_period_end, diff, ` (change from ${s.plan_name}, ${s.seats} user${s.seats === 1 ? "" : "s"}, for the rest of the period)`, months)] : [];
        if (b.seats > s.seats) {
          const perSeat = (await c.query(`SELECT a.quantity, p.name, p.unit, p.per_seat, CASE WHEN $2 = 'USD' THEN p.price_usd_cents ELSE p.price_paise END AS price
                                            FROM org_addons a JOIN addon_prices p ON p.kind = a.kind WHERE a.org_id = $1 AND a.quantity > 0 AND p.per_seat`, [orgId, s.currency])).rows;
          for (const a of perSeat) {
            const extra = prorate(a.quantity * (b.seats - s.seats) * a.price * months, s.current_period_start, s.current_period_end, now);
            if (extra > 0) lines.push(this.addonLine(a, a.quantity, b.seats - s.seats, now, s.current_period_end, months, s.currency, extra, " (added seats, for the rest of the period)"));
          }
        }
        const inv = lines.length ? await this.issue(c, orgId, lines, { start: now, end: s.current_period_end }) : null;
        await c.query("UPDATE subscriptions SET plan_id = $2, seats = $3, pending_plan_id = NULL, pending_seats = NULL, pending_cycle = $4, cancel_at_period_end = false, updated_at = now() WHERE org_id = $1", [orgId, p.id, b.seats, cycleChange]);
        return { change: "upgraded", invoice: inv };
      }
      if (p.id === s.plan_id && b.seats === s.seats) {
        await c.query("UPDATE subscriptions SET pending_plan_id = NULL, pending_seats = NULL, pending_cycle = $2, updated_at = now() WHERE org_id = $1", [orgId, cycleChange]);
        return { change: cycleChange ? "scheduled" : "none", invoice: null };
      }
      // Downgrades and fewer seats wait for the end of the period that's already paid for.
      await c.query("UPDATE subscriptions SET pending_plan_id = $2, pending_seats = $3, pending_cycle = $4, updated_at = now() WHERE org_id = $1", [orgId, p.id, b.seats, cycleChange]);
      return { change: "scheduled", invoice: null };
    });
    await this.audit.record({ orgId, actorId: user.id, action: "billing.plan_changed", target: b.planId, detail: { seats: b.seats, cycle: b.cycle ?? null, change: result.change, invoice: result.invoice?.number ?? null }, ip });
    return { ...(await this.overview(user, orgId)), change: result.change, invoice: result.invoice };
  }

  async cancel(user: AuthUser, orgId: string, cancel: boolean, ip: string | null) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const s = await this.plans.subscription(this.db.pool, orgId);
    if (s.reseller_org_id) throw managed(s);
    if (s.status !== "active" && s.status !== "past_due") throw new ConflictException({ error: "not_active", message: "There's no paid plan to cancel." });
    await this.db.query("UPDATE subscriptions SET cancel_at_period_end = $2, updated_at = now() WHERE org_id = $1", [orgId, cancel]);
    await this.audit.record({ orgId, actorId: user.id, action: cancel ? "billing.cancelled" : "billing.resumed", ip });
    return this.overview(user, orgId);
  }

  async invoices(user: AuthUser, orgId: string) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    return (await this.db.query("SELECT id, number, status, currency, total_paise::int, issued_at, due_at, paid_at, period_start, period_end FROM invoices WHERE org_id = $1 ORDER BY issued_at DESC", [orgId])).rows;
  }

  async invoice(user: AuthUser, orgId: string, id: string) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const i = await this.db.one(
      `SELECT id, number, status, currency, seller, buyer, lines, subtotal_paise::int, cgst_paise::int, sgst_paise::int, igst_paise::int, total_paise::int,
              period_start, period_end, issued_at, due_at, paid_at, payment_ref, void_reason FROM invoices WHERE id = $1 AND org_id = $2`, [id, orgId]);
    if (!i) throw new NotFoundException({ error: "not_found", message: "Invoice not found." });
    return i;
  }

  /** Platform team: a bank transfer arrived. Brings an overdue organisation back to active once nothing else is overdue. */
  async markPaid(user: AuthUser, id: string, reference: string, ip: string | null) {
    await this.requirePlatform(user);
    const r = await this.db.tx(async (c) => {
      const i = (await c.query("SELECT id, org_id, number, status FROM invoices WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!i) throw new NotFoundException({ error: "not_found", message: "Invoice not found." });
      if (i.status !== "open") throw new ConflictException({ error: "not_open", message: `Invoice ${i.number} is ${i.status}.` });
      await settleInvoice(c, i, reference);
      return i;
    });
    await this.audit.record({ orgId: r.org_id, actorId: user.id, action: "billing.invoice_paid", target: r.number, detail: { reference }, ip });
    return { paid: true, number: r.number };
  }

  async voidInvoice(user: AuthUser, id: string, reason: string, ip: string | null) {
    await this.requirePlatform(user);
    const i = (await this.db.query("UPDATE invoices SET status = 'void', void_reason = $2 WHERE id = $1 AND status = 'open' RETURNING org_id, number", [id, reason])).rows[0];
    if (!i) throw new ConflictException({ error: "not_open", message: "Only open invoices can be voided." });
    await this.audit.record({ orgId: i.org_id, actorId: user.id, action: "billing.invoice_void", target: i.number, detail: { reason }, ip });
    return { void: true, number: i.number };
  }

  async openInvoices(user: AuthUser) {
    await this.requirePlatform(user);
    return (await this.db.query(
      `SELECT i.id, i.number, i.currency, i.total_paise::int, i.issued_at, i.due_at, o.name AS org_name, i.buyer->>'legalName' AS buyer
         FROM invoices i JOIN organisations o ON o.id = i.org_id WHERE i.status = 'open' ORDER BY i.due_at`)).rows;
  }

  /** Platform team with the billing permission (super admins and finance admins), with MFA. */
  async requirePlatform(user: AuthUser) {
    this.requireCloud();
    await this.staff.require(user, "platform.billing");
  }

  /** Period ends, trials ending, overdue invoices. Run by the worker; safe to run on several servers. */
  async tick(now = new Date()) {
    if (!this.plans.enabled) return { rolled: 0 };
    // An unpaid wallet top-up is not a debt: void it when it falls due, so it never makes an organisation overdue.
    await this.db.query(
      `UPDATE invoices SET status = 'void', void_reason = 'Wallet top-up not paid by the due date; nothing is owed.'
        WHERE status = 'open' AND due_at <= $1 AND id IN (SELECT invoice_id FROM wallet_topups WHERE credited_at IS NULL)`, [now]);
    await this.db.query("UPDATE subscriptions SET status = 'expired', updated_at = now() WHERE status = 'trialing' AND trial_ends_at <= $1", [now]);
    await this.db.query("UPDATE subscriptions SET status = 'cancelled', updated_at = now() WHERE status IN ('active', 'past_due') AND cancel_at_period_end AND current_period_end <= $1", [now]);
    let rolled = 0;
    // Resellers' clients move with their reseller's period (rollClients), never on their own.
    const due = (await this.db.query(
      `SELECT s.org_id FROM subscriptions s JOIN organisations o ON o.id = s.org_id
        WHERE o.reseller_org_id IS NULL AND s.status IN ('active', 'past_due', 'suspended') AND s.current_period_end <= $1 LIMIT 100`, [now])).rows;
    for (const { org_id } of due) {
      try {
        await this.db.tx(async (c) => {
          const s = (await c.query(`SELECT s.*, p.name AS plan_name, ${rateSql("s.currency", "coalesce(s.pending_cycle, s.billing_cycle)")} AS price_paise, coalesce(s.pending_cycle, s.billing_cycle) AS next_cycle
                                      FROM subscriptions s JOIN plans p ON p.id = coalesce(s.pending_plan_id, s.plan_id)
                                     WHERE s.org_id = $1 AND s.current_period_end <= $2 FOR UPDATE OF s SKIP LOCKED`, [org_id, now])).rows[0];
          if (!s) return;
          const seats = s.pending_seats ?? s.seats;
          const start: Date = s.current_period_end;
          const months = cycleMonths(s.next_cycle);
          const end = (await c.query("SELECT $1::timestamptz + make_interval(months => $2) AS e", [start, months])).rows[0].e as Date;
          // A suspended organisation isn't billed for more time until it has paid what it owes.
          const lines = [...(s.price_paise !== null ? [this.planLine({ name: s.plan_name, price_paise: s.price_paise, currency: s.currency }, seats, start, end, undefined, "", months)] : []),
            ...await this.addonLines(c, org_id, s.currency, seats, start, end, months, true), ...await this.rollClients(c, org_id, start, end)];
          if (s.status !== "suspended" && lines.length) await this.issue(c, org_id, lines, { start, end });
          await c.query(`UPDATE subscriptions SET plan_id = coalesce(pending_plan_id, plan_id), seats = $2, pending_plan_id = NULL, pending_seats = NULL,
                          billing_cycle = coalesce(pending_cycle, billing_cycle), pending_cycle = NULL,
                          current_period_start = $3, current_period_end = $4, updated_at = now() WHERE org_id = $1`, [org_id, seats, start, end]);
          rolled++;
        });
      } catch (e) { new Logger("Billing").error(`Couldn't start the next period for ${org_id}: ${(e as Error).message}`); }
    }
    await this.db.query(
      `UPDATE subscriptions s SET status = CASE WHEN EXISTS (SELECT 1 FROM invoices i WHERE i.org_id = s.org_id AND i.status = 'open' AND i.due_at < $1 - make_interval(days => $2)) THEN 'suspended' ELSE 'past_due' END,
              updated_at = now()
        WHERE s.status IN ('active', 'past_due') AND EXISTS (SELECT 1 FROM invoices i WHERE i.org_id = s.org_id AND i.status = 'open' AND i.due_at < $1)`, [now, SUSPEND_AFTER_DAYS]);
    return { rolled };
  }
}

@Injectable()
export class BillingWorker implements OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  constructor(private billing: BillingService) {}
  start(intervalMs = 60_000) { this.timer = setInterval(() => void this.billing.tick().catch((e) => new Logger("Billing").error(e)), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
}

const managed = (s: { brand_name: string; support_email: string }) => new ConflictException({ error: "managed_by_reseller", message: `Your plan is managed by ${s.brand_name}. Contact them at ${s.support_email} to change it.` });

const uuid = new ParseUUIDPipe();
const ProfileBody = z.object({
  legalName: z.string().trim().min(2, "Enter the name registered for GST or your company's legal name.").max(200),
  gstin: z.string().trim().toUpperCase().refine((g) => g === "" || validGstin(g), "That isn't a valid GSTIN (check the last character).").nullable().optional(),
  address: z.string().trim().min(10, "Enter the full billing address.").max(500),
  // Leave out for India (older clients); any other country is billed in US dollars.
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Choose a country.").optional(),
  stateCode: z.string().regex(/^[0-9]{2}$/, "Choose a state.").optional(),
  taxId: z.string().trim().max(40).nullable().optional(),
  email: z.email("Enter the email for invoices.").max(254).transform((s) => s.toLowerCase()),
});
const ChooseBody = z.object({ planId: z.string().min(1).max(40), seats: z.number().int().min(1).max(100_000), cycle: z.enum(["monthly", "yearly"]).optional() });
const CancelBody = z.object({ cancel: z.boolean() });
const PaidBody = z.object({ reference: z.string().trim().min(3, "Enter the bank reference (UTR) or receipt number.").max(120) });
const VoidBody = z.object({ reason: z.string().trim().min(3).max(300) });

@Controller()
export class BillingController {
  constructor(private billing: BillingService) {}
  @Public() @Get("plans") plans() { return this.billing.listPlans(); }
  @Get("orgs/:orgId/billing") overview(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.billing.overview(u, o); }
  @Put("orgs/:orgId/billing/profile") profile(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(ProfileBody)) b: z.infer<typeof ProfileBody>, @Req() r: Request) { return this.billing.setProfile(u, o, b, clientIp(r)); }
  @Post("orgs/:orgId/billing/subscription") @HttpCode(200) choose(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(ChooseBody)) b: z.infer<typeof ChooseBody>, @Req() r: Request) { return this.billing.choose(u, o, b, clientIp(r)); }
  @Post("orgs/:orgId/billing/cancel") @HttpCode(200) cancel(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(CancelBody)) b: z.infer<typeof CancelBody>, @Req() r: Request) { return this.billing.cancel(u, o, b.cancel, clientIp(r)); }
  @Get("orgs/:orgId/billing/invoices") invoices(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.billing.invoices(u, o); }
  @Get("orgs/:orgId/billing/invoices/:id") invoice(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.billing.invoice(u, o, id); }
  @Get("platform/invoices") open(@CurrentUser() u: AuthUser) { return this.billing.openInvoices(u); }
  @Post("platform/invoices/:id/paid") @HttpCode(200) paid(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(PaidBody)) b: z.infer<typeof PaidBody>, @Req() r: Request) { return this.billing.markPaid(u, id, b.reference, clientIp(r)); }
  @Post("platform/invoices/:id/void") @HttpCode(200) void(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(VoidBody)) b: z.infer<typeof VoidBody>, @Req() r: Request) { return this.billing.voidInvoice(u, id, b.reason, clientIp(r)); }
}
