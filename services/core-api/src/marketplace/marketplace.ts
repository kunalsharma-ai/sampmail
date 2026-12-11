import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { AccessService, CAN, type Permission } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { PlatformAccess } from "../platform/staff.js";
import { DesignBody, DesignsService } from "../designs/designs.js";
import { AutomationBody, AutomationService } from "../automation/automation.js";
import { AppBody, StudioService } from "../ai/studio.js";
import { SetupService } from "../workspace/setup.js";
import { CATALOGUE, type CatalogueItem, type Kind } from "./catalogue.js";

const NEEDS: Record<Kind, Permission> = { design: CAN.manageTemplates, automation: CAN.manageAutomation, ai_app: CAN.useAi, blueprint: CAN.manageSettings };
const ROUTE: Record<Kind, string> = { design: "templates", automation: "automation", ai_app: "ai", blueprint: "setup" };
const CATEGORIES = ["Onboarding", "Newsletters", "Transactional", "Market research", "Ecommerce", "Retention", "Healthcare", "Education", "Finance", "Recruitment", "AI apps", "Other"];

const InstallBody = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  moduleId: z.uuid().optional(), listId: z.uuid().optional(), domain: z.string().trim().toLowerCase().max(253).optional(),
});
const PublishBody = z.object({
  kind: z.enum(["design", "automation", "ai_app"]), sourceId: z.uuid(),
  title: z.string().trim().min(3, "Give it a title.").max(80), summary: z.string().trim().min(10, "Say in a sentence what it does.").max(300),
  category: z.enum(CATEGORIES as [string, ...string[]]),
});
const ReviewBody = z.object({ rating: z.number().int().min(1).max(5), body: z.string().trim().max(1000).default("") });
const DecideBody = z.discriminatedUnion("approve", [z.object({ approve: z.literal(true) }), z.object({ approve: z.literal(false), reason: z.string().trim().min(3, "Say why, for the publisher.").max(300) })]);

interface Listing extends CatalogueItem { publisher: string; builtIn: boolean; installs: number; rating: number | null; reviews: number }

/**
 * The marketplace: ready-made designs, automation recipes, AI apps and Business Blueprints, from SampMail and from
 * other organisations (reviewed by the platform team first). Installing makes a real copy in the organisation:
 * automations arrive as drafts, so nothing sends until someone switches them on. Published items never carry
 * secrets, lists, sending modules or the publisher's own addresses.
 */
