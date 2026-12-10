import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Put, Query } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { Zod } from "../common/zod.js";
import { Public } from "../common/auth.js";
import { WebmailService, type Ctx } from "../webmail/webmail.js";
import { DavStore, type Collection } from "./store.js";
import { newUid, readContact, writeContact, type ContactFields } from "./vcard.js";
import { readItem, validZone, writeEvent, writeTask, type EventFields } from "./ical.js";
import { occurrences } from "./rrule.js";

const NAME = /^[A-Za-z0-9._@-]{1,200}$/;
const nameOf = (uid: string, ext: string) => `${uid.replace(/[^A-Za-z0-9._@-]/g, "_").slice(0, 190)}.${ext}`;

/** Contacts, calendars and tasks for the signed-in mailbox, from the same store phones sync with. */
@Injectable()
export class WorkspaceService {
  constructor(private db: Db, private store: DavStore, private wm: WebmailService) {}

  private async coll(ctx: Ctx, kind: "addressbook" | "calendar", id?: string): Promise<Collection> {
    const all = await this.store.collections(ctx.mailboxId, kind);
    const c = id ? all.find((x) => x.id === id || x.slug === id) : all[0];
    if (!c) throw new NotFoundException({ error: "not_found", message: kind === "addressbook" ? "Address book not found." : "Calendar not found." });
    return c;
  }

  // ---- contacts

  async contacts(ctx: Ctx, q?: string) {
    const books = await this.store.collections(ctx.mailboxId, "addressbook");
    const r = await this.db.query(
      `SELECT o.name, o.etag, o.data, c.id AS book FROM dav_objects o JOIN dav_collections c ON c.id = o.collection_id
        WHERE c.id = ANY ($1) AND NOT o.deleted AND ($2::text IS NULL OR o.title ILIKE '%' || $2 || '%' OR EXISTS (SELECT 1 FROM unnest(o.emails) e WHERE e ILIKE '%' || $2 || '%'))
        ORDER BY lower(o.title) LIMIT 2000`, [books.map((b) => b.id), q?.replace(/[%_\\]/g, "\\$&") || null]);
    return { books: books.map((b) => ({ id: b.id, name: b.name })), items: r.rows.map((x) => ({ id: x.name, book: x.book, etag: x.etag, ...readContact(x.data)! })) };
  }

  async saveContact(ctx: Ctx, f: ContactFields & { book?: string }, id?: string, etag?: string) {
    const c = await this.coll(ctx, "addressbook", f.book);
    const old = id ? await this.store.object(c, id) : undefined;
    if (id && !old) throw new NotFoundException({ error: "not_found", message: "That contact isn't there any more." });
    const uid = old?.uid ?? newUid();
    const name = id ?? nameOf(uid, "vcf");
    const r = await this.store.put(c, name, writeContact(f, uid, old?.data), id ? { ifMatch: etag ?? "*" } : { ifNoneMatch: "*" });
    return { id: name, etag: r.etag, ...readContact((await this.store.object(c, name))!.data)! };
  }

  async deleteContact(ctx: Ctx, id: string, book?: string) { await this.store.remove(await this.coll(ctx, "addressbook", book), id); return { ok: true }; }

  /** Addresses for the To field: the person's contacts, then colleagues in the same organisation. */
  async suggest(ctx: Ctx, q: string) {
    const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
    const mine = await this.db.query(
      `SELECT o.title AS name, e AS address FROM dav_objects o JOIN dav_collections c ON c.id = o.collection_id, unnest(o.emails) e
        WHERE c.mailbox_id = $1 AND c.kind = 'addressbook' AND NOT o.deleted AND (o.title ILIKE $2 OR e ILIKE $2) LIMIT 10`, [ctx.mailboxId, like]);
    const team = await this.db.query(
      `SELECT m2.name, m2.address::text AS address FROM mailboxes m JOIN mailboxes m2 ON m2.org_id = m.org_id AND m2.status = 'active'
        WHERE m.id = $1 AND m2.id <> m.id AND (m2.name ILIKE $2 OR m2.address ILIKE $2) ORDER BY m2.name LIMIT 10`, [ctx.mailboxId, like]);
    const seen = new Set<string>(); const out: { name: string; address: string; source: string }[] = [];
    for (const [rows, source] of [[mine.rows, "contacts"], [team.rows, "organisation"]] as const) for (const r of rows) { const a = String(r.address).toLowerCase(); if (!seen.has(a)) { seen.add(a); out.push({ name: r.name, address: a, source }); } }
    return out.slice(0, 10);
  }

