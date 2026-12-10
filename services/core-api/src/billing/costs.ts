import { Controller, Get, Injectable, Param, ParseUUIDPipe } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { CurrentUser, type AuthUser } from "../common/auth.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { PlanService, rateSql, type Cycle } from "./plans.js";

export interface Insight { id: string; tone: "save" | "warn" | "info"; title: string; detail: string; saveMinor: number | null; route: string | null }

/**
 * Cost intelligence: what the organisation pays, what it uses, where the money goes (sends by application, shared
 * fairly), how the month is heading, and plain suggestions to spend less. Every number comes from the subscription,
 * add-ons and real sending history; suggestions are rules with the arithmetic shown, not guesses.
 */
@Injectable()
export class CostService {
  constructor(private db: Db, private access: AccessService, private plans: PlanService) {}

  async costs(user: AuthUser, orgId: string, now = new Date()) {
    await this.access.require(user, orgId, CAN.manageBilling);
    const cloud = this.plans.enabled;
    let plan: null | { id: string; name: string; seats: number; minSeats: number; cycle: Cycle; currency: string; ratePerSeat: number | null; monthly: number | null; addons: { name: string; quantity: number; monthly: number }[]; addonsMonthly: number; total: number | null; status: string } = null;
    let windowStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    let windowEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    let includedSends: number | null = null, aiIncluded: number | null = null;
    if (cloud) {
      const s = await this.plans.subscription(this.db.pool, orgId);
      const e = (await this.plans.entitlements(this.db.pool, orgId))!;
      windowStart = e.windowStart; windowEnd = e.windowEnd; includedSends = e.includedSends; aiIncluded = e.aiActions;
      const rate = (await this.db.one(`SELECT ${rateSql("$2", "$3")} AS r FROM plans p WHERE p.id = $1`, [s.plan_id, s.currency, s.billing_cycle]))?.r;
      const ratePerSeat = rate == null ? null : Number(s.client_price_paise ?? rate);
      const addons = (await this.db.query(
        `SELECT a.name, o.quantity, a.per_seat, CASE WHEN $2 = 'USD' THEN a.price_usd_cents ELSE a.price_paise END AS price
           FROM org_addons o JOIN addon_prices a ON a.kind = o.kind WHERE o.org_id = $1 AND o.quantity > 0 ORDER BY a.sort`, [orgId, s.currency])).rows
        .map((a) => ({ name: a.name as string, quantity: a.quantity as number, monthly: Number(a.price ?? 0) * a.quantity * (a.per_seat ? s.seats : 1) }));
      const addonsMonthly = addons.reduce((x, a) => x + a.monthly, 0);
      const monthly = ratePerSeat == null ? null : ratePerSeat * s.seats;
      plan = { id: s.plan_id, name: s.plan_name, seats: s.seats, minSeats: s.min_seats ?? 1, cycle: s.billing_cycle, currency: s.currency, ratePerSeat, monthly, addons, addonsMonthly, total: monthly == null ? null : monthly + addonsMonthly, status: e.status };
    }

    const span = windowEnd.getTime() - windowStart.getTime();
    const elapsed = Math.min(1, Math.max(0, (now.getTime() - windowStart.getTime()) / span));
    const u = (await this.db.query(
      `SELECT count(*) FILTER (WHERE status <> 'suppressed')::int AS sends,
              count(*) FILTER (WHERE status IN ('bounced', 'complained'))::int AS bounced,
              count(*) FILTER (WHERE status = 'suppressed')::int AS suppressed
         FROM messages WHERE org_id = $1 AND module_id IS NOT NULL AND created_at >= $2`, [orgId, windowStart])).rows[0];
    const ai = (await this.db.one("SELECT count(*)::int AS n FROM ai_requests WHERE org_id = $1 AND created_at >= $2", [orgId, windowStart]))!.n as number;
    const boxes = (await this.db.query(
      `SELECT m.address, m.created_at, max(w.last_seen_at) AS seen FROM mailboxes m LEFT JOIN webmail_sessions w ON w.mailbox_id = m.id
        WHERE m.org_id = $1 AND m.status = 'active' GROUP BY m.id ORDER BY m.address`, [orgId])).rows;
    const idleSince = new Date(now.getTime() - 30 * 864e5);
    const idle = boxes.filter((b) => new Date(b.created_at) < idleSince && (!b.seen || new Date(b.seen) < idleSince)).map((b) => b.address as string);
    const projected = elapsed > 0.03 ? Math.round(u.sends / elapsed) : null;

    // Where the money goes: sends by application this window, with the plan's cost shared by each one's part.
    const modules = (await this.db.query(
      `SELECT coalesce(mo.name, 'Deleted application') AS name, mo.slug, count(*)::int AS sends,
              count(*) FILTER (WHERE m.status IN ('bounced', 'complained'))::int AS bounced
         FROM messages m LEFT JOIN mail_modules mo ON mo.id = m.module_id
        WHERE m.org_id = $1 AND m.module_id IS NOT NULL AND m.created_at >= $2 AND m.status <> 'suppressed'
        GROUP BY mo.name, mo.slug ORDER BY sends DESC LIMIT 20`, [orgId, windowStart])).rows;
    const shareBase = plan?.total ?? null;
    const byModule = modules.map((m) => ({ name: m.name as string, slug: m.slug as string | null, sends: m.sends as number, bounced: m.bounced as number,
      share: u.sends ? Math.round((m.sends / u.sends) * 1000) / 10 : 0, costShare: shareBase != null && u.sends ? Math.round(shareBase * (m.sends / u.sends)) : null }));

    // Six months of sending and of invoices, oldest first.
    const months = (await this.db.query(
      `WITH m AS (SELECT generate_series(date_trunc('month', $2::timestamptz) - interval '5 months', date_trunc('month', $2::timestamptz), interval '1 month') AS start)
       SELECT to_char(m.start, 'YYYY-MM') AS month,
              (SELECT count(*)::int FROM messages x WHERE x.org_id = $1 AND x.module_id IS NOT NULL AND x.status <> 'suppressed' AND x.created_at >= m.start AND x.created_at < m.start + interval '1 month') AS sends,
              (SELECT coalesce(sum(total_paise), 0)::bigint FROM invoices i WHERE i.org_id = $1 AND i.status <> 'void' AND i.issued_at >= m.start AND i.issued_at < m.start + interval '1 month') AS invoiced
         FROM m ORDER BY m.start`, [orgId, now])).rows.map((r) => ({ month: r.month as string, sends: r.sends as number, invoiced: Number(r.invoiced) }));

    const insights: Insight[] = [];
    const cur = plan?.currency ?? "INR";
    if (plan && plan.ratePerSeat != null) {
      const needed = Math.max(boxes.length, plan.minSeats, 1);
      if (plan.seats > needed) {
        const spare = plan.seats - needed;
        insights.push({ id: "spare-seats", tone: "save", title: `${spare} paid seat${spare === 1 ? "" : "s"} without a mailbox`, detail: `You pay for ${plan.seats} seats and have ${boxes.length} mailbox${boxes.length === 1 ? "" : "es"}. Lower the seats in Billing, or create the mailboxes you planned.`, saveMinor: spare * plan.ratePerSeat, route: "billing" });
      }
      if (plan.cycle === "monthly") {
        const yearly = (await this.db.one(`SELECT ${rateSql("$2", "'yearly'")} AS r FROM plans p WHERE p.id = $1`, [plan.id, cur]))?.r;
        if (yearly != null && Number(yearly) < plan.ratePerSeat) insights.push({ id: "yearly", tone: "save", title: "Yearly billing costs less", detail: `${plan.name} is ${fmt(Number(yearly), cur)} a seat a month on yearly billing instead of ${fmt(plan.ratePerSeat, cur)}.`, saveMinor: (plan.ratePerSeat - Number(yearly)) * plan.seats, route: "billing" });
      }
    }
    if (idle.length) insights.push({ id: "idle", tone: "info", title: `${idle.length} mailbox${idle.length === 1 ? "" : "es"} not opened in SampMail for 30 days`, detail: `${idle.slice(0, 5).join(", ")}${idle.length > 5 ? "…" : ""}. Mail apps on phones and computers aren't counted, so check before removing anyone.`, saveMinor: plan?.ratePerSeat != null ? idle.length * plan.ratePerSeat : null, route: "accounts" });
    if (includedSends != null && projected != null && projected > includedSends) {
      const over = projected - includedSends;
      const pack = (await this.db.one(`SELECT unit_size, CASE WHEN $1 = 'USD' THEN price_usd_cents ELSE price_paise END AS price FROM addon_prices WHERE kind = 'sends' AND active`, [cur]));
      const packs = pack ? Math.ceil(over / pack.unit_size) : null;
      insights.push({ id: "sends-over", tone: "warn", title: "On course to run out of sends this month", detail: `${u.sends.toLocaleString("en-IN")} sent so far; at this pace about ${projected.toLocaleString("en-IN")} by ${windowEnd.toISOString().slice(0, 10)}, over the ${includedSends.toLocaleString("en-IN")} included.${packs && pack.price != null ? ` ${packs} extra-sends pack${packs === 1 ? "" : "s"} (${fmt(Number(pack.price) * packs, cur)} a month) would cover it.` : ""}`, saveMinor: null, route: "billing" });
    } else if (includedSends && projected != null && projected < includedSends * 0.25 && plan && plan.id !== "starter") {
      insights.push({ id: "sends-low", tone: "info", title: "You use a small part of your sends", detail: `About ${projected.toLocaleString("en-IN")} of ${includedSends.toLocaleString("en-IN")} this month. If you chose ${plan.name} for sending, a smaller plan may do.`, saveMinor: null, route: "billing" });
    }
    if (u.sends >= 50 && u.bounced / u.sends > 0.03)
      insights.push({ id: "bounces", tone: "warn", title: `${Math.round((u.bounced / u.sends) * 100)}% of this month's mail bounced or was marked spam`, detail: "Each one uses a send and hurts delivery. Clean old addresses from your lists and confirm new sign-ups.", saveMinor: null, route: "delivery" });
    if (aiIncluded != null && ai > aiIncluded * 0.9) insights.push({ id: "ai", tone: "warn", title: "AI actions almost used up", detail: `${ai.toLocaleString("en-IN")} of ${aiIncluded.toLocaleString("en-IN")} this month.`, saveMinor: null, route: "billing" });
    if (!insights.length) insights.push({ id: "fine", tone: "info", title: "Nothing to change", detail: "Seats, sending and AI use fit what you pay for.", saveMinor: null, route: null });

    return {
      product: cloud ? "cloud" : "core", plan, window: { start: windowStart, end: windowEnd, elapsed: Math.round(elapsed * 100) },
      usage: { sends: u.sends, projectedSends: projected, includedSends, bounced: u.bounced, suppressed: u.suppressed, ai, aiIncluded, mailboxes: boxes.length, idleMailboxes: idle.length },
      perThousand: plan?.total != null && (projected ?? u.sends) > 0 ? Math.round((plan.total / Math.max(projected ?? u.sends, 1)) * 1000) : null,
      byModule, months, insights,
      possibleSavingMinor: insights.reduce((x, i) => x + (i.tone === "save" && i.saveMinor ? i.saveMinor : 0), 0),
    };
  }
}

const fmt = (minor: number, cur: string) => (cur === "USD" ? `US$${(minor / 100).toFixed(2)}` : `₹${(minor / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);

@Controller()
export class CostController {
  constructor(private c: CostService) {}
  @Get("orgs/:orgId/costs") costs(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string) { return this.c.costs(u, o); }
}
