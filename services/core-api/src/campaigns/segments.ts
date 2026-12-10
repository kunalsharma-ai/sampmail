import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db, type Queryable } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";

/**
 * Segments: saved rules that pick people out of a list (country is India, opened an email in the last 30 days,
 * not on the "Customers" list …). Rules become parameterised SQL over `contacts ct`; values never enter the SQL text.
 */

export const ATTRIBUTE_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const FieldRule = z.object({
  type: z.literal("field"),
  field: z.enum(["email", "name", "email_domain", "timezone", "attribute"]),
  attribute: z.string().regex(ATTRIBUTE_KEY, "Field names use lowercase letters, numbers and _.").optional(),
  op: z.enum(["is", "is_not", "contains", "not_contains", "starts_with", "is_set", "is_not_set", "greater_than", "less_than"]),
  value: z.string().max(200).optional(),
});
const ActivityRule = z.object({
  type: z.literal("activity"),
  activity: z.enum(["received", "opened", "clicked", "bounced"]),
  days: z.number().int().min(1).max(730),
  negate: z.boolean().default(false),
});
const ListRule = z.object({ type: z.literal("list"), listId: z.uuid(), member: z.boolean().default(true) });
const AddedRule = z.object({ type: z.literal("added"), days: z.number().int().min(1).max(3650), negate: z.boolean().default(false) });
export const Rule = z.discriminatedUnion("type", [FieldRule, ActivityRule, ListRule, AddedRule]);
export type Rule = z.infer<typeof Rule>;
export const SegmentRules = z.object({ match: z.enum(["all", "any"]).default("all"), rules: z.array(Rule).max(20, "At most 20 rules.") });
export type SegmentRules = z.infer<typeof SegmentRules>;

const like = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Checks a rule set makes sense; returns the first problem in words. */
export function ruleProblem(s: SegmentRules): string | null {
  for (const [i, r] of s.rules.entries()) {
    if (r.type !== "field") continue;
    if (r.field === "attribute" && !r.attribute) return `Rule ${i + 1}: choose which field.`;
    if (!["is_set", "is_not_set"].includes(r.op) && (r.value === undefined || r.value === "")) return `Rule ${i + 1}: enter a value to compare with.`;
    if (["greater_than", "less_than"].includes(r.op) && !/^-?\d+(\.\d+)?$/.test(r.value ?? "")) return `Rule ${i + 1}: “greater than” and “less than” compare numbers.`;
  }
  return null;
}

/**
 * SQL condition for a rule set, over `ct` (contacts). Pushes values onto `params` and refers to them by number.
 * An empty rule set matches everyone.
 */
export function segmentSql(s: SegmentRules, params: unknown[], ct = "ct"): string {
  if (!s.rules.length) return "TRUE";
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const parts = s.rules.map((r): string => {
    switch (r.type) {
      case "field": {
        const col = r.field === "email" ? `${ct}.email::text` : r.field === "name" ? `${ct}.name` : r.field === "email_domain" ? `split_part(${ct}.email::text, '@', 2)`
          : r.field === "timezone" ? `${ct}.timezone` : `(${ct}.attributes ->> ${p(r.attribute)})`;
        const v = r.value ?? "";
        switch (r.op) {
          case "is": return `lower(coalesce(${col}, '')) = lower(${p(v)})`;
          case "is_not": return `lower(coalesce(${col}, '')) <> lower(${p(v)})`;
          case "contains": return `coalesce(${col}, '') ILIKE ${p(`%${like(v)}%`)}`;
          case "not_contains": return `coalesce(${col}, '') NOT ILIKE ${p(`%${like(v)}%`)}`;
          case "starts_with": return `coalesce(${col}, '') ILIKE ${p(`${like(v)}%`)}`;
          case "is_set": return `coalesce(${col}, '') <> ''`;
          case "is_not_set": return `coalesce(${col}, '') = ''`;
          case "greater_than": case "less_than": {
            const num = `(CASE WHEN ${col} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${col})::numeric END)`;
            return `coalesce(${num} ${r.op === "greater_than" ? ">" : "<"} ${p(Number(v))}::numeric, false)`;
          }
        }
        return "FALSE";
      }
      case "activity": {
        const cond = r.activity === "received" ? "x.status IN ('accepted', 'bounced', 'complained')" : r.activity === "opened" ? "x.opened_at IS NOT NULL"
          : r.activity === "clicked" ? "x.clicked_at IS NOT NULL" : "x.status = 'bounced'";
        return `${r.negate ? "NOT " : ""}EXISTS (SELECT 1 FROM messages x WHERE x.contact_id = ${ct}.id AND x.created_at > now() - make_interval(days => ${p(r.days)}) AND ${cond})`;
      }
      case "list":
        return `${r.member ? "" : "NOT "}EXISTS (SELECT 1 FROM list_members lm WHERE lm.contact_id = ${ct}.id AND lm.list_id = ${p(r.listId)} AND lm.status = 'subscribed')`;
      case "added":
        return `${r.negate ? "NOT " : ""}(${ct}.created_at > now() - make_interval(days => ${p(r.days)}))`;
    }
  });
  return `(${parts.join(s.match === "all" ? " AND " : " OR ")})`;
}