@Injectable()
export class MarketplaceService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private staff: PlatformAccess,
    private designs: DesignsService, private automations: AutomationService, private studio: StudioService, private setup: SetupService) {}

  private async community(where: string, params: unknown[]) {
    return (await this.db.query(`SELECT id, kind, title, summary, category, payload, publisher_name, status, reject_reason, created_at FROM marketplace_listings WHERE ${where} ORDER BY created_at DESC LIMIT 200`, params)).rows;
  }

  private async withStats(items: (CatalogueItem & { publisher: string; builtIn: boolean })[]): Promise<Listing[]> {
    const ids = items.map((i) => i.id);
    const inst = new Map((await this.db.query("SELECT listing, count(*)::int AS n FROM marketplace_installs WHERE listing = ANY($1) GROUP BY listing", [ids])).rows.map((r) => [r.listing, r.n as number]));
    const rev = new Map((await this.db.query("SELECT listing, round(avg(rating), 1)::float AS r, count(*)::int AS n FROM marketplace_reviews WHERE listing = ANY($1) GROUP BY listing", [ids])).rows.map((r) => [r.listing, r]));
    return items.map((i) => ({ ...i, installs: inst.get(i.id) ?? 0, rating: rev.get(i.id)?.r ?? null, reviews: rev.get(i.id)?.n ?? 0 }));
  }

  async browse(q: { kind?: string; category?: string; q?: string }) {
    const built = CATALOGUE.map((c) => ({ ...c, publisher: "SampMail", builtIn: true }));
    const comm = (await this.community("status = 'approved'", [])).map((r) => ({ id: r.id, kind: r.kind, title: r.title, summary: r.summary, category: r.category, payload: r.payload, publisher: r.publisher_name, builtIn: false }));
    const needle = q.q?.trim().toLowerCase();
    const all = [...built, ...comm].filter((i) => (!q.kind || i.kind === q.kind) && (!q.category || i.category === q.category) && (!needle || `${i.title} ${i.summary} ${i.category}`.toLowerCase().includes(needle)));
    const items = await this.withStats(all);
    return { items: items.sort((a, b) => Number(b.builtIn) - Number(a.builtIn) || b.installs - a.installs || a.title.localeCompare(b.title)), categories: CATEGORIES };
  }

  private async find(id: string): Promise<CatalogueItem & { publisher: string; builtIn: boolean }> {
    const c = CATALOGUE.find((x) => x.id === id);
    if (c) return { ...c, publisher: "SampMail", builtIn: true };
    if (/^[0-9a-f-]{36}$/i.test(id)) {
      const r = (await this.community("id = $1 AND status = 'approved'", [id]))[0];
      if (r) return { id: r.id, kind: r.kind, title: r.title, summary: r.summary, category: r.category, payload: r.payload, publisher: r.publisher_name, builtIn: false };
    }
    throw new NotFoundException({ error: "not_found", message: "That item isn't in the marketplace." });
  }

  async one(id: string) {
    const [item] = await this.withStats([await this.find(id)]);
    const reviews = (await this.db.query(
      `SELECT r.rating, r.body, r.created_at, coalesce(u.name, 'Someone') AS by, o.name AS org FROM marketplace_reviews r JOIN users u ON u.id = r.user_id JOIN organisations o ON o.id = r.org_id
        WHERE r.listing = $1 ORDER BY r.created_at DESC LIMIT 20`, [id])).rows;
    return { ...item, reviewList: reviews };
  }

  async install(user: AuthUser, orgId: string, id: string, b: z.infer<typeof InstallBody>, ip: string | null) {
    const item = await this.find(id);
    await this.access.require(user, orgId, NEEDS[item.kind]);
    const p = item.payload as Record<string, any>;
    const name = b.name || item.title;
    let target: string;
    if (item.kind === "design") {
      const body = DesignBody.parse({ name, kind: p.kind, doc: p.doc, sample: p.sample ?? {}, note: `From the marketplace: ${item.title}` });
      target = await this.uniqueName(name, (n) => this.designs.create(user, orgId, { ...body, name: n }, ip).then((d: { id: string }) => d.id));
    } else if (item.kind === "automation") {
      if (!b.moduleId) throw new BadRequestException({ error: "module_needed", message: "Choose which application sends its emails.", fields: [{ field: "moduleId", problem: "Choose one." }] });
      if (p.trigger === "list_joined" && !b.listId) throw new BadRequestException({ error: "list_needed", message: "Choose the list that starts it.", fields: [{ field: "listId", problem: "Choose one." }] });
      const trigger = p.trigger === "list_joined" ? { type: "list_joined", listId: b.listId } : { type: "event", event: p.event };
      const body = AutomationBody.parse({ name, trigger, moduleId: b.moduleId, steps: p.steps });
      target = (await this.automations.create(user, orgId, body, ip) as { id: string }).id;
    } else if (item.kind === "ai_app") {
      const base = AppBody.parse({ ...p, name, slug: undefined, modelId: null });
      target = await this.uniqueName(name, (n) => this.studio.save(user, orgId, null, { ...base, name: n, slug: slug(n) }, ip).then((a: { id: string }) => a.id));
    } else {
      target = (await this.setup.fromBlueprint(user, orgId, p.blueprint, b.domain || null) as { id: string }).id;
    }
    await this.db.query("INSERT INTO marketplace_installs (listing, org_id, installed_by, target_id) VALUES ($1, $2, $3, $4)", [item.id, orgId, user.id, target]);
    await this.audit.record({ orgId, actorId: user.id, action: "marketplace.installed", target: item.title, detail: { listing: item.id, kind: item.kind }, ip });
    return { installed: true, kind: item.kind, id: target, route: ROUTE[item.kind], note: item.kind === "automation" ? "Added as a draft: check the emails, then switch it on." : null };
  }

  /** Tries the name, then "name (2)", "name (3)"… when the organisation already has one. */
  private async uniqueName(name: string, make: (n: string) => Promise<string>) {
    for (let i = 1; i <= 20; i++) {
      const n = i === 1 ? name : `${name} (${i})`;
      try { return await make(n); }
      catch (e) { const err = (e as { response?: { error?: string; fields?: unknown } }).response; if (err?.error === "name_taken" || (err?.error === "invalid" && JSON.stringify(err).includes("slug")) || /already/.test((e as Error).message)) continue; throw e; }
    }
    throw new ConflictException({ error: "name_taken", message: "Choose another name." });
  }

  async installed(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.db.query(
      `SELECT i.listing, i.target_id, i.created_at, coalesce(u.name, u.email) AS by FROM marketplace_installs i LEFT JOIN users u ON u.id = i.installed_by WHERE i.org_id = $1 ORDER BY i.created_at DESC LIMIT 100`, [orgId])).rows;
  }

  async review(user: AuthUser, orgId: string, id: string, b: z.infer<typeof ReviewBody>, ip: string | null) {
    await this.access.require(user, orgId, CAN.view);
    const item = await this.find(id);
    if (!(await this.db.one("SELECT 1 FROM marketplace_installs WHERE listing = $1 AND org_id = $2", [item.id, orgId]))) throw new ForbiddenException({ error: "not_installed", message: "Install it first, then tell others what you think." });
    await this.db.query(`INSERT INTO marketplace_reviews (listing, org_id, user_id, rating, body) VALUES ($1, $2, $3, $4, $5)
                         ON CONFLICT (listing, user_id) DO UPDATE SET rating = $4, body = $5, org_id = $2, created_at = now()`, [item.id, orgId, user.id, b.rating, b.body]);
    await this.audit.record({ orgId, actorId: user.id, action: "marketplace.reviewed", target: item.title, detail: { rating: b.rating }, ip });
    return this.one(item.id);
  }

  // ---- publishing

  async publish(user: AuthUser, orgId: string, b: z.infer<typeof PublishBody>, ip: string | null) {
    await this.access.require(user, orgId, NEEDS[b.kind]);
    await this.access.require(user, orgId, CAN.manageSettings);
    let payload: Record<string, unknown>;
    if (b.kind === "design") {
      const d = await this.db.one("SELECT kind, doc, sample FROM design_templates WHERE id = $1 AND org_id = $2", [b.sourceId, orgId]);
      if (!d) throw new NotFoundException({ error: "not_found", message: "Template not found." });
      payload = { kind: d.kind, doc: d.doc, sample: d.sample };
    } else if (b.kind === "automation") {
      const a = await this.db.one("SELECT trigger_type, event_name, steps FROM automations WHERE id = $1 AND org_id = $2", [b.sourceId, orgId]);
      if (!a) throw new NotFoundException({ error: "not_found", message: "Automation not found." });
      if ((a.steps as { type: string; to?: string }[]).some((s) => s.type === "email" && s.to && s.to !== "contact"))
        throw new BadRequestException({ error: "private_address", message: "It emails your team at a fixed address. Remove that step (or copy the automation without it) before publishing." });
      payload = { trigger: a.trigger_type, ...(a.event_name ? { event: a.event_name } : {}), steps: a.steps };
    } else {
      const a = await this.db.one("SELECT name, description, colour, inputs, instructions, output, temperature FROM ai_apps WHERE id = $1 AND org_id = $2", [b.sourceId, orgId]);
      if (!a) throw new NotFoundException({ error: "not_found", message: "App not found." });
      // Knowledge base and model choice belong to the publisher's organisation.
      payload = { name: a.name, description: a.description, colour: a.colour, inputs: a.inputs, instructions: a.instructions, output: a.output, useKnowledge: false, kbTags: [], temperature: Number(a.temperature) };
    }
    const org = await this.db.one("SELECT name FROM organisations WHERE id = $1", [orgId]);
    const r = await this.db.one(
      `INSERT INTO marketplace_listings (kind, title, summary, category, payload, publisher_org_id, publisher_name, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, status`,
      [b.kind, b.title, b.summary, b.category, JSON.stringify(payload), orgId, org!.name, user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "marketplace.submitted", target: b.title, ip });
    return { id: r!.id, status: r!.status, message: "Sent for review. SampMail's team checks every listing before others can see it." };
  }

  async mine(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const rows = await this.community("publisher_org_id = $1", [orgId]);
    const stats = await this.withStats(rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, summary: r.summary, category: r.category, payload: {}, publisher: r.publisher_name, builtIn: false })));
    return rows.map((r, i) => ({ id: r.id, kind: r.kind, title: r.title, status: r.status, rejectReason: r.reject_reason, createdAt: r.created_at, installs: stats[i].installs, rating: stats[i].rating }));
  }

  async withdraw(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageSettings);
    const r = await this.db.one("UPDATE marketplace_listings SET status = 'withdrawn' WHERE id = $1 AND publisher_org_id = $2 AND status <> 'withdrawn' RETURNING title", [id, orgId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "Listing not found." });
    await this.audit.record({ orgId, actorId: user.id, action: "marketplace.withdrawn", target: r.title, ip });
    return { withdrawn: true };
  }

  async queue(user: AuthUser, status: string) {
    await this.staff.require(user, "platform.features");
    return (await this.community("status = $1", [status])).map((r) => ({ ...r }));
  }

  async decide(user: AuthUser, id: string, b: z.infer<typeof DecideBody>, ip: string | null) {
    await this.staff.require(user, "platform.features");
    const r = await this.db.one(
      `UPDATE marketplace_listings SET status = $2, reject_reason = $3, decided_by = $4, decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING title, publisher_org_id`,
      [id, b.approve ? "approved" : "rejected", b.approve ? null : b.reason, user.id]);
    if (!r) throw new ConflictException({ error: "not_pending", message: "Only listings waiting for review can be decided." });
    await this.audit.record({ orgId: r.publisher_org_id, actorId: user.id, action: b.approve ? "marketplace.approved" : "marketplace.rejected", target: r.title, detail: b.approve ? {} : { reason: b.reason }, ip });
    return { status: b.approve ? "approved" : "rejected" };
  }
}

