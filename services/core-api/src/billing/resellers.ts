import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { InvitationsService } from "../orgs/invitations.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { prorate } from "./money.js";
import { PlanService } from "./plans.js";
import { BillingService } from "./billing.js";

/**
 * SampMail Cloud resellers. An organisation applies with its brand; the platform team approves it. An approved reseller
 * on a paid plan creates client organisations, picks their plan and seats, and looks after them as an admin. SampMail
 * invoices the reseller (wholesale price) for all its clients with its own plan; the reseller bills its clients itself.
 */

const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "client";

@Injectable()
export class ResellerService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private plans: PlanService, private billing: BillingService, private invitations: InvitationsService) {}

  private requireCloud() {
    if (!this.plans.enabled) throw new NotFoundException({ error: "not_found", message: "Resellers are part of SampMail Cloud only." });
  }

  private async row(orgId: string) {
    return this.db.one("SELECT org_id, status, brand_name, brand_colour, support_email, portal_host, applied_at, decided_at, min_seats FROM resellers WHERE org_id = $1", [orgId]);
  }

  /** The reseller's own record, wholesale prices and its clients with what they cost and what they're charged. */
  async overview(user: AuthUser, orgId: string) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageReseller);
    const org = await this.db.one("SELECT reseller_org_id FROM organisations WHERE id = $1", [orgId]);
    const reseller = await this.row(orgId);
    const own = await this.plans.subscription(this.db.pool, orgId);
    // In the reseller's own billing currency.
    const prices = (await this.db.query(
      `SELECT id, name, price_confirmed, $1::text AS currency,
              CASE WHEN $1 = 'USD' THEN price_usd_cents ELSE price_paise END AS price_paise,
              CASE WHEN $1 = 'USD' THEN reseller_price_usd_cents ELSE reseller_price_paise END AS reseller_price_paise
         FROM plans WHERE active AND (CASE WHEN $1 = 'USD' THEN reseller_price_usd_cents ELSE reseller_price_paise END) IS NOT NULL ORDER BY sort, id`, [own.currency])).rows;
    const minimum = reseller ? { seats: await this.activeClientSeats(this.db.pool, orgId), min: reseller.min_seats ?? 0 } : null;
    return { reseller: reseller ?? null, isClient: !!org?.reseller_org_id, currency: own.currency, prices, minimum, ownPlan: { status: own.status, plan: own.plan_name, periodEnd: own.current_period_end }, clients: reseller ? await this.clientRows(orgId) : [] };
  }

  private async clientRows(orgId: string) {
    return (await this.db.query(
      `SELECT o.id, o.name, o.slug, o.created_at, s.plan_id, p.name AS plan_name, s.seats, s.status, s.pending_plan_id, s.pending_seats, s.client_price_paise,
              CASE WHEN s.currency = 'USD' THEN p.reseller_price_usd_cents ELSE p.reseller_price_paise END AS reseller_price_paise, s.currency, s.current_period_end,
              (SELECT count(*)::int FROM mailboxes b WHERE b.org_id = o.id) AS mailboxes,
              (SELECT count(*)::int FROM domains d WHERE d.org_id = o.id AND d.verified_at IS NOT NULL) AS domains,
              (SELECT count(*)::int FROM messages m WHERE m.org_id = o.id AND m.module_id IS NOT NULL AND m.created_at >= s.current_period_start AND m.status <> 'suppressed') AS sends,
              (SELECT u.email FROM memberships mm JOIN users u ON u.id = mm.user_id WHERE mm.org_id = o.id AND mm.role = 'owner' ORDER BY mm.created_at LIMIT 1) AS owner_email,
              (SELECT i.email FROM invitations i WHERE i.org_id = o.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() ORDER BY i.created_at DESC LIMIT 1) AS invited_email
         FROM organisations o JOIN subscriptions s ON s.org_id = o.id JOIN plans p ON p.id = s.plan_id
        WHERE o.reseller_org_id = $1 ORDER BY o.name`, [orgId])).rows;
  }

  async apply(user: AuthUser, orgId: string, b: Brand, ip: string | null) {
    this.requireCloud();
    if (await this.access.require(user, orgId, CAN.manageReseller) !== "owner") throw new ForbiddenException({ error: "forbidden", message: "Only an owner can apply to become a reseller." });
    const org = await this.db.one("SELECT reseller_org_id FROM organisations WHERE id = $1", [orgId]);
    if (org?.reseller_org_id) throw new ConflictException({ error: "is_client", message: "This organisation is a reseller's client, so it can't become a reseller itself." });
    try {
      const r = await this.db.one(
        `INSERT INTO resellers (org_id, status, brand_name, brand_colour, support_email, portal_host) VALUES ($1, 'pending', $2, $3, $4, $5)
         ON CONFLICT (org_id) DO NOTHING RETURNING org_id`, [orgId, b.brandName, b.brandColour, b.supportEmail, b.portalHost || null]);
      if (!r) throw new ConflictException({ error: "already_applied", message: "This organisation has already applied." });
    } catch (e) { throw hostTaken(e); }
    await this.audit.record({ orgId, actorId: user.id, action: "reseller.applied", target: b.brandName, ip });
    return this.overview(user, orgId);
  }

  async setBrand(user: AuthUser, orgId: string, b: Brand, ip: string | null) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageReseller);
    try {
      const r = await this.db.one("UPDATE resellers SET brand_name = $2, brand_colour = $3, support_email = $4, portal_host = $5, updated_at = now() WHERE org_id = $1 RETURNING org_id",
        [orgId, b.brandName, b.brandColour, b.supportEmail, b.portalHost || null]);
      if (!r) throw new NotFoundException({ error: "not_found", message: "This organisation isn't a reseller." });
    } catch (e) { throw hostTaken(e); }
    await this.audit.record({ orgId, actorId: user.id, action: "reseller.brand_updated", target: b.brandName, ip });
    return this.overview(user, orgId);
  }

  /** Throws unless the reseller may take on clients or change them (approved, and its own plan is paid up). */
  private async requireActive(c: { query: Db["query"] }, orgId: string) {
    const r = (await c.query("SELECT status, brand_name FROM resellers WHERE org_id = $1", [orgId])).rows[0];
    if (!r) throw new NotFoundException({ error: "not_found", message: "This organisation isn't a reseller." });
    if (r.status === "pending") throw new ConflictException({ error: "reseller_pending", message: "Your reseller application is waiting for approval by the SampMail team." });
    if (r.status === "suspended") throw new ConflictException({ error: "reseller_suspended", message: "Your reseller account is suspended. Contact SampMail." });
    const s = await this.plans.subscription(c as never, orgId, true);
    if (s.status !== "active") throw new ConflictException({ error: "reseller_plan", message: s.status === "past_due" ? "Pay your overdue invoice first; then you can add or change clients." : "Choose a paid plan for your own organisation first; clients are billed with it each month." });
    return { r, s };
  }

  async createClient(user: AuthUser, orgId: string, b: z.infer<typeof ClientBody>, ip: string | null) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageReseller);
    const out = await this.db.tx(async (c) => {
      const { r, s } = await this.requireActive(c, orgId);
      const p = await this.plan(c, b.planId, undefined, s.currency);
      let slug = slugify(b.name);
      if ((await c.query("SELECT 1 FROM organisations WHERE slug = $1", [slug])).rowCount) slug = `${slug}-${Math.random().toString(36).slice(2, 7)}`;
      const org = (await c.query("INSERT INTO organisations (name, slug, reseller_org_id) VALUES ($1, $2, $3) RETURNING id, name, slug", [b.name, slug, orgId])).rows[0];
      await c.query(
        `INSERT INTO subscriptions (org_id, plan_id, status, seats, current_period_start, current_period_end, client_price_paise, currency)
         VALUES ($1, $2, 'active', $3, $4, $5, $6, $7)`, [org.id, p.id, b.seats, s.current_period_start, s.current_period_end, b.clientPricePaise ?? null, s.currency]);
      // Charged now for the rest of the reseller's period; from then on it's on the reseller's monthly invoice.
      const now = new Date();
      const wholesale = await this.wholesale(c, orgId, await this.activeClientSeats(c, orgId, org.id) + b.seats);
      const price = wholesale ? p.reseller_price_paise : p.list_price ?? p.reseller_price_paise;
      const amount = prorate(b.seats * price, s.current_period_start, s.current_period_end, now);
      const inv = amount > 0 ? await this.billing.issue(c, orgId, [this.billing.clientLine(org.name, { name: p.name, price_paise: price, currency: s.currency }, b.seats, now, s.current_period_end, amount, " (from today to the end of your period)", !wholesale)], { start: now, end: s.current_period_end }) : null;
      await this.audit.record({ orgId, actorId: user.id, action: "reseller.client_created", target: org.name, detail: { plan: p.id, seats: b.seats, invoice: inv?.number ?? null }, ip }, c);
      await this.audit.record({ orgId: org.id, actorId: user.id, action: "org.created", target: org.slug, detail: { reseller: r.brand_name }, ip }, c);
      return { org, inv, brand: r.brand_name as string };
    });
    const invite = await this.invitations.create(user, out.org.id, { email: b.ownerEmail, role: "owner" }, ip, out.brand);
    return { client: out.org, invoice: out.inv, invitation: { email: invite.email, emailed: invite.emailed, emailProblem: invite.emailProblem, link: invite.link } };
  }

  async updateClient(user: AuthUser, orgId: string, clientId: string, b: z.infer<typeof ClientChange>, ip: string | null) {
    this.requireCloud();
    await this.access.require(user, orgId, CAN.manageReseller);
    const change = await this.db.tx(async (c) => {
      const { s } = await this.requireActive(c, orgId);
      const cs = (await c.query(
        `SELECT cs.*, o.name, p.name AS plan_name, CASE WHEN $3 = 'USD' THEN p.reseller_price_usd_cents ELSE p.reseller_price_paise END AS reseller_price_paise, CASE WHEN $3 = 'USD' THEN p.price_usd_cents ELSE p.price_paise END AS list_price FROM subscriptions cs JOIN organisations o ON o.id = cs.org_id JOIN plans p ON p.id = cs.plan_id
          WHERE cs.org_id = $1 AND o.reseller_org_id = $2 FOR UPDATE OF cs`, [clientId, orgId, s.currency])).rows[0];
      if (!cs) throw new NotFoundException({ error: "not_found", message: "Client not found." });
      if (b.clientPricePaise !== undefined) await c.query("UPDATE subscriptions SET client_price_paise = $2 WHERE org_id = $1", [clientId, b.clientPricePaise]);
      if (b.status && b.status !== cs.status) {
        await c.query("UPDATE subscriptions SET status = $2, updated_at = now() WHERE org_id = $1", [clientId, b.status]);
        await this.audit.record({ orgId: clientId, actorId: user.id, action: b.status === "active" ? "reseller.client_resumed" : "reseller.client_paused", ip }, c);
      }
      if (!b.planId && !b.seats) return { change: b.status ? b.status : "none", invoice: null };
      const p = await this.plan(c, b.planId ?? cs.plan_id, cs.plan_id, s.currency);
      const seats = b.seats ?? cs.seats;
      const boxes = (await c.query("SELECT count(*)::int AS n FROM mailboxes WHERE org_id = $1", [clientId])).rows[0].n;
      if (seats < boxes) throw new BadRequestException({ error: "too_few_seats", message: `${cs.name} has ${boxes} mailboxes, so it needs at least ${boxes} seats.`, fields: [{ field: "seats", problem: `At least ${boxes}.` }] });
      const others = await this.activeClientSeats(c, orgId, clientId);
      const wasWholesale = await this.wholesale(c, orgId, others + (cs.status === "active" ? cs.seats : 0));
      const isWholesale = await this.wholesale(c, orgId, others + seats);
      const oldPrice = wasWholesale ? cs.reseller_price_paise : cs.list_price ?? cs.reseller_price_paise;
      const newPrice = isWholesale ? p.reseller_price_paise : p.list_price ?? p.reseller_price_paise;
      const oldMonthly = cs.seats * oldPrice, newMonthly = seats * newPrice;
      // More seats on the same plan always apply now, even when reaching the reseller minimum makes them cheaper.
      if (newMonthly > oldMonthly || (p.id === cs.plan_id && seats > cs.seats)) {
        const diff = prorate(newMonthly - oldMonthly, s.current_period_start, s.current_period_end, new Date());
        const inv = diff > 0 ? await this.billing.issue(c, orgId, [this.billing.clientLine(cs.name, { name: p.name, price_paise: newPrice, currency: s.currency }, seats, new Date(), s.current_period_end, diff, ` (change from ${cs.plan_name}, ${cs.seats} users, for the rest of the period)`, !isWholesale)], { start: new Date(), end: s.current_period_end }) : null;
        await c.query("UPDATE subscriptions SET plan_id = $2, seats = $3, pending_plan_id = NULL, pending_seats = NULL, updated_at = now() WHERE org_id = $1", [clientId, p.id, seats]);
        return { change: "upgraded", invoice: inv };
      }
      if (p.id === cs.plan_id && seats === cs.seats) {
        await c.query("UPDATE subscriptions SET pending_plan_id = NULL, pending_seats = NULL WHERE org_id = $1", [clientId]);
        return { change: "none", invoice: null };
      }
      await c.query("UPDATE subscriptions SET pending_plan_id = $2, pending_seats = $3, updated_at = now() WHERE org_id = $1", [clientId, p.id, seats]);
      return { change: "scheduled", invoice: null };
    });
    await this.audit.record({ orgId, actorId: user.id, action: "reseller.client_changed", target: clientId, detail: { ...b, change: change.change }, ip });
    return { ...change, clients: await this.clientRows(orgId) };
  }

  /** A plan the reseller may put a client on; a retired plan only if the client already has it (`current`). */
  private async plan(c: { query: Db["query"] }, id: string, current: string | undefined, currency: string) {
    const p = (await c.query("SELECT id, name, CASE WHEN $2 = 'USD' THEN reseller_price_usd_cents ELSE reseller_price_paise END AS reseller_price_paise, CASE WHEN $2 = 'USD' THEN price_usd_cents ELSE price_paise END AS list_price, active FROM plans WHERE id = $1", [id, currency])).rows[0];
    if (!p) throw new NotFoundException({ error: "not_found", message: "No such plan." });
    if (!p.active && p.id !== current) throw new BadRequestException({ error: "plan_retired", message: `${p.name} isn't offered any more. Choose another plan.` });
    if (p.reseller_price_paise === null) throw new BadRequestException({ error: "not_resold", message: `${p.name} isn't sold through resellers. Ask SampMail to set it up for your client.` });
    return p as { id: string; name: string; reseller_price_paise: number; list_price: number | null };
  }

  /**
   * Wholesale prices hold while the reseller's active clients have at least its minimum seats (25 by default) in
   * total, counting the change being made; below that, clients are charged at list price.
   */
  private async wholesale(c: { query: Db["query"] }, resellerOrgId: string, seatsAfter: number) {
    const min = (await c.query("SELECT min_seats FROM resellers WHERE org_id = $1", [resellerOrgId])).rows[0]?.min_seats ?? 0;
    return seatsAfter >= min;
  }
  private async activeClientSeats(c: { query: Db["query"] }, resellerOrgId: string, except?: string) {
    return (await c.query("SELECT coalesce(sum(s.seats), 0)::int AS n FROM subscriptions s JOIN organisations o ON o.id = s.org_id WHERE o.reseller_org_id = $1 AND s.status = 'active' AND ($2::uuid IS NULL OR s.org_id <> $2)", [resellerOrgId, except ?? null])).rows[0].n as number;
  }

  /** The brand shown on a reseller's own web address (public: the sign-in page needs it). Suspended resellers have none. */
  async brandFor(host: string) {
    this.requireCloud();
    const r = await this.db.one("SELECT brand_name, brand_colour, support_email FROM resellers WHERE portal_host = $1 AND status = 'active'", [host.toLowerCase().replace(/:\d+$/, "")]);
    // Not an error when there's none: the web app asks on every address it's served from.
    return { brand: r ? { name: r.brand_name, colour: r.brand_colour, supportEmail: r.support_email } : null };
  }

  async platformList(user: AuthUser) {
    await this.billing.requirePlatform(user);
    return (await this.db.query(
      `SELECT r.org_id, o.name AS org_name, r.status, r.brand_name, r.support_email, r.portal_host, r.applied_at, r.decided_at,
              (SELECT count(*)::int FROM organisations c WHERE c.reseller_org_id = r.org_id) AS clients, r.min_seats,
              (SELECT coalesce(sum(s.seats), 0)::int FROM subscriptions s JOIN organisations c ON c.id = s.org_id WHERE c.reseller_org_id = r.org_id AND s.status = 'active') AS client_seats
         FROM resellers r JOIN organisations o ON o.id = r.org_id ORDER BY r.status = 'pending' DESC, r.applied_at DESC`)).rows;
  }

  async platformDecide(user: AuthUser, orgId: string, status: "active" | "suspended", ip: string | null) {
    await this.billing.requirePlatform(user);
    const r = await this.db.one("UPDATE resellers SET status = $2, decided_at = now(), decided_by = $3, updated_at = now() WHERE org_id = $1 RETURNING brand_name", [orgId, status, user.id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "No such reseller." });
    await this.audit.record({ orgId, actorId: user.id, action: status === "active" ? "reseller.approved" : "reseller.suspended", target: r.brand_name, ip });
    return { orgId, status };
  }
}

