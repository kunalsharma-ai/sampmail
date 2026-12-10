import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Injectable, NotFoundException, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import type { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { convert as htmlToText } from "html-to-text";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { Zod } from "../common/zod.js";
import { Public } from "../common/auth.js";
import { WebmailService, type Ctx } from "./webmail.js";
import { WorkspaceService } from "../dav/workspace.js";
import { automated, dueDate, findPromises, ownWords } from "./promises.js";
import { validZone } from "../dav/ical.js";

const MAX_SCAN = 300, MAX_MAP = 2000, MAX_SOURCE = 512 * 1024;
type Addr = { name: string; address: string };
const addr = (a?: { name?: string; address?: string }[]): Addr[] => (a ?? []).filter((x) => x.address).map((x) => ({ name: x.name ?? "", address: (x.address ?? "").toLowerCase() }));
const notFolder = (folder: string) => new NotFoundException({ error: "no_folder", message: `There's no folder called “${folder}”.` });

/** The text a person wrote in a message, for tasks and promises. */
async function textOf(source: Buffer) {
  const p = await simpleParser(source);
  const text = p.text ?? (typeof p.html === "string" ? htmlToText(p.html, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }, { selector: "a", options: { ignoreHref: true } }] }) : "");
  return { p, text };
}

/**
 * Extras in My Email: bookmarks, turning a message into a task, the promise tracker and the relationship map.
 * All of them work on the signed-in mailbox only, through its own IMAP session.
 */
@Injectable()
export class MailProductivityService {
  constructor(private db: Db, private wm: WebmailService, private ws: WorkspaceService) {}

  private async sentFolder(c: ImapFlow) { return this.wm.special(c, "\\Sent", "Sent"); }

  // ---- bookmarks