  // ---- calendars

  async calendars(ctx: Ctx) {
    return (await this.store.collections(ctx.mailboxId, "calendar")).map((c) => ({ id: c.id, slug: c.slug, name: c.name, color: c.color, components: c.components, timezone: c.timezone }));
  }

  async createCalendar(ctx: Ctx, b: { name: string; color: string | null; tasks: boolean }) {
    const c = await this.store.createCollection(ctx.mailboxId, "calendar", randomUUID(), { name: b.name, color: b.color, components: b.tasks ? ["VTODO"] : ["VEVENT"] });
    return { id: c.id, slug: c.slug, name: c.name, color: c.color, components: c.components };
  }

  async updateCalendar(ctx: Ctx, id: string, b: { name?: string; color?: string | null; timezone?: string | null }) {
    await this.store.updateCollection(await this.coll(ctx, "calendar", id), b);
    return this.calendars(ctx);
  }

  async deleteCalendar(ctx: Ctx, id: string) {
    const all = await this.store.collections(ctx.mailboxId, "calendar");
    const c = all.find((x) => x.id === id);
    if (!c) throw new NotFoundException({ error: "not_found", message: "Calendar not found." });
    if (all.filter((x) => !x.components.length || x.components.includes("VEVENT")).length <= 1 && (!c.components.length || c.components.includes("VEVENT"))) throw new BadRequestException({ error: "last_calendar", message: "Keep at least one calendar." });
    await this.store.deleteCollection(c);
    return { ok: true };
  }

  async events(ctx: Ctx, from: Date, to: Date) {
    const cals = (await this.store.collections(ctx.mailboxId, "calendar")).filter((c) => !c.components.length || c.components.includes("VEVENT"));
    const r = await this.db.query(
      `SELECT o.name, o.etag, o.data, o.collection_id FROM dav_objects o WHERE o.collection_id = ANY ($1) AND NOT o.deleted AND o.component = 'VEVENT'
         AND (o.starts_at IS NULL OR o.starts_at < $3) AND (o.ends_at IS NULL OR o.ends_at > $2 OR o.ends_at = o.starts_at)`, [cals.map((c) => c.id), from, to]);
    const tz = new Map(cals.map((c) => [c.id, c.timezone]));
    const out = [];
    for (const row of r.rows) {
      for (const o of occurrences(row.data, tz.get(row.collection_id) ?? null, from, to)) {
        out.push({ id: row.name, calendar: row.collection_id, etag: row.etag, title: o.title, location: o.location, start: o.start.toISOString(), end: o.end.toISOString(), allDay: o.allDay, recurring: o.recurring });
      }
    }
    return { calendars: cals.map((c) => ({ id: c.id, name: c.name, color: c.color })), events: out.sort((a, b) => a.start.localeCompare(b.start)).slice(0, 3000) };
  }

  async event(ctx: Ctx, calendar: string, id: string) {
    const c = await this.coll(ctx, "calendar", calendar);
    const o = await this.store.object(c, id);
    if (!o) throw new NotFoundException({ error: "not_found", message: "That event isn't there any more." });
    return { id, calendar: c.id, etag: o.etag, ...readItem(o.data)! };
  }

