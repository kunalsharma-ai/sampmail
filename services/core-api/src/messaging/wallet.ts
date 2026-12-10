import { BadRequestException, Body, Controller, Get, HttpException, HttpStatus, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import type pg from "pg";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { BillingService } from "../billing/billing.js";
import { PlanService } from "../billing/plans.js";
import { SAC_CODE } from "../billing/money.js";

type Q = Pick<pg.PoolClient, "query">;
export type ChannelKind = "sms" | "whatsapp";
const LIMITS = { INR: { min: 10_000, max: 50_000_000 }, USD: { min: 200, max: 500_000 } } as const;
const fmt = (minor: number, cur: string) => (cur === "USD" ? `US$${(minor / 100).toFixed(2)}` : `₹${(minor / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

/**
 * The communication wallet: prepaid money for messages that cost per message (SMS and WhatsApp). It is a ledger, so
 * the balance is always the sum of its entries. Top-ups are GST invoices paid by any payment method; the money
 * arrives when the invoice is paid. Each message is charged when it's accepted and refunded if it finally fails.
 * SampMail Core has no wallet: its products use their own provider accounts.
 */
@Injectable()
export class WalletService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private billing: BillingService, private plans: PlanService) {}

  get enabled() { return this.plans.enabled; }

  private async currency(q: Q, orgId: string): Promise<"INR" | "USD"> {
    await this.plans.subscription(q as pg.PoolClient, orgId);
    return ((await q.query("SELECT currency FROM subscriptions WHERE org_id = $1", [orgId])).rows[0]?.currency ?? "INR") as "INR" | "USD";
  }

  async balance(q: Q, orgId: string) {
    return Number((await q.query("SELECT coalesce(sum(amount_minor), 0)::bigint AS b FROM wallet_ledger WHERE org_id = $1", [orgId])).rows[0].b);
  }

  async price(q: Q, kind: ChannelKind, currency: string) {
    const p = (await q.query("SELECT price_paise, price_usd_cents FROM channel_prices WHERE kind = $1", [kind])).rows[0];
    return Number(currency === "USD" ? p.price_usd_cents : p.price_paise);
  }

  /**
   * Takes one message's price from the wallet inside the caller's transaction. Refuses (402) when the balance is too
   * low and (429) past the monthly cap. Returns what was charged; nothing on Core.
   */
  async charge(c: pg.PoolClient, orgId: string, kind: ChannelKind, ref: string): Promise<{ cost: number; currency: string | null }> {
    if (!this.enabled) return { cost: 0, currency: null };
    await c.query("SELECT pg_advisory_xact_lock(hashtext('wallet:' || $1))", [orgId]);
    const cur = await this.currency(c, orgId);
    const price = await this.price(c, kind, cur);
    const bal = await this.balance(c, orgId);
    if (bal < price) throw new HttpException({ error: "wallet_empty", message: `The communication wallet has ${fmt(bal, cur)}; one ${kind === "sms" ? "SMS" : "WhatsApp message"} costs ${fmt(price, cur)}. Top it up in Billing → Wallet.` }, HttpStatus.PAYMENT_REQUIRED);
    const set = (await c.query("SELECT low_balance_minor, monthly_cap_minor, low_alert_at FROM wallet_settings WHERE org_id = $1", [orgId])).rows[0];
    if (set?.monthly_cap_minor != null) {
      const spent = -Number((await c.query(
        "SELECT coalesce(sum(amount_minor), 0)::bigint AS s FROM wallet_ledger WHERE org_id = $1 AND kind IN ('charge', 'refund') AND created_at >= date_trunc('month', now())", [orgId])).rows[0].s);
      if (spent + price > Number(set.monthly_cap_minor)) throw new HttpException({ error: "wallet_cap", message: `This month's messaging limit of ${fmt(Number(set.monthly_cap_minor), cur)} is reached. Raise it in Billing → Wallet.` }, HttpStatus.TOO_MANY_REQUESTS);
    }
    await c.query("INSERT INTO wallet_ledger (org_id, kind, amount_minor, currency, description, channel, ref) VALUES ($1, 'charge', $2, $3, $4, $5, $6)",
      [orgId, -price, cur, kind === "sms" ? "SMS" : "WhatsApp message", kind, ref]);
    // Once a day at most, say so when the balance drops under the organisation's warning level.
    if (set && bal - price < Number(set.low_balance_minor) && (!set.low_alert_at || Date.now() - new Date(set.low_alert_at).getTime() > 86_400_000)) {
      await c.query("UPDATE wallet_settings SET low_alert_at = now() WHERE org_id = $1", [orgId]);
      await this.audit.record({ orgId, actorId: null, action: "wallet.low_balance", detail: { balance: bal - price, currency: cur }, ip: null }, c);
    }
    return { cost: price, currency: cur };
  }

  async refund(q: Q, orgId: string, amount: number, currency: string, kind: string, ref: string, why: string) {
    if (amount <= 0) return;
    await q.query("INSERT INTO wallet_ledger (org_id, kind, amount_minor, currency, description, channel, ref) VALUES ($1, 'refund', $2, $3, $4, $5, $6)",
      [orgId, amount, currency, `Refund: ${why}`.slice(0, 300), kind, ref]);
  }

  private requireCloud() {
    if (!this.enabled) throw new NotFoundException({ error: "not_found", message: "The wallet is part of SampMail Cloud. On Core, messages go through your own provider accounts." });
  }

  async overview(user: AuthUser, orgId: string) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const cur = await this.currency(this.db.pool, orgId);
    const set = await this.db.one("SELECT low_balance_minor, monthly_cap_minor FROM wallet_settings WHERE org_id = $1", [orgId]);
    const month = (await this.db.query(
      `SELECT coalesce(channel, '') AS channel, -sum(amount_minor)::bigint AS spent, count(*) FILTER (WHERE kind = 'charge')::int AS messages
         FROM wallet_ledger WHERE org_id = $1 AND kind IN ('charge', 'refund') AND created_at >= date_trunc('month', now()) GROUP BY channel`, [orgId])).rows;
    const prices = (await this.db.query("SELECT kind, price_paise, price_usd_cents, confirmed FROM channel_prices ORDER BY kind")).rows
      .map((p) => ({ kind: p.kind, price: Number(cur === "USD" ? p.price_usd_cents : p.price_paise), confirmed: p.confirmed }));
    const ledger = (await this.db.query(
      `SELECT l.id, l.kind, l.amount_minor, l.description, l.channel, l.created_at, coalesce(u.name, u.email) AS by
         FROM wallet_ledger l LEFT JOIN users u ON u.id = l.created_by WHERE l.org_id = $1 ORDER BY l.created_at DESC LIMIT 50`, [orgId])).rows
      .map((r) => ({ id: r.id, kind: r.kind, amount: Number(r.amount_minor), description: r.description, channel: r.channel, at: r.created_at, by: r.by }));
    const pending = (await this.db.query(
      `SELECT t.invoice_id, i.number, t.amount_minor, i.total_paise, i.issued_at FROM wallet_topups t JOIN invoices i ON i.id = t.invoice_id
        WHERE t.org_id = $1 AND t.credited_at IS NULL AND i.status = 'open' ORDER BY i.issued_at DESC`, [orgId])).rows
      .map((r) => ({ invoiceId: r.invoice_id, number: r.number, amount: Number(r.amount_minor), total: Number(r.total_paise), at: r.issued_at }));
    return {
      currency: cur, balance: await this.balance(this.db.pool, orgId), lowBalance: Number(set?.low_balance_minor ?? 0), monthlyCap: set?.monthly_cap_minor == null ? null : Number(set.monthly_cap_minor),
      thisMonth: month.map((m) => ({ channel: m.channel || null, spent: Number(m.spent), messages: m.messages })), prices, ledger, pending, limits: LIMITS[cur],
    };
  }

  /** A top-up is a GST invoice; the money arrives in the wallet when it's paid (online, UPI or bank transfer). */
  async topUp(user: AuthUser, orgId: string, amount: number, ip: string | null) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const inv = await this.db.tx(async (c) => {
      const cur = await this.currency(c, orgId);
      const l = LIMITS[cur];
      if (!Number.isInteger(amount) || amount < l.min || amount > l.max) throw new BadRequestException({ error: "amount", message: `Top up between ${fmt(l.min, cur)} and ${fmt(l.max, cur)}.` });
      const i = await this.billing.issue(c, orgId, [{ description: "Communication wallet top-up (SMS and WhatsApp messages)", sac: SAC_CODE, quantity: 1, unit_paise: amount, amount_paise: amount }], null);
      await c.query("INSERT INTO wallet_topups (invoice_id, org_id, amount_minor, currency) VALUES ($1, $2, $3, $4)", [i.id, orgId, amount, cur]);
      return { ...i, cur };
    });
    await this.audit.record({ orgId, actorId: user.id, action: "wallet.topup_requested", target: inv.number, detail: { amount, currency: inv.cur }, ip });
    return { invoiceId: inv.id, number: inv.number, total: Number(inv.total_paise), currency: inv.cur };
  }

  async settings(user: AuthUser, orgId: string, b: z.infer<typeof SettingsBody>, ip: string | null) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    await this.db.query(
      `INSERT INTO wallet_settings (org_id, low_balance_minor, monthly_cap_minor) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET low_balance_minor = $2, monthly_cap_minor = $3, low_alert_at = NULL`, [orgId, b.lowBalance, b.monthlyCap]);
    await this.audit.record({ orgId, actorId: user.id, action: "wallet.settings_changed", detail: b, ip });
    return this.overview(user, orgId);
  }

  /** Platform team: a goodwill credit or a correction, always with a reason. */
  async adjust(user: AuthUser, orgId: string, b: z.infer<typeof AdjustBody>, ip: string | null) {
    this.requireCloud();
    await this.billing.requirePlatform(user);
    const r = await this.db.tx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('wallet:' || $1))", [orgId]);
      const cur = await this.currency(c, orgId);
      if (b.amount < 0 && (await this.balance(c, orgId)) + b.amount < 0) throw new BadRequestException({ error: "below_zero", message: "That would take the wallet below zero." });
      await c.query("INSERT INTO wallet_ledger (org_id, kind, amount_minor, currency, description, created_by) VALUES ($1, 'adjustment', $2, $3, $4, $5)", [orgId, b.amount, cur, b.reason, user.id]);
      return { balance: await this.balance(c, orgId), currency: cur };
    });
    await this.audit.record({ orgId, actorId: user.id, action: "wallet.adjusted", detail: { amount: b.amount, reason: b.reason }, ip });
    return r;
  }

  async prices(user: AuthUser) {
    await this.billing.requirePlatform(user);
    return (await this.db.query("SELECT kind, price_paise, price_usd_cents, confirmed, updated_at FROM channel_prices ORDER BY kind")).rows;
  }

  async setPrice(user: AuthUser, kind: ChannelKind, b: z.infer<typeof PriceBody>, ip: string | null) {
    await this.billing.requirePlatform(user);
    await this.db.query("UPDATE channel_prices SET price_paise = $2, price_usd_cents = $3, confirmed = true, updated_at = now() WHERE kind = $1", [kind, b.pricePaise, b.priceUsdCents]);
    await this.audit.record({ orgId: null, actorId: user.id, action: "platform.channel_price_changed", target: kind, detail: b, ip });
    return this.prices(user);
  }
}