  async bookmarks(ctx: Ctx, q?: string) {
    const rows = (await this.db.query(
      `SELECT id, kind, title, note, message_id, folder, uid, sender, sent_at, url, created_at FROM mail_bookmarks
        WHERE mailbox_id = $1 AND ($2::text IS NULL OR title ILIKE '%' || $2 || '%' OR note ILIKE '%' || $2 || '%' OR coalesce(sender, '') ILIKE '%' || $2 || '%' OR coalesce(url, '') ILIKE '%' || $2 || '%')
        ORDER BY created_at DESC LIMIT 500`, [ctx.mailboxId, q ?? null])).rows;
    return rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, note: r.note, messageId: r.message_id, folder: r.folder, uid: r.uid, sender: r.sender, sentAt: r.sent_at, url: r.url, createdAt: r.created_at }));
  }

  async bookmarkMessage(ctx: Ctx, b: { folder: string; uid: number; note: string }) {
    const m = await this.wm.withImap(ctx, async (c) => {
      const lock = await c.getMailboxLock(b.folder).catch(() => { throw notFolder(b.folder); });
      try { return await c.fetchOne(String(b.uid), { envelope: true }, { uid: true }); } finally { lock.release(); }
    });
    if (!m || !m.envelope) throw new NotFoundException({ error: "not_found", message: "That message isn't in this folder any more." });
    const e = m.envelope;
    // Mail without a Message-ID still gets one stable key: folder and uid.
    const messageId = e.messageId || `<uid-${b.uid}@${b.folder}>`;
    const from = addr(e.from)[0];
    const r = await this.db.one(
      `INSERT INTO mail_bookmarks (mailbox_id, kind, title, note, message_id, folder, uid, sender, sent_at) VALUES ($1, 'message', $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (mailbox_id, message_id) WHERE kind = 'message' DO UPDATE SET note = CASE WHEN EXCLUDED.note = '' THEN mail_bookmarks.note ELSE EXCLUDED.note END, folder = EXCLUDED.folder, uid = EXCLUDED.uid
       RETURNING id`, [ctx.mailboxId, (e.subject || "(no subject)").slice(0, 500), b.note, messageId, b.folder, b.uid, from ? (from.name ? `${from.name} <${from.address}>` : from.address) : null, e.date ?? null]);
    return { id: r!.id };
  }

  async bookmarkLink(ctx: Ctx, b: { url: string; title: string; note: string }) {
    const r = await this.db.one(
      `INSERT INTO mail_bookmarks (mailbox_id, kind, title, note, url) VALUES ($1, 'link', $2, $3, $4)
       ON CONFLICT (mailbox_id, url) WHERE kind = 'link' DO UPDATE SET title = EXCLUDED.title, note = EXCLUDED.note RETURNING id`,
      [ctx.mailboxId, b.title || new URL(b.url).hostname, b.note, b.url]);
    return { id: r!.id };
  }

  async updateBookmark(ctx: Ctx, id: string, b: { title?: string; note?: string }) {
    const r = await this.db.one("UPDATE mail_bookmarks SET title = coalesce($3, title), note = coalesce($4, note) WHERE id = $1 AND mailbox_id = $2 RETURNING id", [id, ctx.mailboxId, b.title ?? null, b.note ?? null]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That bookmark isn't there any more." });
    return { ok: true };
  }

  async removeBookmark(ctx: Ctx, id: string) {
    await this.db.query("DELETE FROM mail_bookmarks WHERE id = $1 AND mailbox_id = $2", [id, ctx.mailboxId]);
    return { ok: true };
  }

  /** Where a bookmarked message is now: where it was, or wherever it was moved to. */
  async locate(ctx: Ctx, id: string) {
    const b = await this.db.one("SELECT message_id, folder, uid FROM mail_bookmarks WHERE id = $1 AND mailbox_id = $2 AND kind = 'message'", [id, ctx.mailboxId]);
    if (!b) throw new NotFoundException({ error: "not_found", message: "That bookmark isn't there any more." });
    const found = await this.wm.withImap(ctx, async (c) => this.findMessage(c, b.message_id, b.folder, b.uid));
    if (!found) throw new NotFoundException({ error: "message_gone", message: "That message has been deleted from the mailbox. You can remove the bookmark." });
    if (found.folder !== b.folder || found.uid !== b.uid) await this.db.query("UPDATE mail_bookmarks SET folder = $3, uid = $4 WHERE id = $1 AND mailbox_id = $2", [id, ctx.mailboxId, found.folder, found.uid]);
    return found;
  }

  private async findMessage(c: ImapFlow, messageId: string, folder: string | null, uid: number | null): Promise<{ folder: string; uid: number } | null> {
    const synthetic = /^<uid-\d+@/.test(messageId);
    const look = async (path: string) => {
      const lock = await c.getMailboxLock(path).catch(() => null);
      if (!lock) return null;
      try {
        if (synthetic) return path === folder && uid && (await c.fetchOne(String(uid), { uid: true }, { uid: true })) ? uid : null;
        const hits = (await c.search({ header: { "message-id": messageId } }, { uid: true })) || [];
        return hits.length ? (hits.includes(uid ?? -1) && path === folder ? uid! : hits[hits.length - 1]) : null;
      } finally { lock.release(); }
    };
    if (folder) { const u = await look(folder); if (u) return { folder, uid: u }; }
    if (synthetic) return null;
    for (const f of await c.list()) {
      if (f.path === folder || f.flags.has("\\Noselect") || f.path === "Legal Hold") continue;
      const u = await look(f.path);
      if (u) return { folder: f.path, uid: u };
    }
    return null;
  }

  // ---- email to task

  /** What a task made from this message would say, for the person to change before saving. */
  async taskDraft(ctx: Ctx, folder: string, uid: number, tz: string) {
    const { subject, from, date, text, messageId } = await this.message(ctx, folder, uid);
    const words = ownWords(text);
    const due = dueDate(words.split(/\n/).slice(0, 40).join(" "), date, tz);
    const lists = (await this.ws.tasks(ctx)).lists;
    return {
      title: (subject || "Follow up").replace(/^((re|fwd?|aw|wg)\s*:\s*)+/i, "").slice(0, 300) || "Follow up",
      due, priority: 0, lists,
      description: [`From ${from ? (from.name ? `${from.name} <${from.address}>` : from.address) : "unknown sender"}, ${date.toUTCString()}`, `Subject: ${subject || "(no subject)"}`, messageId ? `Message-ID: ${messageId}` : "", "", words.trim().slice(0, 2000)].filter((l, i) => l || i > 2).join("\n"),
    };
  }

  async messageToTask(ctx: Ctx, folder: string, uid: number, b: { list?: string; title: string; due: string | null; description: string; priority: number }) {
    await this.message(ctx, folder, uid);
    const r = await this.ws.saveTask(ctx, b.list ?? (await this.defaultList(ctx)), { title: b.title, due: b.due, done: false, description: b.description, priority: b.priority });
    return r;
  }

  private async defaultList(ctx: Ctx) {
    const l = (await this.ws.tasks(ctx)).lists[0];
    if (!l) throw new BadRequestException({ error: "no_task_list", message: "There's no task list. Make one in Tasks first." });
    return l.id;
  }

  private async message(ctx: Ctx, folder: string, uid: number) {
    return this.wm.withImap(ctx, async (c) => {
      const lock = await c.getMailboxLock(folder).catch(() => { throw notFolder(folder); });
      try {
        const m = await c.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
        if (!m || !m.source) throw new NotFoundException({ error: "not_found", message: "That message isn't in this folder any more." });
        const { p, text } = await textOf(m.source);
        return { subject: p.subject ?? "", from: addr(p.from?.value)[0], to: addr((Array.isArray(p.to) ? p.to.flatMap((x) => x.value) : p.to?.value)), date: p.date ?? new Date(m.internalDate ?? Date.now()), text, messageId: p.messageId ?? null };
      } finally { lock.release(); }
    });
  }

  // ---- promise tracker

  async promises(ctx: Ctx, status: "open" | "done" | "dismissed" | "all") {
    const rows = (await this.db.query(
      `SELECT id, direction, message_id, folder, uid, subject, counterpart, counterpart_name, sentence, due_on::text, message_at, status, task_id, found_at FROM mail_promises
        WHERE mailbox_id = $1 AND ($2 = 'all' OR status = $2) ORDER BY status = 'open' DESC, due_on NULLS LAST, message_at DESC LIMIT 500`, [ctx.mailboxId, status])).rows;
    const scan = await this.db.one("SELECT scanned_at, messages, found FROM mail_promise_scans WHERE mailbox_id = $1", [ctx.mailboxId]);
    const today = new Date().toISOString().slice(0, 10);
    return {
      lastScan: scan ? { at: scan.scanned_at, messages: scan.messages, found: scan.found } : null,
      items: rows.map((r) => ({ id: r.id, direction: r.direction, messageId: r.message_id, folder: r.folder, uid: r.uid, subject: r.subject, counterpart: r.counterpart, counterpartName: r.counterpart_name, sentence: r.sentence, due: r.due_on, overdue: r.status === "open" && !!r.due_on && r.due_on < today, messageAt: r.message_at, status: r.status, taskId: r.task_id })),
    };
  }

  /** Reads recent sent and received mail for promises. Only mail newer than the last scan (less a day) is read again. */
  async scanPromises(ctx: Ctx, days: number, tz: string) {
    const last = await this.db.one("SELECT scanned_at FROM mail_promise_scans WHERE mailbox_id = $1", [ctx.mailboxId]);
    const floor = new Date(Date.now() - days * 864e5);
    const since = last && new Date(last.scanned_at.getTime() - 864e5) > floor ? new Date(last.scanned_at.getTime() - 864e5) : floor;
    let messages = 0, found = 0;
    await this.wm.withImap(ctx, async (c) => {
      const sent = await this.sentFolder(c);
      for (const [folder, direction] of [[sent, "mine"], ["INBOX", "theirs"]] as const) {
        const lock = await c.getMailboxLock(folder).catch(() => null);
        if (!lock) continue;
        try {
          const uids = (((await c.search({ since }, { uid: true })) || []) as number[]).sort((a, b) => b - a).slice(0, MAX_SCAN);
          if (!uids.length) continue;
          for await (const m of c.fetch(uids, { uid: true, envelope: true, size: true, source: true, internalDate: true }, { uid: true })) {
            if (!m.source || (m.size ?? 0) > MAX_SOURCE) continue;
            const e = m.envelope!;
            const me = ctx.address.toLowerCase();
            const other = direction === "mine" ? addr(e.to).concat(addr(e.cc)).find((a) => a.address !== me) : addr(e.from)[0];
            if (!other || automated(other.address) || (direction === "theirs" && other.address === me)) continue;
            messages++;
            const { p, text } = await textOf(m.source);
            const at = p.date ?? new Date(m.internalDate ?? Date.now());
            const messageId = p.messageId ?? `<uid-${m.uid}@${folder}>`;
            for (const f of findPromises(text, at, tz)) {
              const r = await this.db.query(
                `INSERT INTO mail_promises (mailbox_id, direction, message_id, folder, uid, subject, counterpart, counterpart_name, sentence, due_on, message_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (mailbox_id, message_id, sentence) DO NOTHING`,
                [ctx.mailboxId, direction, messageId, folder, m.uid, (p.subject ?? "").slice(0, 500), other.address, other.name.slice(0, 200), f.sentence, f.due, at]);
              found += r.rowCount ?? 0;
            }
          }
        } finally { lock.release(); }
      }
    });
    await this.db.query(
      `INSERT INTO mail_promise_scans (mailbox_id, scanned_at, messages, found) VALUES ($1, now(), $2, $3)
       ON CONFLICT (mailbox_id) DO UPDATE SET scanned_at = now(), messages = EXCLUDED.messages, found = EXCLUDED.found`, [ctx.mailboxId, messages, found]);
    return { messages, found, since: since.toISOString() };
  }

  async updatePromise(ctx: Ctx, id: string, b: { status?: "open" | "done" | "dismissed"; due?: string | null }) {
    const r = await this.db.one(
      `UPDATE mail_promises SET status = coalesce($3, status), due_on = CASE WHEN $5 THEN $4::date ELSE due_on END, updated_at = now() WHERE id = $1 AND mailbox_id = $2 RETURNING id`,
      [id, ctx.mailboxId, b.status ?? null, b.due ?? null, b.due !== undefined]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That promise isn't in the list any more." });
    return { ok: true };
  }

  async promiseToTask(ctx: Ctx, id: string, list?: string) {
    const p = await this.db.one("SELECT direction, subject, counterpart, counterpart_name, sentence, due_on::text, message_at, task_id FROM mail_promises WHERE id = $1 AND mailbox_id = $2", [id, ctx.mailboxId]);
    if (!p) throw new NotFoundException({ error: "not_found", message: "That promise isn't in the list any more." });
    if (p.task_id) return { id: p.task_id, existing: true };
    const who = p.counterpart_name ? `${p.counterpart_name} <${p.counterpart}>` : p.counterpart;
    const title = p.direction === "mine" ? `Promised ${p.counterpart_name || p.counterpart}: ${p.sentence}` : `Chase ${p.counterpart_name || p.counterpart}: ${p.sentence}`;
    const t = await this.ws.saveTask(ctx, list ?? (await this.defaultList(ctx)), {
      title: title.slice(0, 300), due: p.due_on, done: false, priority: 0,
      description: `${p.direction === "mine" ? "You promised" : `${who} promised`} this in “${p.subject || "(no subject)"}” on ${new Date(p.message_at).toUTCString()}${p.direction === "mine" ? ` to ${who}` : ""}:\n\n${p.sentence}`,
    });
    await this.db.query("UPDATE mail_promises SET task_id = $3, updated_at = now() WHERE id = $1 AND mailbox_id = $2", [id, ctx.mailboxId, t.id]);
    return { id: t.id, existing: false };
  }

  // ---- relationship map

  /** Who this mailbox writes with, how often, how fast each side answers, and who is waiting on a reply. From message headers only. */
  async relationships(ctx: Ctx, days: number) {
    const me = ctx.address.toLowerCase();
    const since = new Date(Date.now() - days * 864e5);
    type Mail = { id: string | null; inReplyTo: string | null; at: number; other: Addr[]; answered: boolean; subject: string };
    const inbound: Mail[] = [], outbound: Mail[] = [];
    await this.wm.withImap(ctx, async (c) => {
      const sent = await this.sentFolder(c);
      for (const [folder, out] of [["INBOX", inbound], [sent, outbound]] as const) {
        const lock = await c.getMailboxLock(folder).catch(() => null);
        if (!lock) continue;
        try {
          const uids = (((await c.search({ since }, { uid: true })) || []) as number[]).sort((a, b) => b - a).slice(0, MAX_MAP);
          if (!uids.length) continue;
          for await (const m of c.fetch(uids, { uid: true, envelope: true, flags: true, internalDate: true }, { uid: true })) {
            const e = m.envelope!;
            const at = new Date(e.date ?? m.internalDate ?? Date.now()).getTime();
            const other = folder === "INBOX" ? addr(e.from) : [...addr(e.to), ...addr(e.cc)];
            out.push({ id: e.messageId ?? null, inReplyTo: e.inReplyTo ?? null, at, other: other.filter((a) => a.address !== me), answered: m.flags?.has("\\Answered") ?? false, subject: e.subject ?? "" });
          }
        } finally { lock.release(); }
      }
    });
    type P = { address: string; name: string; sent: number; received: number; first: number; last: number; lastIn: number; lastOut: number; myReplies: number[]; theirReplies: number[]; waiting: { subject: string; at: number } | null; recent: number };
    const people = new Map<string, P>();
    const person = (a: Addr) => {
      let p = people.get(a.address);
      if (!p) people.set(a.address, p = { address: a.address, name: a.name, sent: 0, received: 0, first: Infinity, last: 0, lastIn: 0, lastOut: 0, myReplies: [], theirReplies: [], waiting: null, recent: 0 });
      if (!p.name && a.name) p.name = a.name;
      return p;
    };
    const byId = new Map<string, Mail>();
    for (const m of [...inbound, ...outbound]) if (m.id) byId.set(m.id, m);
    const recentFrom = Date.now() - 30 * 864e5;
    for (const m of inbound) {
      for (const a of m.other.slice(0, 1)) {
        if (automated(a.address)) continue;
        const p = person(a);
        p.received++; p.first = Math.min(p.first, m.at); p.last = Math.max(p.last, m.at); p.lastIn = Math.max(p.lastIn, m.at);
        if (m.at >= recentFrom) p.recent++;
        const asked = m.inReplyTo ? byId.get(m.inReplyTo) : undefined;
        if (asked && outbound.includes(asked) && m.at > asked.at) p.theirReplies.push((m.at - asked.at) / 36e5);
      }
    }
    for (const m of outbound) {
      const replyTo = m.inReplyTo ? byId.get(m.inReplyTo) : undefined;
      for (const a of m.other.slice(0, 20)) {
        if (automated(a.address)) continue;
        const p = person(a);
        p.sent++; p.first = Math.min(p.first, m.at); p.last = Math.max(p.last, m.at); p.lastOut = Math.max(p.lastOut, m.at);
        if (m.at >= recentFrom) p.recent++;
      }
      if (replyTo && inbound.includes(replyTo) && m.at > replyTo.at) {
        const from = replyTo.other[0];
        if (from && people.has(from.address)) people.get(from.address)!.myReplies.push((m.at - replyTo.at) / 36e5);
      }
    }
    // Waiting on you: their latest message to you is newer than anything you sent them, and you haven't answered it.
    for (const m of inbound) {
      const a = m.other[0];
      const p = a && people.get(a.address);
      if (!p || m.answered || m.at !== p.lastIn || p.lastOut > m.at || Date.now() - m.at < 2 * 864e5) continue;
      p.waiting = { subject: m.subject, at: m.at };
    }
    const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.floor(s.length / 2)] * 10) / 10; };
    const list = [...people.values()].filter((p) => p.sent + p.received > 0);
    const top = Math.max(1, ...list.map((p) => p.sent + p.received));
    const out = list.map((p) => {
      const total = p.sent + p.received;
      const quiet = Date.now() - p.last > 30 * 864e5;
      return {
        address: p.address, name: p.name, domain: p.address.split("@")[1] ?? "", sent: p.sent, received: p.received, firstAt: new Date(p.first).toISOString(), lastAt: new Date(p.last).toISOString(),
        strength: Math.round((Math.log(1 + total) / Math.log(1 + top)) * 100) / 100,
        balance: total ? Math.round(((p.sent - p.received) / total) * 100) / 100 : 0,
        myReplyHours: median(p.myReplies), theirReplyHours: median(p.theirReplies),
        trend: quiet && total >= 4 ? "cooling" : p.first > recentFrom ? "new" : p.recent >= 3 ? "active" : "steady",
        waitingOnYou: p.waiting ? { subject: p.waiting.subject, since: new Date(p.waiting.at).toISOString() } : null,
      };
    }).sort((a, b) => b.sent + b.received - (a.sent + a.received));
    const domains = new Map<string, { domain: string; people: number; messages: number }>();
    for (const p of out) { const d = domains.get(p.domain) ?? { domain: p.domain, people: 0, messages: 0 }; d.people++; d.messages += p.sent + p.received; domains.set(p.domain, d); }
    return {
      me: ctx.address, days, read: { received: inbound.length, sent: outbound.length, capped: inbound.length >= MAX_MAP || outbound.length >= MAX_MAP },
      people: out.slice(0, 300), domains: [...domains.values()].sort((a, b) => b.messages - a.messages).slice(0, 50),
    };
  }
}