  async saveEvent(ctx: Ctx, calendar: string, f: EventFields & { invite: boolean }, id?: string, etag?: string) {
    const c = await this.coll(ctx, "calendar", calendar);
    if (c.components.length && !c.components.includes("VEVENT")) throw new BadRequestException({ error: "wrong_calendar", message: "That list holds tasks, not events." });
    if (!validZone(f.timezone)) throw new BadRequestException({ error: "invalid_request", message: "Some fields need fixing.", fields: [{ field: "timezone", problem: "Unknown time zone." }] });
    if (f.end < f.start) throw new BadRequestException({ error: "invalid_request", message: "Some fields need fixing.", fields: [{ field: "end", problem: "The end must be after the start." }] });
    const old = id ? await this.store.object(c, id) : undefined;
    if (id && !old) throw new NotFoundException({ error: "not_found", message: "That event isn't there any more." });
    const uid = old?.uid ?? `${newUid()}@sampmail`;
    const name = id ?? nameOf(uid, "ics");
    const ics = writeEvent(f, uid, { name: ctx.name, address: ctx.address }, old?.data);
    const r = await this.store.put(c, name, ics, id ? { ifMatch: etag ?? "*" } : { ifNoneMatch: "*" });
    let invited: string[] = [];
    if (f.invite && f.attendees.length) { await this.invite(ctx, ics, f, "REQUEST"); invited = f.attendees; }
    return { id: name, calendar: c.id, etag: r.etag, invited };
  }

  async deleteEvent(ctx: Ctx, calendar: string, id: string, notify: boolean) {
    const c = await this.coll(ctx, "calendar", calendar);
    const o = await this.store.object(c, id);
    if (!o) throw new NotFoundException({ error: "not_found", message: "That event isn't there any more." });
    const item = readItem(o.data);
    await this.store.remove(c, id);
    const who = (item?.attendees ?? []).map((a) => a.address).filter((a) => a.toLowerCase() !== ctx.address);
    if (notify && who.length && item?.organizer?.toLowerCase() === ctx.address) {
      await this.invite(ctx, o.data.replace(/STATUS:[A-Z-]+\r\n/g, "").replace("BEGIN:VEVENT\r\n", "BEGIN:VEVENT\r\nSTATUS:CANCELLED\r\n"), { title: item.title, attendees: who } as EventFields, "CANCEL");
    }
    return { ok: true };
  }

  /** Sends the event to attendees by email (iTIP over iMIP, RFC 6047), from the mailbox, through its own SMTP sign-in. */
  private async invite(ctx: Ctx, ics: string, f: Pick<EventFields, "title" | "attendees">, method: "REQUEST" | "CANCEL") {
    const body = ics.replace("BEGIN:VCALENDAR\r\n", `BEGIN:VCALENDAR\r\nMETHOD:${method}\r\n`).replace(/METHOD:[A-Z]+\r\n(?=.*METHOD:)/s, "");
    const mail = new MailComposer({
      from: { name: ctx.name, address: ctx.address }, to: f.attendees, subject: method === "CANCEL" ? `Cancelled: ${f.title}` : `Invitation: ${f.title}`,
      text: method === "CANCEL" ? `${ctx.name} cancelled “${f.title}”.` : `${ctx.name} invited you to “${f.title}”. Your calendar app can add it and send your answer.`,
      icalEvent: { method, content: body, filename: "invite.ics" }, messageId: `<${randomUUID()}@${ctx.address.split("@")[1]}>`, date: new Date(),
    });
    const raw = await new Promise<Buffer>((res, rej) => mail.compile().build((e: Error | null, m: Buffer) => (e ? rej(e) : res(m))));
    await this.wm.submit(ctx, f.attendees, raw);
  }

  // ---- tasks

  async tasks(ctx: Ctx) {
    const lists = (await this.store.collections(ctx.mailboxId, "calendar")).filter((c) => c.components.includes("VTODO"));
    const r = await this.db.query(
      `SELECT name, etag, data, collection_id, done, starts_at FROM dav_objects WHERE collection_id = ANY ($1) AND NOT deleted AND component = 'VTODO' ORDER BY done, starts_at NULLS LAST, lower(title)`, [lists.map((c) => c.id)]);
    return {
      lists: lists.map((c) => ({ id: c.id, name: c.name, color: c.color })),
      items: r.rows.map((x) => { const i = readItem(x.data)!; return { id: x.name, list: x.collection_id, etag: x.etag, title: i.title, description: i.description, due: i.due ? `${i.due.value.slice(0, 4)}-${i.due.value.slice(4, 6)}-${i.due.value.slice(6, 8)}` : null, done: x.done, priority: i.priority }; }),
    };
  }

