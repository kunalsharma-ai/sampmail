import { BadRequestException, ConflictException, Injectable, NotFoundException, PreconditionFailedException } from "@nestjs/common";
import { createHash } from "node:crypto";
import type pg from "pg";
import { Db } from "../db/db.service.js";
import { readContact } from "./vcard.js";
import { summarise } from "./ical.js";

export type Kind = "addressbook" | "calendar";
export interface Collection { id: string; mailbox_id: string; kind: Kind; slug: string; name: string; description: string; color: string | null; components: string[]; timezone: string | null; sync_token: string }
export interface DavObject { id: string; name: string; uid: string | null; etag: string; data: string; component: string | null; title: string; emails: string[]; starts_at: Date | null; ends_at: Date | null; recurring: boolean; done: boolean; rev: string; deleted: boolean; updated_at: Date }

export const MAX_OBJECT_BYTES = 2 * 1048576;
const etagOf = (data: string) => `"${createHash("sha256").update(data).digest("base64url").slice(0, 27)}"`;

/** The default collections every mailbox gets. */
const DEFAULTS: { kind: Kind; slug: string; name: string; components: string[]; color: string | null }[] = [
  { kind: "addressbook", slug: "contacts", name: "Contacts", components: [], color: null },
  { kind: "calendar", slug: "calendar", name: "Calendar", components: ["VEVENT"], color: "#315CF5" },
  { kind: "calendar", slug: "tasks", name: "Tasks", components: ["VTODO"], color: "#00CFA6" },
];

/** Address books, calendars and their objects, shared by CardDAV/CalDAV and the web app. */
@Injectable()
export class DavStore {
  constructor(private db: Db) {}

  async collections(mailboxId: string, kind?: Kind): Promise<Collection[]> {
    await this.ensureDefaults(mailboxId);
    return (await this.db.query("SELECT *, sync_token::text FROM dav_collections WHERE mailbox_id = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY kind, created_at, slug", [mailboxId, kind ?? null])).rows;
  }

  async ensureDefaults(mailboxId: string) {
    const n = await this.db.one("SELECT count(*)::int AS n FROM dav_collections WHERE mailbox_id = $1", [mailboxId]);
    if (n!.n > 0) return;
    for (const d of DEFAULTS) {
      await this.db.query("INSERT INTO dav_collections (mailbox_id, kind, slug, name, components, color) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING", [mailboxId, d.kind, d.slug, d.name, d.components, d.color]);
    }
  }

  async collection(mailboxId: string, kind: Kind, slug: string): Promise<Collection | undefined> {
    await this.ensureDefaults(mailboxId);
    return this.db.one("SELECT *, sync_token::text FROM dav_collections WHERE mailbox_id = $1 AND kind = $2 AND slug = $3", [mailboxId, kind, slug]);
  }

  async collectionById(mailboxId: string, id: string): Promise<Collection | undefined> {
    return this.db.one("SELECT *, sync_token::text FROM dav_collections WHERE mailbox_id = $1 AND id = $2", [mailboxId, id]);
  }

  async createCollection(mailboxId: string, kind: Kind, slug: string, f: { name: string; color?: string | null; components?: string[]; description?: string; timezone?: string | null }) {
    const r = await this.db.query(
      "INSERT INTO dav_collections (mailbox_id, kind, slug, name, color, components, description, timezone) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *, sync_token::text",
      [mailboxId, kind, slug, f.name || slug, f.color ?? null, f.components ?? (kind === "calendar" ? ["VEVENT", "VTODO"] : []), f.description ?? "", f.timezone ?? null]);
    if (!r.rows[0]) throw new ConflictException({ error: "exists", message: "There's already one with that name." });
    return r.rows[0] as Collection;
  }

  async updateCollection(c: Collection, f: { name?: string; color?: string | null; description?: string; timezone?: string | null }) {
    await this.db.query(
      "UPDATE dav_collections SET name = coalesce($2, name), color = CASE WHEN $3::boolean THEN $4 ELSE color END, description = coalesce($5, description), timezone = CASE WHEN $6::boolean THEN $7 ELSE timezone END, sync_token = sync_token + 1 WHERE id = $1",
      [c.id, f.name ?? null, f.color !== undefined, f.color ?? null, f.description ?? null, f.timezone !== undefined, f.timezone ?? null]);
  }

  async deleteCollection(c: Collection) { await this.db.query("DELETE FROM dav_collections WHERE id = $1", [c.id]); }

  async objects(c: Collection, opts: { names?: string[]; includeData?: boolean } = {}): Promise<DavObject[]> {
    return (await this.db.query(
      `SELECT id, name, uid, etag, ${opts.includeData === false ? "''" : "data"} AS data, component, title, emails::text[] AS emails, starts_at, ends_at, recurring, done, rev::text, deleted, updated_at
         FROM dav_objects WHERE collection_id = $1 AND NOT deleted AND ($2::text[] IS NULL OR name = ANY ($2)) ORDER BY name`, [c.id, opts.names ?? null])).rows;
  }

  async object(c: Collection, name: string): Promise<DavObject | undefined> {
    return this.db.one("SELECT *, rev::text, emails::text[] AS emails FROM dav_objects WHERE collection_id = $1 AND name = $2 AND NOT deleted", [c.id, name]);
  }