const H = "x-webmail-session";
const Tz = z.string().max(60).refine((s) => validZone(s), "Unknown time zone.").default("UTC");
const FolderUid = z.object({ folder: z.string().min(1).max(500) });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31.");
const BookmarkBody = z.union([
  z.object({ kind: z.literal("message"), folder: z.string().min(1).max(500), uid: z.number().int().positive(), note: z.string().max(2000).default("") }),
  z.object({ kind: z.literal("link"), url: z.url({ protocol: /^https?$/, message: "Enter a web address starting with http:// or https://." }).max(2000), title: z.string().trim().max(500).default(""), note: z.string().max(2000).default("") }),
]);
const BookmarkPatch = z.object({ title: z.string().trim().min(1).max(500).optional(), note: z.string().max(2000).optional() });
const TaskBody = z.object({ folder: z.string().min(1).max(500), list: z.string().max(200).optional(), title: z.string().trim().min(1, "What needs doing?").max(300), due: date.nullable().default(null), description: z.string().max(10_000).default(""), priority: z.number().int().min(0).max(9).default(0) });
const ScanBody = z.object({ days: z.number().int().min(1).max(365).default(30), tz: Tz });
const PromisePatch = z.object({ status: z.enum(["open", "done", "dismissed"]).optional(), due: date.nullable().optional() });