  async saveTask(ctx: Ctx, list: string, f: { title: string; due: string | null; done: boolean; description: string; priority: number }, id?: string, etag?: string) {
    const c = await this.coll(ctx, "calendar", list);
    if (!c.components.includes("VTODO")) throw new BadRequestException({ error: "wrong_list", message: "That calendar doesn't hold tasks." });
    const old = id ? await this.store.object(c, id) : undefined;
    if (id && !old) throw new NotFoundException({ error: "not_found", message: "That task isn't there any more." });
    const uid = old?.uid ?? `${newUid()}@sampmail`;
    const name = id ?? nameOf(uid, "ics");
    const r = await this.store.put(c, name, writeTask(f, uid, old?.data), id ? { ifMatch: etag ?? "*" } : { ifNoneMatch: "*" });
    return { id: name, list: c.id, etag: r.etag };
  }

  async deleteTask(ctx: Ctx, list: string, id: string) { await this.store.remove(await this.coll(ctx, "calendar", list), id); return { ok: true }; }
}

const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const ContactBody = z.object({
  book: z.string().max(100).optional(),
  name: z.string().trim().max(200).default(""), firstName: z.string().trim().max(100).default(""), lastName: z.string().trim().max(100).default(""),
  emails: z.array(z.object({ type: z.enum(["", "work", "home", "other"]).default(""), value: email })).max(20).default([]),
  phones: z.array(z.object({ type: z.enum(["", "work", "home", "cell", "other"]).default(""), value: z.string().trim().min(3).max(40).regex(/^[0-9+()\-.\s/x]+$/i, "Digits, spaces and + ( ) - only.") })).max(20).default([]),
  org: z.string().trim().max(200).default(""), title: z.string().trim().max(200).default(""), note: z.string().max(5000).default(""),
  birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 1990-05-21.").nullable().default(null),
  etag: z.string().max(100).optional(),
}).refine((c) => c.name || c.firstName || c.lastName || c.emails.length, { message: "Give a name or an email address.", path: ["name"] });
const local = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/, "Use a date and time.");
const EventBody = z.object({
  title: z.string().trim().min(1, "Give the event a title.").max(300), start: local, end: local, allDay: z.boolean().default(false), timezone: z.string().max(60),
  location: z.string().trim().max(300).default(""), description: z.string().max(10_000).default(""), attendees: z.array(email).max(100).default([]),
  invite: z.boolean().default(true), etag: z.string().max(100).optional(),
});
const TaskBody = z.object({
  title: z.string().trim().min(1, "What needs doing?").max(300), due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null), done: z.boolean().default(false),
  description: z.string().max(10_000).default(""), priority: z.number().int().min(0).max(9).default(0), etag: z.string().max(100).optional(),
});
const CalendarBody = z.object({ name: z.string().trim().min(1, "Give it a name.").max(100), color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().default(null), tasks: z.boolean().default(false) });
const CalendarPatch = z.object({ name: z.string().trim().min(1).max(100).optional(), color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional(), timezone: z.string().max(60).nullable().optional() })
  .refine((b) => b.timezone == null || validZone(b.timezone), { message: "Unknown time zone.", path: ["timezone"] });
const Range = z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) }).refine((r) => new Date(r.to).getTime() - new Date(r.from).getTime() <= 400 * 864e5 && r.to > r.from, { message: "Ask for at most about a year at a time.", path: ["to"] });
const id = (s: string) => { if (!NAME.test(s)) throw new NotFoundException({ error: "not_found", message: "Not found." }); return s; };
const H = "x-webmail-session";

@Controller("webmail")
export class WorkspaceController {
  constructor(private wm: WebmailService, private ws: WorkspaceService) {}
  private s(h: string | undefined) { return this.wm.session(h); }

