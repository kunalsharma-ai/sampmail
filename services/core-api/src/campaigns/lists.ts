import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN, type Permission } from "../orgs/access.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { AutomationEnroller } from "../automation/automation.js";
import { ATTRIBUTE_KEY, knownTimezones } from "./segments.js";

export type Person = { email: string; name: string; attributes?: Record<string, string>; timezone?: string | null };

const PAGE = 50;
const MAX_IMPORT_ROWS = 50_000;
const EMAIL = /^[^\s@<>()",;:\\[\]]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** RFC 4180 CSV (quotes, doubled quotes, commas and line breaks inside quotes). Also accepts ; or tab separated files. */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^﻿/, "");
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const sep = [",", ";", "\t"].map((s) => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

/** Finds the email and name columns; a file without a header row is read as "email[,name]". */
export function contactsFromCsv(csv: string) {
  const rows = parseCsv(csv);
  if (!rows.length) return { contacts: [], invalid: [] as { line: number; value: string }[] };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const hasHeader = !rows[0].some((c) => EMAIL.test(c.trim()));
  const emailCol = hasHeader ? head.findIndex((h) => /e-?mail/.test(h)) : rows[0].findIndex((c) => EMAIL.test(c.trim()));
  if (emailCol < 0) throw new BadRequestException({ error: "no_email_column", message: "Couldn't find an email column. Name the column “email”." });
  const nameCol = hasHeader ? head.findIndex((h, i) => i !== emailCol && /^(full ?name|name)$/.test(h)) : rows[0].length > 1 ? (emailCol === 0 ? 1 : 0) : -1;
  const first = hasHeader ? head.findIndex((h) => /^first ?name$/.test(h)) : -1, last = hasHeader ? head.findIndex((h) => /^(last ?name|surname)$/.test(h)) : -1;
  // Every other column becomes a contact field (country, city, plan …); a "timezone" column sets the person's time zone.
  const tzCol = hasHeader ? head.findIndex((h) => /^(time ?zone|tz)$/.test(h)) : -1;
  const fieldCols = hasHeader ? head.map((h, i) => [i, h.normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "f_$1").slice(0, 40)] as const)
    .filter(([i, k]) => ![emailCol, nameCol, first, last, tzCol].includes(i) && ATTRIBUTE_KEY.test(k)).slice(0, 30) : [];
  const contacts = new Map<string, Person>();
  const invalid: { line: number; value: string }[] = [];
  rows.slice(hasHeader ? 1 : 0).forEach((r, i) => {
    const email = (r[emailCol] ?? "").trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) { invalid.push({ line: i + (hasHeader ? 2 : 1), value: (r[emailCol] ?? "").slice(0, 100) }); return; }
    const name = (nameCol >= 0 ? r[nameCol] ?? "" : [first >= 0 ? r[first] : "", last >= 0 ? r[last] : ""].join(" ")).replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    const attributes: Record<string, string> = {};
    for (const [i, k] of fieldCols) { const v = (r[i] ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 500); if (v) attributes[k] = v; }
    const timezone = tzCol >= 0 ? (r[tzCol] ?? "").trim() || null : null;
    contacts.set(email, { email, name, attributes, timezone });
  });
  return { contacts: [...contacts.values()], invalid };
}

