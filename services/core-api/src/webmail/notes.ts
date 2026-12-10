import { Body, Controller, Delete, Get, Headers, HttpCode, Injectable, NotFoundException, Param, ParseIntPipe, Post, Put } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { convert as htmlToText } from "html-to-text";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { z } from "zod";
import { Zod } from "../common/zod.js";
import { Public } from "../common/auth.js";
import { WebmailService, type Ctx } from "./webmail.js";

/**
 * Notes, kept as messages in the mailbox's "Notes" folder in the format Apple Notes and other IMAP notes apps use
 * (X-Uniform-Type-Identifier: com.apple.mail-note), so the same notes show on an iPhone that has the mail account.
 */
export const NOTES_FOLDER = "Notes";
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Like Apple Notes, the first line of the body is the title; it isn't repeated when the text already starts with it. */
const toHtml = (title: string, text: string) => {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() === title.trim()) lines.shift();
  return `<html><head><meta charset="utf-8"></head><body><div><b>${esc(title)}</b></div>${lines.map((l) => `<div>${l ? esc(l) : "<br>"}</div>`).join("")}</body></html>`;
};
const decode = (s: string) => s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&");
/** Notes apps write one <div> per line (an empty line is <div><br></div>); read that exactly, anything else as general HTML. */
const toText = (html: string) => {
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
  const divs = [...body.matchAll(/<div[^>]*>((?:(?!<div)[\s\S])*?)<\/div>/gi)];
  if (divs.length && !body.replace(/<div[^>]*>((?:(?!<div)[\s\S])*?)<\/div>/gi, "").trim())
    return divs.map((d) => decode(d[1].replace(/<br\s*\/?>/gi, "").replace(/<[^>]+>/g, ""))).join("\n");
  return htmlToText(html, { wordwrap: false, selectors: [{ selector: "img", format: "skip" }] });
};
const bodyText = (p: { text?: string; html?: string | false }) => (typeof p.html === "string" ? toText(p.html) : p.text ?? "");

@Injectable()
export class NotesService {
  constructor(private wm: WebmailService) {}

  private async folder(c: ImapFlow) {
    const list = await c.list();
    const f = list.find((x) => x.path === NOTES_FOLDER) ?? list.find((x) => x.path.toLowerCase() === "notes");
    if (f) return f.path;
    await c.mailboxCreate(NOTES_FOLDER);
    return NOTES_FOLDER;
  }

  private async build(ctx: Ctx, b: { title: string; text: string }, uuid: string, created: Date) {
    const mail = new MailComposer({
      from: { name: ctx.name, address: ctx.address }, subject: b.title, html: toHtml(b.title, b.text), date: new Date(), messageId: `<${uuid}@${ctx.address.split("@")[1]}>`,
      headers: { "X-Uniform-Type-Identifier": "com.apple.mail-note", "X-Universally-Unique-Identifier": uuid, "X-Mail-Created-Date": created.toUTCString() },
    });
    return new Promise<Buffer>((res, rej) => mail.compile().build((e: Error | null, m: Buffer) => (e ? rej(e) : res(m))));
  }

  list(ctx: Ctx) {
    return this.wm.withImap(ctx, async (c) => {
      const path = await this.folder(c);
      const lock = await c.getMailboxLock(path);
      try {
        const out: { uid: number; title: string; updated: string | null; preview: string }[] = [];
        if ((c.mailbox as { exists: number }).exists === 0) return out;
        for await (const m of c.fetch("1:*", { uid: true, envelope: true, internalDate: true, source: { maxLength: 4096 } })) {
          const p = await simpleParser(m.source ?? Buffer.alloc(0)).catch(() => null);
          const text = p ? bodyText(p) : "";
          const title = m.envelope?.subject ?? "";
          out.push({ uid: m.uid, title, updated: (m.envelope?.date ?? m.internalDate) ? new Date(m.envelope?.date ?? m.internalDate!).toISOString() : null, preview: (text.split("\n")[0].trim() === title.trim() ? text.slice(text.indexOf("\n") + 1 || text.length) : text).replace(/\s+/g, " ").trim().slice(0, 140) });
        }
        return out.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
      } finally { lock.release(); }
    });
  }

