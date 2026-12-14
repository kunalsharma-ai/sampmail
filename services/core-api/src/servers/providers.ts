import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { isIPv4, isIPv6 } from "node:net";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { PlatformAccess } from "../platform/staff.js";

/**
 * Hosting providers for the mail server wizard. Each provider lists its regions and the inputs a server there needs.
 * Some input keys mean something to SampMail and fill the server's own settings:
 *   region           → where the server is (a choice of the provider's regions, or free text when it has none)
 *   additional_ipv4  → extra public IPv4 addresses on the server (for IP pools); checked before deploying
 *   ipv6             → the server's IPv6 address
 *   ptr              → the reverse DNS name its addresses must point back to (defaults to the host name)
 *   mx               → the host name used in MX records (defaults to the host name)
 * Any other key is the provider's own detail (a server ID, a project name…) and is kept with the server.
 */
export const FIELD_TYPES = ["text", "number", "select", "ipv4", "ipv4_list", "ipv6", "hostname"] as const;
export type FieldType = typeof FIELD_TYPES[number];
export const KNOWN_FIELDS: Record<string, { label: string; type: FieldType; help: string }> = {
  region: { label: "Region", type: "select", help: "Where the server is." },
  additional_ipv4: { label: "Additional IPv4 addresses", type: "ipv4_list", help: "Extra public addresses on the server, for IP pools." },
  ipv6: { label: "IPv6 address", type: "ipv6", help: "The server's IPv6 address." },
  ptr: { label: "Reverse DNS (PTR) name", type: "hostname", help: "The name the server's addresses point back to. Usually the host name." },
  mx: { label: "MX host name", type: "hostname", help: "The name used in MX records. Leave empty to use the host name." },
};
const MAX_EXTRA_IPS = 32;

const hostnameRe = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const publicIp = (v: string) => !/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(v);

const Field = z.object({
  key: z.string().trim().regex(/^[a-z][a-z0-9_]{1,39}$/, "Use lower-case letters, digits and _ (like server_id)."),
  label: z.string().trim().min(1, "Give the input a label.").max(60),
  type: z.enum(FIELD_TYPES),
  required: z.boolean().default(false),
  help: z.string().trim().max(200).optional(),
  placeholder: z.string().trim().max(100).optional(),
  options: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
});
export type ProviderField = z.infer<typeof Field>;
const Region = z.object({ code: z.string().trim().min(1).max(40), label: z.string().trim().min(1).max(80) });
export const ProviderBody = z.object({
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "Use lower-case letters, digits and dashes (like hetzner)."),
  name: z.string().trim().min(2, "Give the provider a name.").max(80),
  active: z.boolean().default(true),
  sort: z.number().int().min(0).max(10_000).default(100),
  regions: z.array(Region).max(100).default([]),
  fields: z.array(Field).max(30).default([]),
  port25: z.enum(["open", "on_request", "blocked", "unknown"]).default("unknown"),
  ptrHelp: z.string().trim().max(300).default(""),
  notes: z.string().trim().max(600).default(""),
}).superRefine((b, ctx) => {
  const seen = new Set<string>();
  b.fields.forEach((f, i) => {
    if (seen.has(f.key)) ctx.addIssue({ code: "custom", path: ["fields", i, "key"], message: `“${f.key}” is used twice.` });
    seen.add(f.key);
    const known = KNOWN_FIELDS[f.key];
    // The keys SampMail understands keep their meaning; region may be free text when the provider lists no regions.
    if (known && f.type !== known.type && !(f.key === "region" && f.type === "text"))
      ctx.addIssue({ code: "custom", path: ["fields", i, "type"], message: `“${f.key}” must be of type ${known.type}${f.key === "region" ? " (or text)" : ""}.` });
    if (f.key === "region" && f.type === "select" && !b.regions.length)
      ctx.addIssue({ code: "custom", path: ["regions"], message: "Add the provider's regions, or make Region a text input." });
    if (f.type === "select" && f.key !== "region" && !f.options?.length)
      ctx.addIssue({ code: "custom", path: ["fields", i, "options"], message: `Give “${f.label}” at least one choice.` });
  });
  const codes = new Set<string>();
  b.regions.forEach((r, i) => { if (codes.has(r.code)) ctx.addIssue({ code: "custom", path: ["regions", i, "code"], message: `Region ${r.code} is listed twice.` }); codes.add(r.code); });
});
export type ProviderInput = z.infer<typeof ProviderBody>;