@Controller("webmail")
export class MailProductivityController {
  constructor(private wm: WebmailService, private svc: MailProductivityService) {}
  private s(h: string | undefined) { return this.wm.session(h); }

  @Public() @Get("bookmarks") async bookmarks(@Headers(H) h: string | undefined, @Query("q") q?: string) { return this.svc.bookmarks(await this.s(h), q?.trim().slice(0, 200) || undefined); }
  @Public() @Post("bookmarks") @HttpCode(201) async addBookmark(@Headers(H) h: string | undefined, @Body(new Zod(BookmarkBody)) b: z.infer<typeof BookmarkBody>) {
    const ctx = await this.s(h);
    return b.kind === "message" ? this.svc.bookmarkMessage(ctx, b) : this.svc.bookmarkLink(ctx, b);
  }
  @Public() @Patch("bookmarks/:id") async patchBookmark(@Headers(H) h: string | undefined, @Param("id", ParseUUIDPipe) id: string, @Body(new Zod(BookmarkPatch)) b: z.infer<typeof BookmarkPatch>) { return this.svc.updateBookmark(await this.s(h), id, b); }
  @Public() @Delete("bookmarks/:id") async delBookmark(@Headers(H) h: string | undefined, @Param("id", ParseUUIDPipe) id: string) { return this.svc.removeBookmark(await this.s(h), id); }
  @Public() @Get("bookmarks/:id/locate") async locate(@Headers(H) h: string | undefined, @Param("id", ParseUUIDPipe) id: string) { return this.svc.locate(await this.s(h), id); }