const SettingsBody = z.object({ lowBalance: z.number().int().min(0).max(1e10), monthlyCap: z.number().int().min(0).max(1e11).nullable() });
const TopUpBody = z.object({ amount: z.number().int().positive() });
const AdjustBody = z.object({ amount: z.number().int().refine((n) => n !== 0, "Enter an amount."), reason: z.string().trim().min(3, "Say why.").max(300) });
const PriceBody = z.object({ pricePaise: z.number().int().min(0).max(100_000), priceUsdCents: z.number().int().min(0).max(10_000) });
const uuid = new ParseUUIDPipe();

@Controller()
export class WalletController {
  constructor(private w: WalletService) {}
  @Get("orgs/:orgId/wallet") get(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.w.overview(u, o); }
  @Post("orgs/:orgId/wallet/topup") topUp(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(TopUpBody)) b: z.infer<typeof TopUpBody>, @Req() r: Request) { return this.w.topUp(u, o, b.amount, clientIp(r)); }
  @Put("orgs/:orgId/wallet/settings") settings(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(SettingsBody)) b: z.infer<typeof SettingsBody>, @Req() r: Request) { return this.w.settings(u, o, b, clientIp(r)); }
  @Post("platform/wallets/:orgId/adjust") adjust(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(AdjustBody)) b: z.infer<typeof AdjustBody>, @Req() r: Request) { return this.w.adjust(u, o, b, clientIp(r)); }
  @Get("platform/channel-prices") prices(@CurrentUser() u: AuthUser) { return this.w.prices(u); }
  @Put("platform/channel-prices/:kind") setPrice(@CurrentUser() u: AuthUser, @Param("kind") k: string, @Body(new Zod(PriceBody)) b: z.infer<typeof PriceBody>, @Req() r: Request) {
    if (k !== "sms" && k !== "whatsapp") throw new NotFoundException({ error: "not_found", message: "Unknown channel." });
    return this.w.setPrice(u, k, b, clientIp(r));
  }
}