/** Time zones PostgreSQL knows, so a stored zone can always be used in AT TIME ZONE. */
let zones: Promise<Set<string>> | null = null;
export function knownTimezones(q: Queryable): Promise<Set<string>> {
  zones ??= q.query("SELECT name FROM pg_timezone_names").then((r) => new Set(r.rows.map((x: { name: string }) => x.name)))
    .catch((e) => { zones = null; throw e; });
  return zones;
}

/** Contacts on a list who are subscribed and match the segment: count and a few examples. */
export async function audience(q: Queryable, listId: string, seg: SegmentRules | null, sample = 0) {
  const params: unknown[] = [listId];
  const where = `m.list_id = $1 AND m.status = 'subscribed' AND ${seg ? segmentSql(seg, params) : "TRUE"}`;
  const n = (await q.query(`SELECT count(*)::int AS n FROM list_members m JOIN contacts ct ON ct.id = m.contact_id WHERE ${where}`, params)).rows[0].n as number;
  const examples = sample ? (await q.query(`SELECT ct.email, ct.name FROM list_members m JOIN contacts ct ON ct.id = m.contact_id WHERE ${where} ORDER BY m.added_at DESC LIMIT ${Math.min(sample, 20)}`, params)).rows : [];
  return { count: n, examples };
}

@Injectable()
export class SegmentsService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService) {}

  private async check(orgId: string, s: SegmentRules) {
    const problem = ruleProblem(s);
    if (problem) throw new BadRequestException({ error: "invalid_rule", message: problem });
    for (const r of s.rules) if (r.type === "list" && !(await this.db.one("SELECT 1 FROM contact_lists WHERE id = $1 AND org_id = $2", [r.listId, orgId])))
      throw new BadRequestException({ error: "invalid_rule", message: "A rule refers to a list that isn't in this organisation." });
  }

  async get(orgId: string, id: string) {
    const s = await this.db.one("SELECT id, name, match, rules, created_at, updated_at FROM segments WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!s) throw new NotFoundException({ error: "not_found", message: "Segment not found." });
    return s;
  }

  async all(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.db.query(
      `SELECT s.id, s.name, s.match, s.rules, s.created_at, s.updated_at, (SELECT count(*)::int FROM campaigns k WHERE k.segment_id = s.id) AS campaigns
         FROM segments s WHERE s.org_id = $1 ORDER BY s.name`, [orgId])).rows;
  }

  async one(user: AuthUser, orgId: string, id: string) {
    await this.access.require(user, orgId, CAN.view);
    return this.get(orgId, id);
  }

  async create(user: AuthUser, orgId: string, b: SegmentInput, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCampaigns);
    await this.check(orgId, b);
    const s = await this.db.one("INSERT INTO segments (org_id, name, match, rules, created_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id",
      [orgId, b.name, b.match, JSON.stringify(b.rules), user.id]);
    if (!s) throw new ConflictException({ error: "name_taken", message: `There's already a segment called “${b.name}”.`, fields: [{ field: "name", problem: "Already used." }] });
    await this.audit.record({ orgId, actorId: user.id, action: "segment.created", target: b.name, ip });
    return this.get(orgId, s.id);
  }

  async update(user: AuthUser, orgId: string, id: string, b: SegmentInput, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCampaigns);
    await this.get(orgId, id);
    await this.check(orgId, b);
    const r = await this.db.one(
      `UPDATE segments SET name = $3, match = $4, rules = $5, updated_at = now() WHERE id = $1 AND org_id = $2
         AND NOT EXISTS (SELECT 1 FROM segments WHERE org_id = $2 AND name = $3 AND id <> $1) RETURNING id`, [id, orgId, b.name, b.match, JSON.stringify(b.rules)]);
    if (!r) throw new ConflictException({ error: "name_taken", message: `There's already a segment called “${b.name}”.`, fields: [{ field: "name", problem: "Already used." }] });
    await this.audit.record({ orgId, actorId: user.id, action: "segment.updated", target: b.name, ip });
    return this.get(orgId, id);
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCampaigns);
    const s = await this.get(orgId, id);
    const busy = await this.db.one("SELECT name FROM campaigns WHERE segment_id = $1 AND status = 'draft' LIMIT 1", [id]);
    if (busy) throw new ConflictException({ error: "segment_in_use", message: `The draft campaign “${busy.name}” uses this segment. Choose another segment there first.` });
    await this.db.query("DELETE FROM segments WHERE id = $1", [id]);
    await this.audit.record({ orgId, actorId: user.id, action: "segment.deleted", target: s.name, ip });
    return { ok: true };
  }

  /** How many people on a list a rule set picks, with examples, before it's saved. */
  async preview(user: AuthUser, orgId: string, b: z.infer<typeof PreviewBody>) {
    await this.access.require(user, orgId, CAN.view);
    if (!(await this.db.one("SELECT 1 FROM contact_lists WHERE id = $1 AND org_id = $2", [b.listId, orgId]))) throw new NotFoundException({ error: "not_found", message: "List not found." });
    await this.check(orgId, b);
    const all = await audience(this.db.pool, b.listId, null);
    const picked = await audience(this.db.pool, b.listId, b, 10);
    return { listSubscribed: all.count, matching: picked.count, examples: picked.examples };
  }

  /** Field names used on this organisation's contacts, for choosing in rules. */
  async fields(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const keys = (await this.db.query("SELECT DISTINCT jsonb_object_keys(attributes) AS k FROM contacts WHERE org_id = $1 LIMIT 200", [orgId])).rows.map((r) => r.k).sort();
    const tz = (await this.db.query("SELECT timezone AS tz, count(*)::int AS n FROM contacts WHERE org_id = $1 AND timezone IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 50", [orgId])).rows;
    return { attributes: keys, timezones: tz };
  }
}

