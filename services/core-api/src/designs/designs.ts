import { Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import type pg from "pg";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";

/**
 * Template Studio storage: designs made of blocks (packages/email-builder renders them in the browser) with every
 * saved version kept. Saving checks the version the editor started from, so two people can't overwrite each other.
 */

const KEEP_VERSIONS = 100;
const text = (max: number) => z.string().max(max);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #315CF5.");
const link = z.string().max(2000).refine((u) => u === "" || /^https:\/\//i.test(u) || /\{\{\s*[a-zA-Z_][a-zA-Z0-9_]*\s*\}\}/.test(u), "Links must start with https:// or be a {{placeholder}}.");
const id = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const Block = z.discriminatedUnion("type", [
  z.object({ id, type: z.literal("header"), brand: text(120), color }),
  z.object({ id, type: z.literal("heading"), text: text(300) }),
  z.object({ id, type: z.literal("text"), text: text(10_000) }),
  z.object({ id, type: z.literal("button"), label: text(80), url: link, color }),
  z.object({ id, type: z.literal("otp"), code: text(40), minutes: z.number().int().min(1).max(1440) }),
  z.object({ id, type: z.literal("invoice"), number: text(80), amount: text(80), due: text(80) }),
  z.object({ id, type: z.literal("survey"), title: text(200), minutes: z.number().int().min(1).max(240), reward: text(120), url: link }),
  z.object({ id, type: z.literal("image"), alt: text(300), caption: text(300), src: link.optional(), href: link.optional() }),
  z.object({ id, type: z.literal("divider") }),
  z.object({ id, type: z.literal("footer"), text: text(2000), unsubscribe: z.boolean() }),
]);
export const DesignDoc = z.object({ subject: text(200), preheader: text(300), blocks: z.array(Block).max(60) })
  .refine((d) => new Set(d.blocks.map((b) => b.id)).size === d.blocks.length, { message: "Block ids must be unique.", path: ["blocks"] });
const Sample = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,40}$/), z.string().max(2000)).refine((s) => Object.keys(s).length <= 60, "Too many sample values.");
export const DesignBody = z.object({
  name: z.string().trim().min(1, "Give the template a name.").max(120),
  kind: z.enum(["marketing", "transactional"]),
  doc: DesignDoc, sample: Sample.default({}),
  note: z.string().trim().max(200).optional(),
});
const SaveBody = DesignBody.extend({ baseVersion: z.number().int().min(1) });
export type DesignInput = z.infer<typeof DesignBody>;

