import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { ModulesService } from "./modules.service.js";
import { WebhookService } from "./webhooks.js";
import { variablesIn } from "./render.js";
import { buildTemplate, productById, SAMPLEDGE, type SampledgeProduct } from "./sampledge.catalogue.js";

export interface ConnectInput {
  fromEmail: string; fromName?: string; hourlyLimit?: number; dailyLimit?: number;
  /** Adopt a module that already exists (such as the MyFrequentRewards OTP pilot) instead of creating one. */
  existingModuleId?: string;
  key?: { name?: string; allowedIps: string[] };
  webhookUrl?: string;
}

type TemplateState = "current" | "customised" | "missing";

/**
 * Sampledge products on SampMail Core: one module per product, with its starter templates.
 * Only on Core: Cloud customers create their own modules.
 */
@Injectable()
export class SampledgeService {
  constructor(private db: Db, private mods: ModulesService, private hooks: WebhookService, private audit: AuditService, private access: AccessService, @Inject(CONFIG) private config: Config) {}

  private requireCore() {
    if (this.config.product !== "core") throw new NotFoundException({ error: "not_available", message: "Sampledge products connect to SampMail Core only." });
  }

  private product(id: string): SampledgeProduct {
    this.requireCore();
    const p = productById(id);
    if (!p) throw new NotFoundException({ error: "unknown_product", message: `There's no Sampledge product called “${id}”.` });
    return p;
  }

  /** How each starter template compares with what the module has now. */
  private async templateStates(p: SampledgeProduct, moduleId: string | null) {
    const have = new Map<string, { subject: string; html: string; text_body: string; kind: string }>();
    if (moduleId) for (const r of (await this.db.query("SELECT slug, kind, subject, html, text_body FROM mail_templates WHERE module_id = $1", [moduleId])).rows) have.set(r.slug, r);
    return p.templates.map((t) => {
      const b = buildTemplate(p, t), h = have.get(t.slug);
      const state: TemplateState = !h ? "missing" : h.subject === b.subject && h.html === b.html && h.text_body === b.text && h.kind === b.kind ? "current" : "customised";
      return { slug: t.slug, kind: t.kind, purpose: t.purpose, subject: t.subject, variables: variablesIn(b.subject, b.html, b.text), state };
    });
  }

  async list(user: AuthUser, orgId: string) {
    this.requireCore();
    await this.access.require(user, orgId, CAN.view);
    const rows = (await this.db.query(
      `SELECT m.id, m.product, m.slug, m.name, m.from_email, m.from_name, m.paused_at, m.redact_bodies, m.webhook_url,
              (SELECT count(*) FROM api_keys k WHERE k.module_id = m.id AND k.revoked_at IS NULL)::int AS active_keys,
              (SELECT max(k.last_used_at) FROM api_keys k WHERE k.module_id = m.id) AS last_used_at,
              (SELECT count(*) FROM messages x WHERE x.module_id = m.id AND x.created_at > now() - interval '1 day' AND x.status <> 'suppressed')::int AS sent_24h
         FROM mail_modules m WHERE m.org_id = $1 AND m.product IS NOT NULL`, [orgId])).rows;
    const byProduct = new Map(rows.map((r) => [r.product as string, r]));
    return Promise.all(SAMPLEDGE.map(async (p) => {
      const m = byProduct.get(p.id) ?? null;
      return {
        id: p.id, name: p.name, sends: p.sends, repository: p.repository, enhancedPrivacy: !!p.enhancedPrivacy,
        suggested: { slug: p.slug, sender: p.sender, fromName: p.fromName, hourlyLimit: p.hourlyLimit, dailyLimit: p.dailyLimit },
        module: m, templates: await this.templateStates(p, m?.id ?? null),
      };
    }));
  }

  /** The catalogue version of one template, rendered with sample values, so admins can see it before connecting. */
  async starter(user: AuthUser, orgId: string, productId: string, slug: string) {
    const p = this.product(productId);
    await this.access.require(user, orgId, CAN.view);
    const t = p.templates.find((x) => x.slug === slug);
    if (!t) throw new NotFoundException({ error: "not_found", message: `${p.name} has no starter template called “${slug}”.` });
    const b = buildTemplate(p, t);
    return { slug, ...b, variables: variablesIn(b.subject, b.html, b.text) };
  }