  read(ctx: Ctx, uid: number) {
    return this.wm.withImap(ctx, async (c) => {
      const path = await this.folder(c);
      const lock = await c.getMailboxLock(path);
      try {
        const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
        if (!m || !m.source) throw new NotFoundException({ error: "not_found", message: "That note isn't there any more." });
        const p = await simpleParser(m.source);
        const title = p.subject ?? "";
        let text = bodyText(p);
        // Apple Notes repeats the title as the first line of the body.
        if (text.split("\n")[0].trim() === title.trim()) text = text.slice(text.indexOf("\n") + 1 || text.length);
        return { uid, title, text, updated: p.date?.toISOString() ?? null };
      } finally { lock.release(); }
    });
  }

  /** Saves a note. Editing replaces the stored message (keeping the note's UUID), as notes apps do. */
  save(ctx: Ctx, b: { title: string; text: string }, uid?: number) {
    return this.wm.withImap(ctx, async (c) => {
      const path = await this.folder(c);
      let uuid = randomUUID().toUpperCase(), created = new Date();
      if (uid) {
        const lock = await c.getMailboxLock(path);
        try {
          const m = await c.fetchOne(String(uid), { headers: ["x-universally-unique-identifier", "x-mail-created-date"] }, { uid: true });
          if (!m) throw new NotFoundException({ error: "not_found", message: "That note isn't there any more." });
          const h = (m.headers ?? Buffer.alloc(0)).toString();
          uuid = /x-universally-unique-identifier:\s*(\S+)/i.exec(h)?.[1] ?? uuid;
          const d = /x-mail-created-date:\s*(.+)/i.exec(h)?.[1];
          if (d && !Number.isNaN(Date.parse(d))) created = new Date(d);
        } finally { lock.release(); }
      }
      const r = await c.append(path, await this.build(ctx, b, uuid, created), ["\\Seen"]);
      if (uid) await this.wm.deleteFrom(c, path, uid);
      return { uid: r && typeof r === "object" && "uid" in r ? r.uid ?? null : null, title: b.title };
    });
  }

  remove(ctx: Ctx, uid: number) {
    return this.wm.withImap(ctx, async (c) => { await this.wm.deleteFrom(c, await this.folder(c), uid); return { ok: true }; });
  }
}

const NoteBody = z.object({ title: z.string().trim().max(200).transform((s) => s.replace(/[\r\n]+/g, " ")), text: z.string().max(200_000) })
  .transform((b) => ({ ...b, title: b.title || b.text.trim().split(/\r?\n/)[0].slice(0, 80) || "New note" }));
const H = "x-webmail-session";

@Controller("webmail/notes")
export class NotesController {
  constructor(private wm: WebmailService, private notes: NotesService) {}
  @Public() @Get() async list(@Headers(H) h: string | undefined) { return this.notes.list(await this.wm.session(h)); }
  @Public() @Get(":uid") async read(@Headers(H) h: string | undefined, @Param("uid", ParseIntPipe) uid: number) { return this.notes.read(await this.wm.session(h), uid); }
  @Public() @Post() @HttpCode(201) async add(@Headers(H) h: string | undefined, @Body(new Zod(NoteBody)) b: z.infer<typeof NoteBody>) { return this.notes.save(await this.wm.session(h), b); }
  @Public() @Put(":uid") async put(@Headers(H) h: string | undefined, @Param("uid", ParseIntPipe) uid: number, @Body(new Zod(NoteBody)) b: z.infer<typeof NoteBody>) { return this.notes.save(await this.wm.session(h), b, uid); }
  @Public() @Delete(":uid") async del(@Headers(H) h: string | undefined, @Param("uid", ParseIntPipe) uid: number) { return this.notes.remove(await this.wm.session(h), uid); }
}