export interface Provider {
  id: string; slug: string; name: string; active: boolean; sort: number; regions: { code: string; label: string }[]; fields: ProviderField[];
  port25: "open" | "on_request" | "blocked" | "unknown"; ptrHelp: string; notes: string; servers?: number;
}
const view = (r: Record<string, any>): Provider => ({
  id: r.id, slug: r.slug, name: r.name, active: r.active, sort: r.sort, regions: r.regions, fields: r.fields, port25: r.port25,
  ptrHelp: r.ptr_help, notes: r.notes, ...(r.servers !== undefined ? { servers: r.servers } : {}),
});

/** What a provider's inputs set on a server. */
export interface ProviderResult {
  hosting: string; region: string; ipv6: string | null; extraIpv4: string[]; ptrHost: string | null; mxHost: string | null; inputs: Record<string, unknown>;
}

/**
 * Checks the wizard's answers against the provider's inputs. Every problem is reported at once, against
 * `providerInputs.<key>`, so the wizard can show it under the right box.
 */
export function applyProvider(p: Provider, raw: Record<string, unknown>, o: { ipv4: string; hostname: string; allowPrivate: boolean }): ProviderResult {
  const problems: { field: string; problem: string }[] = [];
  const out: Record<string, unknown> = {};
  const bad = (k: string, problem: string) => problems.push({ field: `providerInputs.${k}`, problem });
  const known = new Set(p.fields.map((f) => f.key));
  for (const k of Object.keys(raw ?? {})) if (!known.has(k)) bad(k, `${p.name} has no input called “${k}”.`);
  for (const f of p.fields) {
    let v = raw?.[f.key];
    if (typeof v === "string") v = v.trim();
    const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
    if (empty) { if (f.required) bad(f.key, `Enter ${f.label.toLowerCase()}.`); continue; }
    switch (f.type) {
      case "text": if (typeof v !== "string" || v.length > 200) bad(f.key, `${f.label}: up to 200 characters.`); else out[f.key] = v; break;
      case "number": { const n = typeof v === "number" ? v : Number(v); if (!Number.isFinite(n)) bad(f.key, `${f.label} must be a number.`); else out[f.key] = n; break; }
      case "select": {
        const choices = f.key === "region" ? p.regions.map((r) => r.code) : (f.options ?? []);
        if (typeof v !== "string" || !choices.includes(v)) bad(f.key, `Choose one of the listed ${f.key === "region" ? "regions" : "choices"}.`); else out[f.key] = v;
        break;
      }
      case "ipv4": if (typeof v !== "string" || !isIPv4(v)) bad(f.key, `${f.label} must be an IPv4 address.`); else out[f.key] = v; break;
      case "ipv6": if (typeof v !== "string" || !isIPv6(v)) bad(f.key, `${f.label} must be an IPv6 address.`); else out[f.key] = v.toLowerCase(); break;
      case "hostname": {
        const h = typeof v === "string" ? v.toLowerCase().replace(/\.$/, "") : "";
        if (!hostnameRe.test(h)) bad(f.key, `${f.label} must be a full host name, like mx1.yourcompany.com.`); else out[f.key] = h;
        break;
      }
      case "ipv4_list": {
        const list = (Array.isArray(v) ? v : String(v).split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
        const wrong = list.filter((x) => !isIPv4(x));
        const priv = list.filter((x) => isIPv4(x) && !o.allowPrivate && !publicIp(x));
        const unique = [...new Set(list)];
        if (wrong.length) bad(f.key, `Not IPv4 addresses: ${wrong.join(", ")}.`);
        else if (priv.length) bad(f.key, `Use public addresses; these are private: ${priv.join(", ")}.`);
        else if (unique.includes(o.ipv4)) bad(f.key, `${o.ipv4} is already the main address.`);
        else if (unique.length > MAX_EXTRA_IPS) bad(f.key, `At most ${MAX_EXTRA_IPS} additional addresses.`);
        else out[f.key] = unique;
        break;
      }
    }
  }
  if (problems.length) throw new BadRequestException({ error: "invalid_request", message: `Some ${p.name} details need fixing.`, fields: problems });
  const regionField = p.fields.find((f) => f.key === "region");
  const regionCode = out.region as string | undefined;
  const region = !regionCode ? "" : regionField?.type === "select" ? `${p.regions.find((r) => r.code === regionCode)!.label} (${regionCode})` : regionCode;
  const { region: _r, ipv6, additional_ipv4, ptr, mx, ...own } = out;
  void _r;
  return {
    hosting: p.name, region, ipv6: (ipv6 as string) ?? null, extraIpv4: (additional_ipv4 as string[]) ?? [],
    ptrHost: ptr && ptr !== o.hostname ? (ptr as string) : null, mxHost: mx && mx !== o.hostname ? (mx as string) : null,
    inputs: { ...own, ...(regionCode ? { region: regionCode } : {}) },
  };
}

@Injectable()
export class ProvidersService {
  constructor(private db: Db, private audit: AuditService, private platform: PlatformAccess) {}

  /** For the wizard: providers in use, in their order. Anyone who can sign in may see the catalogue. */
  async active(): Promise<Provider[]> {
    return (await this.db.query("SELECT * FROM hosting_providers WHERE active ORDER BY sort, name")).rows.map(view);
  }

  async find(id: string): Promise<Provider> {
    const r = await this.db.one("SELECT * FROM hosting_providers WHERE id = $1 AND active", [id]);
    if (!r) throw new BadRequestException({ error: "invalid_request", message: "That hosting provider isn't available. Choose another.", fields: [{ field: "providerId", problem: "Not available." }] });
    return view(r);
  }

  async all(user: AuthUser): Promise<Provider[]> {
    await this.platform.require(user, "platform.view");
    return (await this.db.query("SELECT p.*, (SELECT count(*)::int FROM mail_servers s WHERE s.provider_id = p.id) AS servers FROM hosting_providers p ORDER BY sort, name")).rows.map(view);
  }

  async create(user: AuthUser, b: ProviderInput, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    try {
      return await this.db.tx(async (c) => {
        const r = (await c.query(
          `INSERT INTO hosting_providers (slug, name, active, sort, regions, fields, port25, ptr_help, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [b.slug, b.name, b.active, b.sort, JSON.stringify(b.regions), JSON.stringify(b.fields), b.port25, b.ptrHelp, b.notes, user.id])).rows[0];
        await this.audit.record({ actorId: user.id, action: "platform.provider_created", target: b.slug, detail: { name: b.name, fields: b.fields.map((f) => f.key) }, ip }, c);
        return view(r);
      });
    } catch (e) { throw this.taken(e, b.slug); }
  }

  async update(user: AuthUser, id: string, b: ProviderInput, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    try {
      return await this.db.tx(async (c) => {
        const r = (await c.query(
          `UPDATE hosting_providers SET slug = $2, name = $3, active = $4, sort = $5, regions = $6, fields = $7, port25 = $8, ptr_help = $9, notes = $10, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [id, b.slug, b.name, b.active, b.sort, JSON.stringify(b.regions), JSON.stringify(b.fields), b.port25, b.ptrHelp, b.notes])).rows[0];
        if (!r) throw new NotFoundException({ error: "not_found", message: "Provider not found." });
        await this.audit.record({ actorId: user.id, action: "platform.provider_changed", target: b.slug, detail: { active: b.active, fields: b.fields.map((f) => f.key) }, ip }, c);
        return view(r);
      });
    } catch (e) { throw this.taken(e, b.slug); }
  }

  /** Only a provider no server uses can be deleted; others are switched off instead, which keeps their servers' details. */
  async remove(user: AuthUser, id: string, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    return this.db.tx(async (c) => {
      const p = (await c.query("SELECT slug, (SELECT count(*)::int FROM mail_servers WHERE provider_id = $1) AS servers FROM hosting_providers WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!p) throw new NotFoundException({ error: "not_found", message: "Provider not found." });
      if (p.servers > 0) throw new ConflictException({ error: "in_use", message: `${p.servers} server${p.servers === 1 ? " uses" : "s use"} this provider. Switch it off instead, so new servers can't choose it.` });
      await c.query("DELETE FROM hosting_providers WHERE id = $1", [id]);
      await this.audit.record({ actorId: user.id, action: "platform.provider_deleted", target: p.slug, ip }, c);
      return { ok: true };
    });
  }

  private taken(e: unknown, slug: string) {
    if ((e as { code?: string }).code === "23505") return new ConflictException({ error: "slug_taken", message: `Another provider already uses “${slug}”.`, fields: [{ field: "slug", problem: "Already used." }] });
    return e;
  }
}

const uuid = new ParseUUIDPipe();

@Controller("hosting-providers")
export class HostingProvidersController {
  constructor(private s: ProvidersService) {}
  @Get() list() { return this.s.active(); }
}

@Controller("platform/hosting-providers")
export class PlatformProvidersController {
  constructor(private s: ProvidersService) {}
  @Get() all(@CurrentUser() u: AuthUser) { return this.s.all(u); }
  @Post() create(@CurrentUser() u: AuthUser, @Body(new Zod(ProviderBody)) b: ProviderInput, @Req() r: Request) { return this.s.create(u, b, clientIp(r)); }
  @Put(":id") update(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(ProviderBody)) b: ProviderInput, @Req() r: Request) { return this.s.update(u, id, b, clientIp(r)); }
  @Delete(":id") @HttpCode(200) remove(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.remove(u, id, clientIp(r)); }
}
