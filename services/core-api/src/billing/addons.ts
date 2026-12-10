import { BadRequestException, Body, ConflictException, Controller, Get, Injectable, NotFoundException, Param, ParseUUIDPipe, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { BillingService } from "./billing.js";
import { cycleMonths, PlanService } from "./plans.js";
import { prorate } from "./money.js";

/**
 * Add-ons on a paid Cloud plan: extra sends, mailbox storage, a dedicated sending IP and AI actions. More applies at
 * once and the rest of the period is charged now; less waits for the end of the period that's already paid for.
 * Prices are per month, in the organisation's billing currency, and Super Admin sets them.
 */

export type AddonKind = "sends" | "storage" | "ip" | "ai";
const uuid = new ParseUUIDPipe({ version: "4" });

@Injectable()
export class AddonsService {
  constructor(private db: Db, private plans: PlanService, private billing: BillingService, private access: AccessService, private audit: AuditService) {}

  private cloud() { if (!this.plans.enabled) throw new NotFoundException({ error: "not_found", message: "Add-ons are part of SampMail Cloud." }); }

  /** The add-ons on offer with this organisation's price, what it has, and whether it can buy each. */
  async list(user: AuthUser, orgId: string) {
    this.cloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const s = await this.plans.subscription(this.db.pool, orgId);
    const rows = (await this.db.query(
      `SELECT p.kind, p.name, p.unit, p.unit_size, p.per_seat, p.max_quantity, p.plans,
              CASE WHEN $2 = 'USD' THEN p.price_usd_cents ELSE p.price_paise END AS price,
              coalesce(a.quantity, 0) AS quantity, a.pending_quantity, coalesce(a.assigned, '{}') AS assigned
         FROM addon_prices p LEFT JOIN org_addons a ON a.kind = p.kind AND a.org_id = $1
        WHERE p.active OR coalesce(a.quantity, 0) > 0 ORDER BY p.sort`, [orgId, s.currency])).rows;
    const paid = s.status === "active" || s.status === "past_due";
    return {
      currency: s.currency, seats: s.seats, cycle: s.billing_cycle, periodEnd: s.current_period_end,
      addons: rows.map((r) => ({
        kind: r.kind, name: r.name, unit: r.unit, unitSize: r.unit_size, perSeat: r.per_seat, price: r.price, maxQuantity: r.max_quantity,
        quantity: r.quantity, pendingQuantity: r.pending_quantity, assigned: r.assigned,
        available: paid && !s.reseller_org_id && (!r.plans || r.plans.includes(s.plan_id)),
        reason: s.reseller_org_id ? "Your plan is managed by your provider." : !paid ? "Add-ons go with a paid plan." : r.plans && !r.plans.includes(s.plan_id) ? `Available on ${r.plans.map((x: string) => x[0].toUpperCase() + x.slice(1)).join(" and ")}.` : null,
      })),
    };
  }

  async set(user: AuthUser, orgId: string, kind: AddonKind, quantity: number, ip: string | null) {
    this.cloud();
    await this.access.require(user, orgId, CAN.manageBilling);
    const r = await this.db.tx(async (c) => {
      const s = await this.plans.subscription(c, orgId, true);
      if (s.reseller_org_id) throw new ConflictException({ error: "managed_by_reseller", message: `Your plan is managed by ${s.brand_name}. Contact them at ${s.support_email} for add-ons.` });
      const p = (await c.query(`SELECT *, CASE WHEN $2 = 'USD' THEN price_usd_cents ELSE price_paise END AS price FROM addon_prices WHERE kind = $1`, [kind, s.currency])).rows[0];
      if (!p) throw new NotFoundException({ error: "not_found", message: "No such add-on." });
      const have = (await c.query("SELECT quantity, pending_quantity FROM org_addons WHERE org_id = $1 AND kind = $2 FOR UPDATE", [orgId, kind])).rows[0];
      const current = have?.quantity ?? 0;
      if (quantity > current) {
        if (!p.active) throw new BadRequestException({ error: "addon_retired", message: `${p.name} isn't offered any more.` });
        if (s.status !== "active") throw new ConflictException({ error: s.status === "past_due" ? "overdue" : "plan_needed", message: s.status === "past_due" ? "Pay the overdue invoice first; then you can add more." : "Add-ons go with a paid plan. Choose a plan first." });
        if (p.plans && !p.plans.includes(s.plan_id)) throw new BadRequestException({ error: "plan_feature", message: `${p.name} is available on ${p.plans.join(" and ")} plans.` });
      }
      if (quantity > p.max_quantity) throw new BadRequestException({ error: "too_many", message: `At most ${p.max_quantity} of ${p.name.toLowerCase()}. For more, talk to us.`, fields: [{ field: "quantity", problem: `At most ${p.max_quantity}.` }] });
      const save = (q: number, pending: number | null) => c.query(
        `INSERT INTO org_addons (org_id, kind, quantity, pending_quantity) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, kind) DO UPDATE SET quantity = $3, pending_quantity = $4, updated_at = now()`, [orgId, kind, q, pending]);
      if (quantity > current) {
        const months = cycleMonths(s.billing_cycle);
        const now = new Date();
        const amount = prorate((quantity - current) * (p.per_seat ? s.seats : 1) * p.price * months, s.current_period_start, s.current_period_end, now);
        const inv = amount > 0 ? await this.billing.issue(c, orgId, [this.billing.addonLine(p, quantity - current, s.seats, now, s.current_period_end, months, s.currency, amount, " (from today to the end of your period)")], { start: now, end: s.current_period_end }) : null;
        await save(quantity, null);
        return { change: "added", invoice: inv };
      }
      if (quantity === current) { if (have?.pending_quantity != null) await save(current, null); return { change: "none", invoice: null }; }
      await save(current, quantity);
      return { change: "scheduled", invoice: null };
    });
    await this.audit.record({ orgId, actorId: user.id, action: "billing.addon_changed", target: kind, detail: { quantity, change: r.change, invoice: r.invoice?.number ?? null }, ip });
    return { ...(await this.list(user, orgId)), change: r.change, invoice: r.invoice };
  }
}

@Controller()
export class AddonsController {
  constructor(private a: AddonsService) {}
  @Get("orgs/:orgId/billing/addons") list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.a.list(u, o); }
  @Put("orgs/:orgId/billing/addons/:kind") set(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("kind", new Zod(z.enum(["sends", "storage", "ip", "ai"]))) k: AddonKind,
    @Body(new Zod(z.object({ quantity: z.number().int().min(0).max(100_000) }))) b: { quantity: number }, @Req() r: Request) { return this.a.set(u, o, k, b.quantity, clientIp(r)); }
}