  @Public() @Get("messages/:uid/task") async taskDraft(@Headers(H) h: string | undefined, @Param("uid", ParseIntPipe) uid: number, @Query(new Zod(FolderUid.extend({ tz: Tz }))) q: { folder: string; tz: string }) { return this.svc.taskDraft(await this.s(h), q.folder, uid, q.tz); }
  @Public() @Post("messages/:uid/task") @HttpCode(201) async toTask(@Headers(H) h: string | undefined, @Param("uid", ParseIntPipe) uid: number, @Body(new Zod(TaskBody)) b: z.infer<typeof TaskBody>) { return this.svc.messageToTask(await this.s(h), b.folder, uid, b); }

  @Public() @Get("promises") async promises(@Headers(H) h: string | undefined, @Query("status") status = "open") {
    if (!["open", "done", "dismissed", "all"].includes(status)) throw new BadRequestException({ error: "invalid", message: "status is open, done, dismissed or all." });
    return this.svc.promises(await this.s(h), status as "open");
  }
  @Public() @Post("promises/scan") async scan(@Headers(H) h: string | undefined, @Body(new Zod(ScanBody)) b: z.infer<typeof ScanBody>) { return this.svc.scanPromises(await this.s(h), b.days, b.tz); }
  @Public() @Patch("promises/:id") async patchPromise(@Headers(H) h: string | undefined, @Param("id", ParseUUIDPipe) id: string, @Body(new Zod(PromisePatch)) b: z.infer<typeof PromisePatch>) { return this.svc.updatePromise(await this.s(h), id, b); }
  @Public() @Post("promises/:id/task") @HttpCode(201) async promiseTask(@Headers(H) h: string | undefined, @Param("id", ParseUUIDPipe) id: string, @Body(new Zod(z.object({ list: z.string().max(200).optional() }))) b: { list?: string }) { return this.svc.promiseToTask(await this.s(h), id, b.list); }

  @Public() @Get("relationships") async relationships(@Headers(H) h: string | undefined, @Query("days") days = "90") {
    const d = Number(days);
    if (!Number.isInteger(d) || d < 7 || d > 365) throw new BadRequestException({ error: "invalid", message: "days is between 7 and 365." });
    return this.svc.relationships(await this.s(h), d);
  }
}