  /** Changes since a sync token: current objects and names deleted. Null when the token is unknown. */
  async changes(c: Collection, since: bigint) {
    if (since > BigInt(c.sync_token)) return null;
    const r = (await this.db.query("SELECT name, etag, deleted, rev::text FROM dav_objects WHERE collection_id = $1 AND rev > $2 ORDER BY rev", [c.id, since.toString()])).rows;
    return r as { name: string; etag: string; deleted: boolean }[];
  }

  /** Checks an object's content for this collection and returns what's stored beside it. */
  private describe(c: Collection, data: string) {
    if (Buffer.byteLength(data) > MAX_OBJECT_BYTES) throw new BadRequestException({ error: "too_large", message: "That item is larger than 2 MB." });
    if (c.kind === "addressbook") {
      const v = readContact(data);
      if (!v) throw new BadRequestException({ error: "invalid_vcard", message: "That isn't a vCard." });
      return { uid: v.uid, component: "VCARD", title: v.name, emails: v.emails.map((e) => e.value.toLowerCase()).slice(0, 50), starts_at: null, ends_at: null, recurring: false, done: false };
    }
    const s = summarise(data, c.timezone);
    if (!s || !s.component) throw new BadRequestException({ error: "invalid_ical", message: "That isn't a calendar item (one VEVENT or VTODO, with one UID)." });
    if (c.components.length && !c.components.includes(s.component)) throw new BadRequestException({ error: "wrong_component", message: `This calendar only holds ${c.components.join(" and ")}.` });
    return { uid: s.uid, component: s.component, title: s.title, emails: [] as string[], starts_at: s.startsAt, ends_at: s.endsAt, recurring: s.recurring, done: s.done };
  }

  /**
   * Creates or replaces an object. ifMatch: the etag the writer last saw ("*" = must exist); ifNoneMatch "*": must not
   * exist. Two objects in one collection can't share a UID.
   */
  async put(c: Collection, name: string, data: string, cond: { ifMatch?: string | null; ifNoneMatch?: string | null } = {}) {
    const d = this.describe(c, data);
    return this.db.tx(async (q: pg.PoolClient) => {
      const token = (await q.query("UPDATE dav_collections SET sync_token = sync_token + 1 WHERE id = $1 RETURNING sync_token::text", [c.id])).rows[0].sync_token;
      const cur = (await q.query("SELECT etag, deleted FROM dav_objects WHERE collection_id = $1 AND name = $2 FOR UPDATE", [c.id, name])).rows[0];
      const exists = cur && !cur.deleted;
      if (cond.ifNoneMatch === "*" && exists) throw new PreconditionFailedException({ error: "exists", message: "It already exists." });
      if (cond.ifMatch && (!exists || (cond.ifMatch !== "*" && !cond.ifMatch.split(",").map((x) => x.trim().replace(/^W\//, "")).includes(cur.etag)))) {
        throw new PreconditionFailedException({ error: "changed", message: "It was changed somewhere else. Reload and try again." });
      }
      if (d.uid) {
        const dup = (await q.query("SELECT name FROM dav_objects WHERE collection_id = $1 AND uid = $2 AND name <> $3 AND NOT deleted LIMIT 1", [c.id, d.uid, name])).rows[0];
        if (dup) throw new ConflictException({ error: "uid_conflict", message: "Another item here already has that UID.", href: dup.name });
      }
      const etag = etagOf(data);
      await q.query(
        `INSERT INTO dav_objects (collection_id, name, uid, etag, data, component, title, emails, starts_at, ends_at, recurring, done, rev)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (collection_id, name) DO UPDATE SET uid = $3, etag = $4, data = $5, component = $6, title = $7, emails = $8, starts_at = $9, ends_at = $10, recurring = $11, done = $12, rev = $13, deleted = false, updated_at = now()`,
        [c.id, name, d.uid, etag, data, d.component, d.title, d.emails, d.starts_at, d.ends_at, d.recurring, d.done, token]);
      return { etag, created: !exists };
    });
  }

  async remove(c: Collection, name: string, ifMatch?: string | null) {
    return this.db.tx(async (q: pg.PoolClient) => {
      const cur = (await q.query("SELECT etag FROM dav_objects WHERE collection_id = $1 AND name = $2 AND NOT deleted FOR UPDATE", [c.id, name])).rows[0];
      if (!cur) throw new NotFoundException({ error: "not_found", message: "It isn't there any more." });
      if (ifMatch && ifMatch !== "*" && !ifMatch.split(",").map((x) => x.trim().replace(/^W\//, "")).includes(cur.etag)) throw new PreconditionFailedException({ error: "changed", message: "It was changed somewhere else." });
      const token = (await q.query("UPDATE dav_collections SET sync_token = sync_token + 1 WHERE id = $1 RETURNING sync_token::text", [c.id])).rows[0].sync_token;
      await q.query("UPDATE dav_objects SET deleted = true, data = '', rev = $3, updated_at = now() WHERE collection_id = $1 AND name = $2", [c.id, name, token]);
    });
  }
}
