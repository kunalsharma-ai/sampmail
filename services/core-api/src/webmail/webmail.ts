import {
  BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpException, HttpStatus, Inject, Injectable, NotFoundException, Param,
  ParseIntPipe, Post, Query, Req, Res, ServiceUnavailableException, UnauthorizedException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { createHash, randomUUID } from "node:crypto";
import { ImapFlow, type ListResponse } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { clientIp, Public } from "../common/auth.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import { open, seal } from "../crypto/secretbox.js";

const SESSION_HOURS = 12;
const IDLE_MINUTES = 120;
const PAGE = 50;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;

interface Ctx { sessionId: string; mailboxId: string; address: string; name: string; password: string }

/** Key for one session's sealed password: needs the server key AND the session token (which is stored only hashed). */
const sessionKey = (secret: Buffer, token: string) => createHash("sha256").update(secret).update("\0webmail\0").update(token).digest();

const addrList = (a: AddressObject | AddressObject[] | undefined) =>
  (Array.isArray(a) ? a : a ? [a] : []).flatMap((x) => x.value).map((v) => ({ name: v.name || "", address: v.address || "" }));

@Injectable()
export class WebmailService {
  private failures = new Map<string, { count: number; since: number }>();
  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  private get cfg() {
    if (!this.config.webmail) throw new ServiceUnavailableException({ error: "webmail_unavailable", message: "Webmail isn't set up on this server yet. Use a mail app for now." });
    return this.config.webmail;
  }

  private imap(user: string, pass: string) {
    const c = this.cfg;
    return new ImapFlow({
      host: c.imap.host, port: c.imap.port, secure: c.imap.tls === "tls", doSTARTTLS: c.imap.tls === "starttls" ? true : c.imap.tls === "none" ? false : undefined,
      auth: { user, pass }, logger: false, tls: { rejectUnauthorized: c.rejectUnauthorized }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 60_000,
    });
  }

  /** Runs fn with a signed-in IMAP connection and always signs out afterwards. */
  private async withImap<T>(ctx: Ctx, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const c = this.imap(ctx.address, ctx.password);
    try {
      await c.connect();
    } catch (e) {
      if ((e as { authenticationFailed?: boolean }).authenticationFailed) {
        await this.db.query("UPDATE webmail_sessions SET revoked_at = now() WHERE id = $1", [ctx.sessionId]);
        throw new UnauthorizedException({ error: "mailbox_signed_out", message: "The mailbox password has changed. Sign in again." });
      }
      throw new ServiceUnavailableException({ error: "imap_unavailable", message: "Can't reach the mail server right now. Try again in a minute." });
    }
    try { return await fn(c); } finally { await c.logout().catch(() => c.close()); }
  }

  async login(address: string, password: string, ip: string | null, userAgent: string | null) {
    this.cfg;
    const f = this.failures.get(address);
    if (f && Date.now() - f.since < FAILURE_WINDOW_MS && f.count >= MAX_FAILURES) {
      throw new HttpException({ error: "too_many_attempts", message: "Too many wrong attempts. Wait 15 minutes, or ask your administrator for a new mailbox password." }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const fail = () => {
      const fresh = !f || Date.now() - f.since >= FAILURE_WINDOW_MS;
      this.failures.set(address, fresh ? { count: 1, since: Date.now() } : { count: f!.count + 1, since: f!.since });
      return new UnauthorizedException({ error: "bad_credentials", message: "Email address or mailbox password is wrong." });
    };
    const mb = await this.db.one("SELECT id, name FROM mailboxes WHERE address = $1 AND status = 'active'", [address]);
    if (!mb) throw fail();
    // The mail server is the judge of the password.
    const c = this.imap(address, password);
    try { await c.connect(); }
    catch (e) {
      if ((e as { authenticationFailed?: boolean }).authenticationFailed) throw fail();
      throw new ServiceUnavailableException({ error: "imap_unavailable", message: "Can't reach the mail server right now. Try again in a minute." });
    } finally { await c.logout().catch(() => c.close()); }
    this.failures.delete(address);

    const token = newToken("smw");
    await this.db.query(
      `INSERT INTO webmail_sessions (mailbox_id, token_hash, secret_enc, ip, user_agent, expires_at) VALUES ($1,$2,$3,$4,$5, now() + make_interval(hours => $6))`,
      [mb.id, sha256(token), seal(sessionKey(this.config.secretKey, token), password, `webmail:${mb.id}`), ip, userAgent?.slice(0, 300) ?? null, SESSION_HOURS]);
    return { token, address, name: mb.name };
  }

  async session(header: string | undefined): Promise<Ctx> {
    const m = /^(?:Bearer )?(smw_\S+)$/.exec(header ?? "");
    if (!m) throw new UnauthorizedException({ error: "unauthenticated", message: "Sign in to your mailbox." });
    const s = await this.db.one(
      `UPDATE webmail_sessions w SET last_seen_at = now() FROM mailboxes mb
        WHERE w.token_hash = $1 AND w.revoked_at IS NULL AND w.expires_at > now() AND w.last_seen_at > now() - make_interval(mins => $2)
          AND mb.id = w.mailbox_id AND mb.status = 'active'
        RETURNING w.id, w.mailbox_id, w.secret_enc, mb.address, mb.name`, [sha256(m[1]), IDLE_MINUTES]);
    if (!s) throw new UnauthorizedException({ error: "unauthenticated", message: "Your mailbox session has ended. Sign in again." });
    return { sessionId: s.id, mailboxId: s.mailbox_id, address: s.address, name: s.name, password: open(sessionKey(this.config.secretKey, m[1]), s.secret_enc, `webmail:${s.mailbox_id}`) };
  }

  async logout(ctx: Ctx) {
    await this.db.query("UPDATE webmail_sessions SET revoked_at = now() WHERE id = $1", [ctx.sessionId]);
    return { ok: true };
  }

  folders(ctx: Ctx) {
    return this.withImap(ctx, async (c) => {
      const list: ListResponse[] = await c.list({ statusQuery: { messages: true, unseen: true } });
      return list.filter((f) => !f.flags.has("\\Noselect")).map((f) => ({ path: f.path, name: f.name, specialUse: f.specialUse ?? (f.path.toUpperCase() === "INBOX" ? "\\Inbox" : null), total: f.status?.messages ?? 0, unseen: f.status?.unseen ?? 0 }));
    });
  }

  messages(ctx: Ctx, folder: string, page: number, q?: string) {
    return this.withImap(ctx, async (c) => {
      const lock = await c.getMailboxLock(folder).catch(() => { throw new NotFoundException({ error: "no_folder", message: `There's no folder called “${folder}”.` }); });
      try {
        const exists = (c.mailbox as { exists: number }).exists;
        let range: string | number[]; let total = exists;
        const opts = { uid: true, envelope: true, flags: true, size: true, internalDate: true, bodyStructure: true } as const;
        if (q) {
          const uids = ((await c.search({ text: q }, { uid: true })) || []).sort((a, b) => b - a);
          total = uids.length;
          range = uids.slice((page - 1) * PAGE, page * PAGE);
          if (!range.length) return { folder, page, total, messages: [] };
        } else {
          const end = exists - (page - 1) * PAGE;
          if (end < 1) return { folder, page, total, messages: [] };
          range = `${Math.max(1, end - PAGE + 1)}:${end}`;
        }
        const out = [];
        for await (const m of c.fetch(range, opts, q ? { uid: true } : {})) {
          const e = m.envelope!;
          out.push({
            uid: m.uid, subject: e.subject ?? "", date: (e.date ?? m.internalDate)?.toString() ? new Date(e.date ?? m.internalDate!).toISOString() : null,
            from: (e.from ?? []).map((a) => ({ name: a.name ?? "", address: a.address ?? "" })), to: (e.to ?? []).map((a) => ({ name: a.name ?? "", address: a.address ?? "" })),
            seen: m.flags?.has("\\Seen") ?? false, flagged: m.flags?.has("\\Flagged") ?? false, answered: m.flags?.has("\\Answered") ?? false,
            size: m.size ?? 0, attachments: hasAttachment(m.bodyStructure),
          });
        }
        out.sort((a, b) => b.uid - a.uid);
        return { folder, page, total, pageSize: PAGE, messages: out };
      } finally { lock.release(); }
    });
  }

  read(ctx: Ctx, folder: string, uid: number) {
    return this.withImap(ctx, async (c) => {
      const lock = await c.getMailboxLock(folder).catch(() => { throw new NotFoundException({ error: "no_folder", message: `There's no folder called “${folder}”.` }); });
      try {
        const m = await c.fetchOne(String(uid), { source: true, flags: true }, { uid: true });
        if (!m || !m.source) throw new NotFoundException({ error: "not_found", message: "That message isn't in this folder any more." });
        if (!m.flags?.has("\\Seen")) await c.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
        const p = await simpleParser(m.source);
        return {
          uid, folder, subject: p.subject ?? "", date: p.date?.toISOString() ?? null, messageId: p.messageId ?? null, references: p.references ?? null,
          from: addrList(p.from), to: addrList(p.to), cc: addrList(p.cc), replyTo: addrList(p.replyTo),
          html: typeof p.html === "string" ? p.html : null, text: p.text ?? "", flagged: m.flags?.has("\\Flagged") ?? false,
          attachments: p.attachments.filter((a) => a.contentDisposition !== "inline" || !a.cid).map((a, i) => ({ index: i, filename: a.filename ?? `attachment-${i + 1}`, contentType: a.contentType, size: a.size })),
        };
      } finally { lock.release(); }
    });
  }

  attachment(ctx: Ctx, folder: string, uid: number, index: number) {
    return this.withImap(ctx, async (c) => {
      const lock = await c.getMailboxLock(folder);
      try {
        const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
        if (!m || !m.source) throw new NotFoundException({ error: "not_found", message: "That message isn't in this folder any more." });
        const p = await simpleParser(m.source);
        const a = p.attachments.filter((x) => x.contentDisposition !== "inline" || !x.cid)[index];
        if (!a) throw new NotFoundException({ error: "not_found", message: "That attachment doesn't exist." });
        return { filename: a.filename ?? `attachment-${index + 1}`, contentType: a.contentType || "application/octet-stream", content: a.content };
      } finally { lock.release(); }
    });
  }

  flags(ctx: Ctx, folder: string, uid: number, b: { seen?: boolean; flagged?: boolean }) {
    return this.withImap(ctx, async (c) => {
      const lock = await c.getMailboxLock(folder);
      try {
        for (const [k, flag] of [["seen", "\\Seen"], ["flagged", "\\Flagged"]] as const) {
          if (b[k] === true) await c.messageFlagsAdd(String(uid), [flag], { uid: true });
          if (b[k] === false) await c.messageFlagsRemove(String(uid), [flag], { uid: true });
        }
        return { ok: true };
      } finally { lock.release(); }
    });
  }

  /** Moves a message; "trash" goes to the Trash folder, or deletes for good when it's already there. */
  move(ctx: Ctx, folder: string, uid: number, to: string) {
    return this.withImap(ctx, async (c) => {
      const trash = to === "trash" ? await this.special(c, "\\Trash", "Trash") : null;
      const dest = trash ?? to;
      const lock = await c.getMailboxLock(folder);
      try {
        if (folder === dest) { await c.messageDelete(String(uid), { uid: true }); return { ok: true, deleted: true }; }
        const r = await c.messageMove(String(uid), dest, { uid: true });
        if (!r) throw new BadRequestException({ error: "move_failed", message: `Couldn't move the message to “${dest}”.` });
        return { ok: true, movedTo: dest };
      } finally { lock.release(); }
    });
  }

  /** Path of the folder with a special use, creating it (with `fallback` as name) when the server has none. */
  private async special(c: ImapFlow, use: string, fallback: string) {
    const list = await c.list();
    const f = list.find((x) => x.specialUse === use) ?? list.find((x) => x.path.toLowerCase() === fallback.toLowerCase());
    if (f) return f.path;
    await c.mailboxCreate(fallback);
    return fallback;
  }

  async send(ctx: Ctx, b: { to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; html?: string; inReplyTo?: string; references?: string[] }) {
    const cfg = this.cfg;
    const domain = ctx.address.split("@")[1];
    const mail = new MailComposer({
      from: { name: ctx.name, address: ctx.address }, to: b.to, cc: b.cc, bcc: b.bcc, subject: b.subject, text: b.text, html: b.html,
      inReplyTo: b.inReplyTo, references: b.references, messageId: `<${randomUUID()}@${domain}>`, date: new Date(),
    });
    const raw: Buffer = await new Promise((res, rej) => mail.compile().build((e: Error | null, m: Buffer) => (e ? rej(e) : res(m))));
    const t = nodemailer.createTransport({
      host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.tls === "tls", requireTLS: cfg.smtp.tls === "starttls", ignoreTLS: cfg.smtp.tls === "none",
      auth: { user: ctx.address, pass: ctx.password }, tls: { rejectUnauthorized: cfg.rejectUnauthorized }, connectionTimeout: 10_000,
    });
    try {
      await t.sendMail({ envelope: { from: ctx.address, to: [...b.to, ...b.cc, ...b.bcc] }, raw });
    } catch (e) {
      const err = e as { responseCode?: number; response?: string; message: string };
      if (err.responseCode === 535) throw new UnauthorizedException({ error: "mailbox_signed_out", message: "The mailbox password has changed. Sign in again." });
      throw new BadRequestException({ error: "send_failed", message: `The mail server didn't accept the message: ${err.response ?? err.message}` });
    } finally { t.close(); }
    // Keep a copy in Sent. If that fails the message has still gone, so say so rather than fail.
    let savedToSent = true;
    try {
      await this.withImap(ctx, async (c) => {
        const sent = await this.special(c, "\\Sent", "Sent");
        await c.append(sent, raw, ["\\Seen"]);
        if (b.inReplyTo) {
          const lock = await c.getMailboxLock("INBOX");
          try { const uids = (await c.search({ header: { "message-id": b.inReplyTo } }, { uid: true })) || []; if (uids.length) await c.messageFlagsAdd(uids, ["\\Answered"], { uid: true }); } finally { lock.release(); }
        }
      });
    } catch { savedToSent = false; }
    return { ok: true, savedToSent };
  }
}

function hasAttachment(node: unknown): boolean {
  const n = node as { disposition?: string; childNodes?: unknown[] } | undefined;
  if (!n) return false;
  if (n.disposition === "attachment") return true;
  return (n.childNodes ?? []).some(hasAttachment);
}

const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const LoginBody = z.object({ address: email, password: z.string().min(1, "Enter the mailbox password.").max(200) });
const folder = z.string().min(1).max(200).default("INBOX");
const ListQuery = z.object({ folder, page: z.coerce.number().int().min(1).max(10_000).default(1), q: z.string().trim().max(200).optional().transform((v) => v || undefined) });
const FolderQuery = z.object({ folder });
const FlagsBody = z.object({ folder, seen: z.boolean().optional(), flagged: z.boolean().optional() });
const MoveBody = z.object({ folder, to: z.string().min(1).max(200) });
const list = z.array(email).max(100).default([]);
const SendBody = z.object({
  to: list, cc: list, bcc: list, subject: z.string().max(300).transform((s) => s.replace(/[\r\n]+/g, " ")),
  text: z.string().max(500_000), html: z.string().max(1_000_000).optional(),
  inReplyTo: z.string().max(500).optional(), references: z.array(z.string().max(500)).max(50).optional(),
}).refine((b) => b.to.length + b.cc.length + b.bcc.length > 0, { message: "Add at least one recipient.", path: ["to"] });

/** Webmail. Its own sign-in (mailbox address + mailbox password), separate from SampMail accounts. */
@Controller("webmail")
export class WebmailController {
  constructor(private wm: WebmailService) {}

  @Public() @Post("login") @HttpCode(200)
  login(@Body(new Zod(LoginBody)) b: z.infer<typeof LoginBody>, @Req() r: Request) { return this.wm.login(b.address, b.password, clientIp(r), r.headers["user-agent"] ?? null); }

  @Public() @Post("logout") @HttpCode(200)
  async logout(@Headers("x-webmail-session") h: string | undefined) { return this.wm.logout(await this.wm.session(h)); }

  @Public() @Get("me")
  async me(@Headers("x-webmail-session") h: string | undefined) { const s = await this.wm.session(h); return { address: s.address, name: s.name }; }

  @Public() @Get("folders")
  async folders(@Headers("x-webmail-session") h: string | undefined) { return this.wm.folders(await this.wm.session(h)); }

  @Public() @Get("messages")
  async messages(@Headers("x-webmail-session") h: string | undefined, @Query(new Zod(ListQuery)) q: z.infer<typeof ListQuery>) { return this.wm.messages(await this.wm.session(h), q.folder, q.page, q.q); }

  @Public() @Get("messages/:uid")
  async read(@Headers("x-webmail-session") h: string | undefined, @Param("uid", ParseIntPipe) uid: number, @Query(new Zod(FolderQuery)) q: z.infer<typeof FolderQuery>) { return this.wm.read(await this.wm.session(h), q.folder, uid); }

  @Public() @Get("messages/:uid/attachments/:index")
  async attachment(@Headers("x-webmail-session") h: string | undefined, @Param("uid", ParseIntPipe) uid: number, @Param("index", ParseIntPipe) index: number, @Query(new Zod(FolderQuery)) q: z.infer<typeof FolderQuery>, @Res() res: Response) {
    const a = await this.wm.attachment(await this.wm.session(h), q.folder, uid, index);
    // Always a download, never rendered in the app's origin.
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
    res.setHeader("x-content-type-options", "nosniff");
    res.send(a.content);
  }

  @Public() @Post("messages/:uid/flags") @HttpCode(200)
  async flags(@Headers("x-webmail-session") h: string | undefined, @Param("uid", ParseIntPipe) uid: number, @Body(new Zod(FlagsBody)) b: z.infer<typeof FlagsBody>) { return this.wm.flags(await this.wm.session(h), b.folder, uid, b); }

  @Public() @Post("messages/:uid/move") @HttpCode(200)
  async move(@Headers("x-webmail-session") h: string | undefined, @Param("uid", ParseIntPipe) uid: number, @Body(new Zod(MoveBody)) b: z.infer<typeof MoveBody>) { return this.wm.move(await this.wm.session(h), b.folder, uid, b.to); }

  @Public() @Post("send") @HttpCode(200)
  async send(@Headers("x-webmail-session") h: string | undefined, @Body(new Zod(SendBody)) b: z.infer<typeof SendBody>) { return this.wm.send(await this.wm.session(h), b); }
}