@Injectable()
export class ListsService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private enroller: AutomationEnroller) {}

  async list(user: AuthUser, orgId: string, id: string, roles: Permission = CAN.view) {
    await this.access.require(user, orgId, roles);
    const l = await this.db.one("SELECT id, name, created_at FROM contact_lists WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!l) throw new NotFoundException({ error: "not_found", message: "List not found." });
    return l;
  }

  async all(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.db.query(
      `SELECT l.id, l.name, l.created_at,
              count(m.*) FILTER (WHERE m.status = 'subscribed')::int AS subscribed,
              count(m.*) FILTER (WHERE m.status = 'unsubscribed')::int AS unsubscribed
         FROM contact_lists l LEFT JOIN list_members m ON m.list_id = l.id
        WHERE l.org_id = $1 GROUP BY l.id ORDER BY l.created_at DESC`, [orgId])).rows;
  }

  async create(user: AuthUser, orgId: string, name: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCampaigns);
    const l = await this.db.one("INSERT INTO contact_lists (org_id, name) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id, name, created_at", [orgId, name]);
    if (!l) throw new ConflictException({ error: "name_taken", message: `There's already a list called “${name}”.`, fields: [{ field: "name", problem: "Already used." }] });
    await this.audit.record({ orgId, actorId: user.id, action: "list.created", target: name, ip });
    return { ...l, subscribed: 0, unsubscribed: 0 };
  }

  async rename(user: AuthUser, orgId: string, id: string, name: string, ip: string | null) {
    const l = await this.list(user, orgId, id, CAN.manageCampaigns);
    const r = await this.db.one("UPDATE contact_lists SET name = $3 WHERE id = $1 AND org_id = $2 AND NOT EXISTS (SELECT 1 FROM contact_lists WHERE org_id = $2 AND name = $3 AND id <> $1) RETURNING id, name", [id, orgId, name]);
    if (!r) throw new ConflictException({ error: "name_taken", message: `There's already a list called “${name}”.`, fields: [{ field: "name", problem: "Already used." }] });
    await this.audit.record({ orgId, actorId: user.id, action: "list.renamed", target: l.name, detail: { to: name }, ip });
    return r;
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    const l = await this.list(user, orgId, id, CAN.manageCampaigns);
    const busy = await this.db.one("SELECT name FROM campaigns WHERE list_id = $1 AND status IN ('scheduled', 'sending') LIMIT 1", [id]);
    if (busy) throw new ConflictException({ error: "list_in_use", message: `The campaign “${busy.name}” is going to this list. Cancel it first.` });
    await this.db.query("DELETE FROM contact_lists WHERE id = $1", [id]);
    // Contacts that are in no list any more are removed too, so personal data isn't kept without a reason.
    await this.db.query("DELETE FROM contacts c WHERE c.org_id = $1 AND NOT EXISTS (SELECT 1 FROM list_members m WHERE m.contact_id = c.id)", [orgId]);
    await this.audit.record({ orgId, actorId: user.id, action: "list.deleted", target: l.name, ip });
    return { ok: true };
  }

  async members(user: AuthUser, orgId: string, id: string, q: { q?: string; status?: string; page: number }) {
    await this.list(user, orgId, id);
    const where = ["m.list_id = $1"]; const params: unknown[] = [id];
    if (q.status) { params.push(q.status); where.push(`m.status = $${params.length}`); }
    if (q.q) { params.push(`%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); where.push(`(c.email ILIKE $${params.length} OR c.name ILIKE $${params.length})`); }
    const total = (await this.db.one(`SELECT count(*)::int AS n FROM list_members m JOIN contacts c ON c.id = m.contact_id WHERE ${where.join(" AND ")}`, params))!.n;
    params.push(PAGE, (q.page - 1) * PAGE);
    const rows = (await this.db.query(
      `SELECT c.id, c.email, c.name, c.timezone, c.attributes, m.status, m.source, m.added_at, m.unsubscribed_at,
              (SELECT s.reason FROM suppressions s WHERE s.org_id = c.org_id AND s.email = c.email) AS suppressed
         FROM list_members m JOIN contacts c ON c.id = m.contact_id
        WHERE ${where.join(" AND ")} ORDER BY m.added_at DESC, c.email LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
    return { total, page: q.page, pageSize: PAGE, members: rows };
  }

  /**
   * Adds contacts to a list. People who unsubscribed from this list stay unsubscribed: a new import can't sign them up again.
   */
  async add(user: AuthUser, orgId: string, id: string, people: Person[], source: string, ip: string | null, invalid: { line: number; value: string }[] = []) {
    const l = await this.list(user, orgId, id, CAN.manageCampaigns);
    if (people.length > MAX_IMPORT_ROWS) throw new BadRequestException({ error: "too_many_rows", message: `Import at most ${MAX_IMPORT_ROWS.toLocaleString("en")} contacts at a time.` });
    // A time zone PostgreSQL doesn't know is left out (and counted), so sending at local time can always use it.
    const zones = await knownTimezones(this.db.pool);
    let unknownTimezones = 0;
    for (const p of people) if (p.timezone && !zones.has(p.timezone)) { p.timezone = null; unknownTimezones++; }
    const res = await this.db.tx(async (c) => {
      let added = 0, already = 0, keptUnsubscribed = 0, started = 0;
      for (let i = 0; i < people.length; i += 1000) {
        const chunk = people.slice(i, i + 1000);
        const ids = (await c.query(
          `INSERT INTO contacts (org_id, email, name, attributes, timezone) SELECT $1, e, n, a::jsonb, z FROM unnest($2::citext[], $3::text[], $4::text[], $5::text[]) AS t(e, n, a, z)
           ON CONFLICT (org_id, email) DO UPDATE SET name = CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE contacts.name END,
             attributes = contacts.attributes || EXCLUDED.attributes, timezone = coalesce(EXCLUDED.timezone, contacts.timezone)
           RETURNING id`, [orgId, chunk.map((p) => p.email), chunk.map((p) => p.name), chunk.map((p) => JSON.stringify(p.attributes ?? {})), chunk.map((p) => p.timezone ?? null)])).rows.map((r) => r.id);
        const r = (await c.query(
          `WITH ins AS (INSERT INTO list_members (list_id, contact_id, source) SELECT $1, unnest($2::uuid[]), $3 ON CONFLICT DO NOTHING RETURNING contact_id)
           SELECT (SELECT count(*) FROM ins)::int AS added, (SELECT coalesce(array_agg(contact_id), '{}') FROM ins) AS new_ids,
                  (SELECT count(*) FROM list_members WHERE list_id = $1 AND contact_id = ANY($2::uuid[]) AND status = 'unsubscribed')::int AS unsub`, [id, ids, source])).rows[0];
        added += r.added; keptUnsubscribed += r.unsub; already += ids.length - r.added;
        // New members start any active "joined this list" automations.
        started += await this.enroller.listJoined(c, id, r.new_ids);
      }
      return { added, alreadyInList: already - keptUnsubscribed, keptUnsubscribed, automationsStarted: started, unknownTimezones };
    });
    await this.audit.record({ orgId, actorId: user.id, action: "list.contacts_added", target: l.name, detail: { ...res, invalid: invalid.length, source }, ip });
    return { ...res, invalid: invalid.length, invalidExamples: invalid.slice(0, 20) };
  }

  async import(user: AuthUser, orgId: string, id: string, b: { csv: string; fileName: string }, ip: string | null) {
    await this.list(user, orgId, id, CAN.manageCampaigns);
    const { contacts, invalid } = contactsFromCsv(b.csv);
    if (!contacts.length) throw new BadRequestException({ error: "nothing_to_import", message: invalid.length ? `None of the ${invalid.length} rows has a valid email address.` : "The file is empty." });
    return this.add(user, orgId, id, contacts, `Imported from ${b.fileName} by ${user.email} on ${new Date().toISOString().slice(0, 10)}`, ip, invalid);
  }

  async setStatus(user: AuthUser, orgId: string, id: string, contactId: string, status: "subscribed" | "unsubscribed", ip: string | null) {
    const l = await this.list(user, orgId, id, CAN.manageCampaigns);
    const cur = await this.db.one("SELECT m.status, c.email FROM list_members m JOIN contacts c ON c.id = m.contact_id WHERE m.list_id = $1 AND m.contact_id = $2", [id, contactId]);
    if (!cur) throw new NotFoundException({ error: "not_found", message: "That contact isn't in this list." });
    // Only the person can sign themselves up again after unsubscribing; staff can't override their choice.
    if (status === "subscribed" && cur.status === "unsubscribed") throw new ConflictException({ error: "unsubscribed_by_person", message: `${cur.email} unsubscribed. Only they can sign up again.` });
    await this.db.query("UPDATE list_members SET status = $3, unsubscribed_at = CASE WHEN $3 = 'unsubscribed' THEN now() ELSE NULL END WHERE list_id = $1 AND contact_id = $2", [id, contactId, status]);
    await this.audit.record({ orgId, actorId: user.id, action: `list.member_${status}`, target: l.name, detail: { email: cur.email }, ip });
    return { ok: true };
  }

  async removeMember(user: AuthUser, orgId: string, id: string, contactId: string, ip: string | null) {
    const l = await this.list(user, orgId, id, CAN.manageCampaigns);
    const r = await this.db.one("DELETE FROM list_members m USING contacts c WHERE m.list_id = $1 AND m.contact_id = $2 AND c.id = m.contact_id RETURNING c.email", [id, contactId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That contact isn't in this list." });
    await this.db.query("DELETE FROM contacts c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM list_members m WHERE m.contact_id = c.id)", [contactId]);
    await this.audit.record({ orgId, actorId: user.id, action: "list.member_removed", target: l.name, detail: { email: r.email }, ip });
    return { ok: true };
  }
}

const uuid = new ParseUUIDPipe();
const Name = z.object({ name: z.string().trim().min(1, "Give the list a name.").max(80) });
const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const AddBody = z.object({
  email, name: z.string().trim().max(120).default(""),
  consent: z.literal(true, { error: "Confirm this person agreed to get email from you." }),
});
const ImportBody = z.object({
  csv: z.string().min(1, "The file is empty.").max(5_000_000, "Files up to 5 MB."), fileName: z.string().trim().min(1).max(200),
  consent: z.literal(true, { error: "Confirm everyone in the file agreed to get email from you." }),
});
const MembersQuery = z.object({ q: z.string().trim().max(254).optional().transform((v) => v || undefined), status: z.enum(["subscribed", "unsubscribed"]).optional(), page: z.coerce.number().int().min(1).max(100_000).default(1) });
const StatusBody = z.object({ status: z.enum(["subscribed", "unsubscribed"]) });

@Controller("orgs/:orgId/lists")
export class ListsController {
  constructor(private lists: ListsService) {}

  @Get() all(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.lists.all(u, o); }
  @Post() create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(Name)) b: z.infer<typeof Name>, @Req() r: Request) { return this.lists.create(u, o, b.name, clientIp(r)); }
  @Patch(":id") rename(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(Name)) b: z.infer<typeof Name>, @Req() r: Request) { return this.lists.rename(u, o, id, b.name, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.lists.remove(u, o, id, clientIp(r)); }
  @Get(":id/members") members(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Query(new Zod(MembersQuery)) q: z.infer<typeof MembersQuery>) { return this.lists.members(u, o, id, q); }
  @Post(":id/members") @HttpCode(200)
  add(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(AddBody)) b: z.infer<typeof AddBody>, @Req() r: Request) {
    return this.lists.add(u, o, id, [{ email: b.email, name: b.name }], `Added by ${u.email} on ${new Date().toISOString().slice(0, 10)}`, clientIp(r));
  }
  @Post(":id/import") @HttpCode(200)
  import(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ImportBody)) b: z.infer<typeof ImportBody>, @Req() r: Request) { return this.lists.import(u, o, id, b, clientIp(r)); }
  @Post(":id/members/:contactId/status") @HttpCode(200)
  status(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("contactId", uuid) c: string, @Body(new Zod(StatusBody)) b: z.infer<typeof StatusBody>, @Req() r: Request) { return this.lists.setStatus(u, o, id, c, b.status, clientIp(r)); }
  @Delete(":id/members/:contactId")
  removeMember(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("contactId", uuid) c: string, @Req() r: Request) { return this.lists.removeMember(u, o, id, c, clientIp(r)); }
}