  @Public() @Get("contacts") async contacts(@Headers(H) h: string | undefined, @Query("q") q?: string) { return this.ws.contacts(await this.s(h), q?.trim().slice(0, 100) || undefined); }
  @Public() @Get("contacts/suggest") async suggest(@Headers(H) h: string | undefined, @Query("q") q = "") { return q.trim().length < 1 ? [] : this.ws.suggest(await this.s(h), q.trim().slice(0, 100)); }
  @Public() @Post("contacts") @HttpCode(201) async addContact(@Headers(H) h: string | undefined, @Body(new Zod(ContactBody)) b: z.infer<typeof ContactBody>) { return this.ws.saveContact(await this.s(h), b); }
  @Public() @Put("contacts/:id") async putContact(@Headers(H) h: string | undefined, @Param("id") i: string, @Body(new Zod(ContactBody)) b: z.infer<typeof ContactBody>) { return this.ws.saveContact(await this.s(h), b, id(i), b.etag); }
  @Public() @Delete("contacts/:id") async delContact(@Headers(H) h: string | undefined, @Param("id") i: string, @Query("book") book?: string) { return this.ws.deleteContact(await this.s(h), id(i), book); }

  @Public() @Get("calendars") async calendars(@Headers(H) h: string | undefined) { return this.ws.calendars(await this.s(h)); }
  @Public() @Post("calendars") @HttpCode(201) async addCalendar(@Headers(H) h: string | undefined, @Body(new Zod(CalendarBody)) b: z.infer<typeof CalendarBody>) { return this.ws.createCalendar(await this.s(h), b); }
  @Public() @Patch("calendars/:cal") async patchCalendar(@Headers(H) h: string | undefined, @Param("cal") c: string, @Body(new Zod(CalendarPatch)) b: z.infer<typeof CalendarPatch>) { return this.ws.updateCalendar(await this.s(h), id(c), b); }
  @Public() @Delete("calendars/:cal") async delCalendar(@Headers(H) h: string | undefined, @Param("cal") c: string) { return this.ws.deleteCalendar(await this.s(h), id(c)); }

  @Public() @Get("events") async events(@Headers(H) h: string | undefined, @Query(new Zod(Range)) r: z.infer<typeof Range>) { return this.ws.events(await this.s(h), new Date(r.from), new Date(r.to)); }
  @Public() @Get("events/:cal/:id") async event(@Headers(H) h: string | undefined, @Param("cal") c: string, @Param("id") i: string) { return this.ws.event(await this.s(h), id(c), id(i)); }
  @Public() @Post("events/:cal") @HttpCode(201) async addEvent(@Headers(H) h: string | undefined, @Param("cal") c: string, @Body(new Zod(EventBody)) b: z.infer<typeof EventBody>) { return this.ws.saveEvent(await this.s(h), id(c), b); }
  @Public() @Put("events/:cal/:id") async putEvent(@Headers(H) h: string | undefined, @Param("cal") c: string, @Param("id") i: string, @Body(new Zod(EventBody)) b: z.infer<typeof EventBody>) { return this.ws.saveEvent(await this.s(h), id(c), b, id(i), b.etag); }
  @Public() @Delete("events/:cal/:id") async delEvent(@Headers(H) h: string | undefined, @Param("cal") c: string, @Param("id") i: string, @Query("notify") n?: string) { return this.ws.deleteEvent(await this.s(h), id(c), id(i), n !== "false"); }

  @Public() @Get("tasks") async tasks(@Headers(H) h: string | undefined) { return this.ws.tasks(await this.s(h)); }
  @Public() @Post("tasks/:list") @HttpCode(201) async addTask(@Headers(H) h: string | undefined, @Param("list") l: string, @Body(new Zod(TaskBody)) b: z.infer<typeof TaskBody>) { return this.ws.saveTask(await this.s(h), id(l), b); }
  @Public() @Put("tasks/:list/:id") async putTask(@Headers(H) h: string | undefined, @Param("list") l: string, @Param("id") i: string, @Body(new Zod(TaskBody)) b: z.infer<typeof TaskBody>) { return this.ws.saveTask(await this.s(h), id(l), b, id(i), b.etag); }
  @Public() @Delete("tasks/:list/:id") async delTask(@Headers(H) h: string | undefined, @Param("list") l: string, @Param("id") i: string) { return this.ws.deleteTask(await this.s(h), id(l), id(i)); }
}