const hostTaken = (e: unknown) => (e as { code?: string }).code === "23505" ? new ConflictException({ error: "host_taken", message: "Another reseller already uses this web address.", fields: [{ field: "portalHost", problem: "Already in use." }] }) : e;

const uuid = new ParseUUIDPipe();
const BrandBody = z.object({
  brandName: z.string().trim().min(2, "Enter the name your clients know you by.").max(80),
  brandColour: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Use a colour like #315CF5."),
  supportEmail: z.email("Enter the email your clients write to for help.").max(254).transform((s) => s.toLowerCase()),
  portalHost: z.string().trim().toLowerCase().regex(/^$|^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Enter a web address like mail.yourcompany.in, without https://.").nullable().optional(),
});
type Brand = z.infer<typeof BrandBody>;
const price = z.number().int().min(0).max(100_000_00);
const ClientBody = z.object({
  name: z.string().trim().min(2, "Enter the client's organisation name.").max(120),
  ownerEmail: z.email("Enter the email of the person who will own this organisation.").max(254).transform((s) => s.toLowerCase()),
  planId: z.string().min(1).max(40),
  seats: z.number().int().min(1).max(100_000),
  clientPricePaise: price.nullable().optional(),
});
const ClientChange = z.object({
  planId: z.string().min(1).max(40).optional(),
  seats: z.number().int().min(1).max(100_000).optional(),
  clientPricePaise: price.nullable().optional(),
  status: z.enum(["active", "suspended"]).optional(),
});
const DecideBody = z.object({ status: z.enum(["active", "suspended"]) });

@Controller()
export class ResellerController {
  constructor(private r: ResellerService) {}
  @Public() @Get("brand") brand(@Query("host") host: string) {
    if (!host || host.length > 260) throw new BadRequestException({ error: "invalid_request", message: "host is required." });
    return this.r.brandFor(host);
  }
  @Get("orgs/:orgId/reseller") overview(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.r.overview(u, o); }
  @Post("orgs/:orgId/reseller") apply(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(BrandBody)) b: Brand, @Req() q: Request) { return this.r.apply(u, o, b, clientIp(q)); }
  @Put("orgs/:orgId/reseller") brandUpdate(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(BrandBody)) b: Brand, @Req() q: Request) { return this.r.setBrand(u, o, b, clientIp(q)); }
  @Post("orgs/:orgId/reseller/clients") create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(ClientBody)) b: z.infer<typeof ClientBody>, @Req() q: Request) { return this.r.createClient(u, o, b, clientIp(q)); }
  @Put("orgs/:orgId/reseller/clients/:clientId") change(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("clientId", uuid) c: string, @Body(new Zod(ClientChange)) b: z.infer<typeof ClientChange>, @Req() q: Request) { return this.r.updateClient(u, o, c, b, clientIp(q)); }
  @Get("platform/resellers") list(@CurrentUser() u: AuthUser) { return this.r.platformList(u); }
  @Post("platform/resellers/:orgId/status") @HttpCode(200) decide(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(DecideBody)) b: z.infer<typeof DecideBody>, @Req() q: Request) { return this.r.platformDecide(u, o, b.status, clientIp(q)); }
}