/** Key-order-independent JSON, since PostgreSQL's jsonb reorders object keys. */
const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`
  : JSON.stringify(v);

const notFound = () => new NotFoundException({ error: "not_found", message: "Template not found." });
const nameTaken = (e: unknown) => {
  if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "name_taken", message: "Another template already has this name." });
  throw e;
};

@Injectable()
export class DesignsService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService) {}

  async all(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.db.query(
      `SELECT d.id, d.name, d.kind, d.version, d.doc->>'subject' AS subject, jsonb_array_length(d.doc->'blocks')::int AS blocks,
              d.updated_at, u.name AS updated_by
         FROM design_templates d LEFT JOIN users u ON u.id = d.updated_by WHERE d.org_id = $1 ORDER BY d.updated_at DESC`, [orgId])).rows;
  }

  async one(user: AuthUser, orgId: string, id: string) {
    await this.access.require(user, orgId, CAN.view);
    const d = await this.db.one(
      `SELECT d.id, d.name, d.kind, d.doc, d.sample, d.version, d.created_at, d.updated_at, u.name AS updated_by
         FROM design_templates d LEFT JOIN users u ON u.id = d.updated_by WHERE d.id = $1 AND d.org_id = $2`, [id, orgId]);
    if (!d) throw notFound();
    const versions = (await this.db.query(
      `SELECT v.version, v.note, v.created_at, u.name AS created_by FROM design_template_versions v LEFT JOIN users u ON u.id = v.created_by
        WHERE v.template_id = $1 ORDER BY v.version DESC`, [id])).rows;
    return { ...d, versions };
  }

  async version(user: AuthUser, orgId: string, id: string, version: number) {
    await this.access.require(user, orgId, CAN.view);
    const v = await this.db.one(
      `SELECT v.version, v.name, v.kind, v.doc, v.sample, v.note, v.created_at, u.name AS created_by
         FROM design_template_versions v JOIN design_templates d ON d.id = v.template_id LEFT JOIN users u ON u.id = v.created_by
        WHERE v.template_id = $1 AND d.org_id = $2 AND v.version = $3`, [id, orgId, version]);
    if (!v) throw new NotFoundException({ error: "not_found", message: "That version doesn't exist (only the latest 100 are kept)." });
    return v;
  }

  async create(user: AuthUser, orgId: string, b: DesignInput, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageTemplates);
    const id = await this.db.tx(async (c) => {
      const d = (await c.query(
        `INSERT INTO design_templates (org_id, name, kind, doc, sample, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
        [orgId, b.name, b.kind, b.doc, b.sample, user.id]).catch(nameTaken)).rows[0];
      await this.snapshot(c, d.id, 1, b, b.note ?? "Created", user.id);
      return d.id as string;
    });
    await this.audit.record({ orgId, actorId: user.id, action: "design.created", target: b.name, ip });
    return this.one(user, orgId, id);
  }

  async save(user: AuthUser, orgId: string, id: string, b: DesignInput & { baseVersion: number }, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageTemplates);
    const r = await this.db.tx(async (c) => {
      const cur = (await c.query("SELECT name, kind, doc, sample, version FROM design_templates WHERE id = $1 AND org_id = $2 FOR UPDATE", [id, orgId])).rows[0];
      if (!cur) throw notFound();
      if (cur.version !== b.baseVersion) {
        const who = await c.query("SELECT u.name FROM design_template_versions v LEFT JOIN users u ON u.id = v.created_by WHERE v.template_id = $1 AND v.version = $2", [id, cur.version]);
        throw new ConflictException({ error: "changed", message: `${who.rows[0]?.name ?? "Someone"} saved version ${cur.version} while you were editing. Open it again to see their changes, then make yours.`, version: cur.version });
      }
      const same = cur.name === b.name && cur.kind === b.kind && canon(cur.doc) === canon(b.doc) && canon(cur.sample) === canon(b.sample);
      if (same) return { changed: false };
      const v = cur.version + 1;
      await c.query("UPDATE design_templates SET name = $3, kind = $4, doc = $5, sample = $6, version = $7, updated_by = $8, updated_at = now() WHERE id = $1 AND org_id = $2",
        [id, orgId, b.name, b.kind, b.doc, b.sample, v, user.id]).catch(nameTaken);
      await this.snapshot(c, id, v, b, b.note ?? null, user.id);
      await c.query("DELETE FROM design_template_versions WHERE template_id = $1 AND version <= $2", [id, v - KEEP_VERSIONS]);
      return { changed: true, version: v };
    });
    if (r.changed) await this.audit.record({ orgId, actorId: user.id, action: "design.saved", target: b.name, detail: { version: r.version }, ip });
    return { ...(await this.one(user, orgId, id)), changed: r.changed };
  }

  async restore(user: AuthUser, orgId: string, id: string, version: number, ip: string | null) {
    const v = await this.version(user, orgId, id, version);
    const cur = await this.one(user, orgId, id);
    return this.save(user, orgId, id, { name: cur.name, kind: v.kind, doc: v.doc, sample: v.sample, note: `Restored version ${version}`, baseVersion: cur.version }, ip);
  }

  async duplicate(user: AuthUser, orgId: string, id: string, ip: string | null) {
    const d = await this.one(user, orgId, id);
    const names = new Set((await this.db.query("SELECT lower(name) AS n FROM design_templates WHERE org_id = $1", [orgId])).rows.map((r) => r.n));
    let name = `${d.name} (copy)`.slice(0, 120);
    for (let i = 2; names.has(name.toLowerCase()); i++) name = `${d.name} (copy ${i})`.slice(0, 120);
    return this.create(user, orgId, { name, kind: d.kind, doc: d.doc, sample: d.sample, note: `Copied from “${d.name}” version ${d.version}` }, ip);
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageTemplates);
    const d = (await this.db.query("DELETE FROM design_templates WHERE id = $1 AND org_id = $2 RETURNING name", [id, orgId])).rows[0];
    if (!d) throw notFound();
    await this.audit.record({ orgId, actorId: user.id, action: "design.deleted", target: d.name, ip });
    return { deleted: true };
  }

  private snapshot(c: pg.PoolClient, id: string, version: number, b: DesignInput, note: string | null, userId: string) {
    return c.query("INSERT INTO design_template_versions (template_id, version, name, kind, doc, sample, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [id, version, b.name, b.kind, b.doc, b.sample, note, userId]);
  }
}

const uuid = new ParseUUIDPipe();

@Controller("orgs/:orgId/designs")
export class DesignsController {
  constructor(private designs: DesignsService) {}
  @Get() all(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.designs.all(u, o); }
  @Post() create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(DesignBody)) b: DesignInput, @Req() r: Request) { return this.designs.create(u, o, b, clientIp(r)); }
  @Get(":id") one(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.designs.one(u, o, id); }
  @Put(":id") save(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(SaveBody)) b: z.infer<typeof SaveBody>, @Req() r: Request) { return this.designs.save(u, o, id, b, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.designs.remove(u, o, id, clientIp(r)); }
  @Post(":id/duplicate") duplicate(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.designs.duplicate(u, o, id, clientIp(r)); }
  @Get(":id/versions/:v") version(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("v", ParseIntPipe) v: number) { return this.designs.version(u, o, id, v); }
  @Post(":id/versions/:v/restore") @HttpCode(200) restore(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("v", ParseIntPipe) v: number, @Req() r: Request) { return this.designs.restore(u, o, id, v, clientIp(r)); }
}