  async connect(user: AuthUser, orgId: string, productId: string, b: ConnectInput, ip: string | null) {
    const p = this.product(productId);
    await this.access.require(user, orgId, CAN.manageDomains);
    const taken = await this.db.one("SELECT id, slug FROM mail_modules WHERE org_id = $1 AND product = $2", [orgId, p.id]);
    if (taken) throw new ConflictException({ error: "already_connected", message: `${p.name} is already connected as module “${taken.slug}”.`, moduleId: taken.id });
    // Check the webhook before creating anything, so a bad URL doesn't leave a half-connected product.
    if (b.webhookUrl) await this.hooks.assertSafeUrl(b.webhookUrl);

    let mod;
    if (b.existingModuleId) {
      mod = await this.mods.module(user, orgId, b.existingModuleId, CAN.manageDomains);
      const cur = await this.db.one("SELECT product FROM mail_modules WHERE id = $1", [mod.id]);
      if (cur.product) throw new ConflictException({ error: "module_in_use", message: `Module “${mod.slug}” already belongs to another product.` });
    } else {
      const existing = await this.db.one("SELECT id FROM mail_modules WHERE org_id = $1 AND slug = $2", [orgId, p.slug]);
      if (existing) throw new ConflictException({ error: "slug_taken", message: `A module called “${p.slug}” already exists. Connect it instead (existingModuleId), or rename it first.`, moduleId: existing.id });
      mod = await this.mods.create(user, orgId, {
        slug: p.slug, name: p.name, fromEmail: b.fromEmail, fromName: b.fromName ?? p.fromName,
        hourlyLimit: b.hourlyLimit ?? p.hourlyLimit, dailyLimit: b.dailyLimit ?? Math.max(b.hourlyLimit ?? 0, p.dailyLimit),
      }, ip);
    }
    const linked = await this.db.one("UPDATE mail_modules SET product = $2, redact_bodies = $3 WHERE id = $1 AND product IS NULL RETURNING id", [mod.id, p.id, !!p.enhancedPrivacy]);
    if (!linked) throw new ConflictException({ error: "already_connected", message: `${p.name} was connected by someone else just now.` });

    const installed = await this.install(user, orgId, p, mod.id, [], ip);
    const key = b.key ? await this.mods.createKey(user, orgId, mod.id, { name: b.key.name ?? `${p.slug} ${new Date().toISOString().slice(0, 10)}`, allowedIps: b.key.allowedIps }, ip) : null;
    const webhookSecret = b.webhookUrl ? await this.hooks.configure(mod.id, b.webhookUrl) : null;
    await this.audit.record({ orgId, actorId: user.id, action: "sampledge.connected", target: p.id, detail: { module: mod.slug, adopted: !!b.existingModuleId, templates: installed, key: !!key, webhook: !!webhookSecret, enhancedPrivacy: !!p.enhancedPrivacy }, ip });
    return {
      product: p.id, module: { id: mod.id, slug: mod.slug, from_email: mod.from_email, redact_bodies: !!p.enhancedPrivacy }, installedTemplates: installed,
      key: key ? { id: key.id, key: key.key, last4: key.last4 } : null, webhookSecret,
      notice: key || webhookSecret ? "Copy the key and webhook secret now. SampMail stores only fingerprints and can't show them again." : undefined,
    };
  }

  /** Adds missing starter templates, and puts the catalogue version back for the slugs in `restore`. */
  async sync(user: AuthUser, orgId: string, productId: string, restore: string[], ip: string | null) {
    const p = this.product(productId);
    await this.access.require(user, orgId, CAN.manageDomains);
    const m = await this.db.one("SELECT id FROM mail_modules WHERE org_id = $1 AND product = $2", [orgId, p.id]);
    if (!m) throw new NotFoundException({ error: "not_connected", message: `Connect ${p.name} first.` });
    const unknown = restore.filter((s) => !p.templates.some((t) => t.slug === s));
    if (unknown.length) throw new BadRequestException({ error: "invalid_request", message: `${p.name} has no starter template called ${unknown.map((s) => `“${s}”`).join(", ")}.` });
    const changed = await this.install(user, orgId, p, m.id, restore, ip);
    return { changed, templates: await this.templateStates(p, m.id) };
  }

  private async install(user: AuthUser, orgId: string, p: SampledgeProduct, moduleId: string, restore: string[], ip: string | null) {
    const states = await this.templateStates(p, moduleId);
    const out: string[] = [];
    for (const t of p.templates) {
      const s = states.find((x) => x.slug === t.slug)!.state;
      if (s === "missing" || (s === "customised" && restore.includes(t.slug))) {
        await this.mods.putTemplate(user, orgId, moduleId, t.slug, buildTemplate(p, t), ip);
        out.push(t.slug);
      }
    }
    return out;
  }
}

const uuid = new ParseUUIDPipe();
const productParam = z.string().regex(/^[a-z0-9-]{2,41}$/, "Unknown product.");
const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const limit = z.number().int().min(1).max(10_000_000);
const cidr = z.string().trim().regex(/^[0-9a-fA-F:.]+(\/\d{1,3})?$/, "Use an IP address or range like 203.0.113.0/24.");
const ConnectBody = z.object({
  fromEmail: email,
  fromName: z.string().trim().min(1).max(80).refine((s) => !/[\r\n<>"]/.test(s), "Avoid line breaks, quotes and angle brackets.").optional(),
  hourlyLimit: limit.optional(), dailyLimit: limit.optional(),
  existingModuleId: z.uuid().optional(),
  key: z.object({ name: z.string().trim().min(1).max(80).optional(), allowedIps: z.array(cidr).max(50).default([]) }).optional(),
  webhookUrl: z.string().trim().max(2000).optional().transform((v) => v || undefined),
});
const SyncBody = z.object({ restore: z.array(z.string().max(61)).max(50).default([]) });

@Controller("orgs/:orgId/sampledge")
export class SampledgeController {
  constructor(private s: SampledgeService) {}

  @Get() list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.s.list(u, o); }

  @Get(":product/starters/:slug")
  starter(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("product") p: string, @Param("slug") slug: string) {
    return this.s.starter(u, o, new Zod(productParam).transform(p), slug);
  }

  @Post(":product/connect")
  connect(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("product") p: string, @Body(new Zod(ConnectBody)) b: z.infer<typeof ConnectBody>, @Req() r: Request) {
    return this.s.connect(u, o, new Zod(productParam).transform(p), b, clientIp(r));
  }

  @Post(":product/templates/sync") @HttpCode(200)
  sync(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("product") p: string, @Body(new Zod(SyncBody)) b: z.infer<typeof SyncBody>, @Req() r: Request) {
    return this.s.sync(u, o, new Zod(productParam).transform(p), b.restore, clientIp(r));
  }
}