/** Editing one contact's details: name, time zone and fields. */
@Injectable()
export class ContactsService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService) {}

  async one(user: AuthUser, orgId: string, id: string) {
    await this.access.require(user, orgId, CAN.view);
    const c = await this.db.one("SELECT id, email, name, timezone, attributes, created_at FROM contacts WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!c) throw new NotFoundException({ error: "not_found", message: "Contact not found." });
    const lists = (await this.db.query("SELECT l.id, l.name, m.status FROM list_members m JOIN contact_lists l ON l.id = m.list_id WHERE m.contact_id = $1 ORDER BY l.name", [id])).rows;
    const activity = (await this.db.one(
      `SELECT count(*) FILTER (WHERE status IN ('accepted','bounced','complained'))::int AS received, count(opened_at)::int AS opened, count(clicked_at)::int AS clicked,
              max(opened_at) AS last_opened, max(clicked_at) AS last_clicked FROM messages WHERE contact_id = $1`, [id]))!;
    return { ...c, lists, activity };
  }

  async update(user: AuthUser, orgId: string, id: string, b: z.infer<typeof ContactBody>, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCampaigns);
    const c = await this.db.one("SELECT email FROM contacts WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!c) throw new NotFoundException({ error: "not_found", message: "Contact not found." });
    if (b.timezone && !(await knownTimezones(this.db.pool)).has(b.timezone))
      throw new BadRequestException({ error: "invalid_request", message: "Unknown time zone. Use a name like Asia/Kolkata or Europe/London.", fields: [{ field: "timezone", problem: "Unknown time zone." }] });
    await this.db.query(
      `UPDATE contacts SET name = coalesce($2, name), timezone = CASE WHEN $3::boolean THEN $4 ELSE timezone END, attributes = coalesce($5::jsonb, attributes) WHERE id = $1`,
      [id, b.name ?? null, b.timezone !== undefined, b.timezone || null, b.attributes ? JSON.stringify(b.attributes) : null]);
    await this.audit.record({ orgId, actorId: user.id, action: "contact.updated", target: c.email, ip });
    return this.one(user, orgId, id);
  }
}

const uuid = new ParseUUIDPipe();
const SegmentBody = SegmentRules.extend({ name: z.string().trim().min(1, "Give the segment a name.").max(80) });
type SegmentInput = z.infer<typeof SegmentBody>;
const PreviewBody = SegmentRules.extend({ listId: z.uuid("Choose a list.") });
const ContactBody = z.object({
  name: z.string().trim().max(120).optional(),
  timezone: z.string().max(64).nullable().optional(),
  attributes: z.record(z.string().regex(ATTRIBUTE_KEY, "Field names use lowercase letters, numbers and _."), z.string().max(500))
    .refine((a) => Object.keys(a).length <= 30, "At most 30 fields.").optional(),
});

@Controller("orgs/:orgId/segments")
export class SegmentsController {
  constructor(private s: SegmentsService) {}
  @Get() all(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.s.all(u, o); }
  @Get("fields") fields(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.s.fields(u, o); }
  @Post("preview") @HttpCode(200) preview(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(PreviewBody)) b: z.infer<typeof PreviewBody>) { return this.s.preview(u, o, b); }
  @Post() create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(SegmentBody)) b: SegmentInput, @Req() r: Request) { return this.s.create(u, o, b, clientIp(r)); }
  @Get(":id") one(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.s.one(u, o, id); }
  @Patch(":id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(SegmentBody)) b: SegmentInput, @Req() r: Request) { return this.s.update(u, o, id, b, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.remove(u, o, id, clientIp(r)); }
}

@Controller("orgs/:orgId/contacts")
export class ContactsController {
  constructor(private s: ContactsService) {}
  @Get(":id") one(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.s.one(u, o, id); }
  @Patch(":id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ContactBody)) b: z.infer<typeof ContactBody>, @Req() r: Request) { return this.s.update(u, o, id, b, clientIp(r)); }
}