const slug = (n: string) => n.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "app";
const uuid = new ParseUUIDPipe();

@Controller()
export class MarketplaceController {
  constructor(private m: MarketplaceService) {}
  @Public() @Get("marketplace") browse(@Query("kind") kind?: string, @Query("category") category?: string, @Query("q") q?: string) { return this.m.browse({ kind, category, q: q?.slice(0, 100) }); }
  @Public() @Get("marketplace/:id") one(@Param("id") id: string) { return this.m.one(id.slice(0, 80)); }
  @Post("orgs/:orgId/marketplace/:id/install") install(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id") id: string, @Body(new Zod(InstallBody)) b: z.infer<typeof InstallBody>, @Req() r: Request) { return this.m.install(u, o, id.slice(0, 80), b, clientIp(r)); }
  @Get("orgs/:orgId/marketplace/installed") installed(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.m.installed(u, o); }
  @Post("orgs/:orgId/marketplace/:id/review") @HttpCode(200) review(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id") id: string, @Body(new Zod(ReviewBody)) b: z.infer<typeof ReviewBody>, @Req() r: Request) { return this.m.review(u, o, id.slice(0, 80), b, clientIp(r)); }
  @Post("orgs/:orgId/marketplace/publish") publish(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(PublishBody)) b: z.infer<typeof PublishBody>, @Req() r: Request) { return this.m.publish(u, o, b, clientIp(r)); }
  @Get("orgs/:orgId/marketplace/listings") mine(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.m.mine(u, o); }
  @Post("orgs/:orgId/marketplace/listings/:id/withdraw") @HttpCode(200) withdraw(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.m.withdraw(u, o, id, clientIp(r)); }
  @Get("platform/marketplace") queue(@CurrentUser() u: AuthUser, @Query("status") s?: string) { return this.m.queue(u, ["pending", "approved", "rejected", "withdrawn"].includes(s ?? "") ? s! : "pending"); }
  @Post("platform/marketplace/:id/decision") @HttpCode(200) decide(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(DecideBody)) b: z.infer<typeof DecideBody>, @Req() r: Request) { return this.m.decide(u, id, b, clientIp(r)); }
}
