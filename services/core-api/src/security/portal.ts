import {
  BadRequestException, Body, Controller, ForbiddenException, Get, GoneException, Headers, HttpCode, Inject, Injectable, Logger,
  NotFoundException, Param, ParseUUIDPipe, Post, Req, Res, ServiceUnavailableException, UnauthorizedException, type OnModuleDestroy,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { clientIp, Public } from "../common/auth.js";
import { Throttle } from "../common/throttle.js";
import { AuditService } from "../audit/audit.service.js";
import { SystemMail } from "../system/system-mail.js";
import { DEFAULT_ATTACHMENT_BYTES, WebmailService, type Ctx } from "../webmail/webmail.js";
import { hashPassword, verifyPassword } from "../crypto/password.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import { OrgKeys } from "./keys.js";

/**
 * Confidential messages. The message never leaves SampMail: it is stored encrypted with the organisation's key
 * (customer-held keys cover it), and each recipient gets an ordinary email with a personal link. Opening the link
 * needs a one-time code emailed to that address, or a passcode the sender shares another way. The sender sees every
 * open, can revoke access, and the content is erased when the message expires. Recipients can reply on the page;
 * replies land in the sender's inbox.
 */

interface Content { text: string; attachments: { filename: string; contentType: string; content: string }[] }
const SESSION_MINUTES = 30, CODE_MINUTES = 10, MAX_TRIES = 5;
const hex = (s: string) => sha256(s).toString("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const mask = (a: string) => { const [l, d] = a.split("@"); return `${l.slice(0, 2)}${"•".repeat(Math.max(1, Math.min(6, l.length - 2)))}@${d}`; };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const day = (d: Date) => d.toUTCString().replace(/:\d\d GMT$/, " UTC");

const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const SendBody = z.object({
  to: z.array(email).min(1, "Add at least one recipient.").max(50),
  cc: z.array(email).max(50).default([]),
  subject: z.string().trim().max(250).default(""),
  text: z.string().max(200_000).default(""),
  attachments: z.array(z.object({
    filename: z.string().trim().min(1).max(200).transform((s) => s.replace(/[\r\n\\/]+/g, "_")),
    contentType: z.string().max(200).regex(/^[\w.+-]+\/[\w.+-]+$/, "Not a valid file type.").optional(),
    content: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, "Not valid base64."),
  })).max(20).default([]),
  expiresDays: z.number().int().min(1).max(90).default(7),
  verify: z.enum(["email_code", "passcode", "link"]).default("email_code"),
  passcode: z.string().min(6, "Use at least 6 characters for the passcode.").max(100).optional(),
  allowReply: z.boolean().default(true),
  allowDownload: z.boolean().default(true),
}).refine((b) => b.verify !== "passcode" || !!b.passcode, { message: "Choose a passcode to give the recipients.", path: ["passcode"] });
export type ConfidentialInput = z.infer<typeof SendBody>;
const TokenBody = z.object({ token: z.string().regex(/^smc_[A-Za-z0-9_-]{20,80}$/, "This link isn't complete. Copy the whole link from the email.") });
const VerifyBody = TokenBody.extend({ code: z.string().trim().max(100).optional() });
const ReplyBody = z.object({ text: z.string().trim().min(1, "Write a reply.").max(50_000) });
const ExpiryBody = z.object({ days: z.number().int().min(1).max(90) });

@Injectable()
export class ConfidentialService {
  private log = new Logger("Confidential");
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private keys: OrgKeys, private wm: WebmailService, private mail: SystemMail,
    private audit: AuditService, private throttle: Throttle) {}

  get available() { return !!this.config.webAppUrl && !!this.config.webmail; }
  private link(token: string) { return `${this.config.webAppUrl}/#secure=${token}`; }
  private aad(id: string) { return `confidential:${id}`; }
  private async seal(orgId: string, id: string, v: unknown) { return this.keys.encrypt(orgId, Buffer.from(JSON.stringify(v)), this.aad(id)); }
  private async open<T>(orgId: string, id: string, blob: Buffer): Promise<T> { return JSON.parse((await this.keys.decrypt(orgId, blob, this.aad(id))).toString("utf8")) as T; }

  // ---- Sender (webmail) ----
  async send(ctx: Ctx, b: ConfidentialInput) {
    if (!this.config.webAppUrl) throw new ServiceUnavailableException({ error: "confidential_unavailable", message: "Confidential messages need WEB_APP_URL set on this server, so recipients have a page to open." });
    if (b.verify === "email_code" && !this.mail.configured) throw new BadRequestException({ error: "codes_unavailable", message: "This server can't email codes yet (SampMail's own email isn't set up). Use a passcode instead." });
    const files = b.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType ?? "application/octet-stream", content: a.content }));
    const bytes = files.reduce((n, f) => n + Math.floor((f.content.length * 3) / 4), 0) + Buffer.byteLength(b.text);
    const limit = this.config.webmail?.maxAttachmentBytes ?? DEFAULT_ATTACHMENT_BYTES;
    if (bytes > limit * 3) throw new BadRequestException({ error: "too_large", message: `Confidential messages can be up to ${Math.round((limit * 3) / 1048576)} MB.` });
    const rcpts = [...new Set([...b.to, ...b.cc])];
    const mb = (await this.db.one<{ id: string; org_id: string }>("SELECT id, org_id FROM mailboxes WHERE id = $1", [ctx.mailboxId]))!;
    const expires = new Date(Date.now() + b.expiresDays * 86_400_000);
    const msg = (await this.db.one<{ id: string }>(
      `INSERT INTO confidential_messages (org_id, mailbox_id, sender, sender_name, subject, bytes, files, verify, passcode_hash, allow_reply, allow_download, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [mb.org_id, mb.id, ctx.address, ctx.name, b.subject, bytes, files.length, b.verify, b.passcode ? await hashPassword(b.passcode) : null, b.allowReply, b.allowDownload, expires]))!;
    try {
      const content = await this.seal(mb.org_id, msg.id, { text: b.text, attachments: files } satisfies Content);
      await this.db.query("UPDATE confidential_messages SET content = $2 WHERE id = $1", [msg.id, content]);
    } catch (e) { await this.db.query("DELETE FROM confidential_messages WHERE id = $1", [msg.id]); throw e; }

    const sent: string[] = [], failed: { address: string; problem: string }[] = [];
    for (const address of rcpts) {
      const token = newToken("smc");
      const r = (await this.db.one<{ id: string }>("INSERT INTO confidential_recipients (message_id, address, token_hash) VALUES ($1,$2,$3) RETURNING id", [msg.id, address, hex(token)]))!;
      try {
        await this.wm.submit(ctx, [address], await this.notice(ctx, address, b, expires, token));
        sent.push(address);
      } catch (e) {
        await this.db.query("UPDATE confidential_recipients SET revoked_at = now() WHERE id = $1", [r.id]);
        failed.push({ address, problem: (e as { response?: { message?: string } }).response?.message ?? (e as Error).message });
      }
    }
    if (!sent.length) {
      await this.db.query("DELETE FROM confidential_messages WHERE id = $1", [msg.id]);
      throw new BadRequestException({ error: "send_failed", message: failed[0]?.problem ?? "The message couldn't be sent." });
    }
    await this.event(msg.id, null, "sent", null, null);
    await this.audit.record({ orgId: mb.org_id, action: "confidential.sent", target: ctx.address, detail: { id: msg.id, recipients: sent.length, verify: b.verify, expiresAt: expires.toISOString() } });
    // A record in Sent, so the person finds it with the rest of their mail. The content itself stays on SampMail.
    let savedToSent = true;
    try {
      const rec = await this.build({
        from: { name: ctx.name, address: ctx.address }, to: b.to, cc: b.cc, subject: `[Confidential] ${b.subject || "(no subject)"}`, date: new Date(),
        headers: { "X-SampMail-Confidential": msg.id },
        text: `Sent as a confidential message. The content stays on SampMail, encrypted, until ${day(expires)}.\nOpen My Email → Confidential to see who opened it, or to revoke it.\n\n${b.text}`,
      });
      await this.wm.withImap(ctx, async (c) => c.append(await this.wm.special(c, "\\Sent", "Sent"), rec, ["\\Seen"]));
    } catch { savedToSent = false; }
    return { id: msg.id, sent, failed, expiresAt: expires.toISOString(), savedToSent };
  }

  private build(opts: ConstructorParameters<typeof MailComposer>[0]) {
    const compiled = new MailComposer(opts).compile();
    return new Promise<Buffer>((res, rej) => compiled.build((e: Error | null, m: Buffer) => (e ? rej(e) : res(m))));
  }

  private notice(ctx: Ctx, to: string, b: ConfidentialInput, expires: Date, token: string) {
    const who = ctx.name || ctx.address, url = this.link(token);
    const how = b.verify === "email_code" ? `You'll get a one-time code at ${to} to open it.` : b.verify === "passcode" ? `You'll need the passcode ${who} gives you.` : "";
    const text = `${who} <${ctx.address}> sent you a confidential message.\n\nRead it here: ${url}\n\n${how}\nIt can be opened until ${day(expires)}. The message isn't in this email: it stays protected on SampMail.\n`;
    const html = `<div style="font-family:system-ui,sans-serif;max-width:560px">
<p><b>${esc(who)}</b> &lt;${esc(ctx.address)}&gt; sent you a confidential message.</p>
<p><a href="${esc(url)}" style="display:inline-block;background:#3D5AFE;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none">Read the message</a></p>
<p style="color:#555">${esc(how)} It can be opened until ${esc(day(expires))}. The message isn't in this email: it stays protected on SampMail.</p></div>`;
    return this.build({
      from: { name: ctx.name, address: ctx.address }, to, subject: `${who} sent you a confidential message`, date: new Date(),
      messageId: `<${randomUUID()}@${ctx.address.split("@")[1]}>`, headers: { "X-SampMail-Confidential": "notice" }, text, html,
    });
  }

  private async mineMsg(address: string, id: string) {
    const m = await this.db.one<{ id: string; org_id: string; mailbox_id: string; content: Buffer | null; [k: string]: unknown }>(
      "SELECT c.* FROM confidential_messages c JOIN mailboxes mb ON mb.id = c.mailbox_id WHERE c.id = $1 AND mb.address = $2", [id, address]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "That confidential message doesn't exist." });
    return m;
  }
  private state(m: { revoked_at: Date | null; erased_at: Date | null; expires_at: Date }) {
    return m.erased_at ? "erased" : m.revoked_at ? "revoked" : new Date(m.expires_at) < new Date() ? "expired" : "active";
  }

  async list(address: string) {
    const rows = (await this.db.query(
      `SELECT c.id, c.subject, c.created_at, c.expires_at, c.revoked_at, c.erased_at, c.verify, c.files,
              (SELECT json_agg(json_build_object('address', r.address, 'opens', r.opens, 'firstOpenedAt', r.first_opened_at, 'revoked', r.revoked_at IS NOT NULL, 'locked', r.locked_at IS NOT NULL) ORDER BY r.address)
                 FROM confidential_recipients r WHERE r.message_id = c.id) AS recipients,
              (SELECT count(*)::int FROM confidential_replies x WHERE x.message_id = c.id) AS replies
         FROM confidential_messages c JOIN mailboxes mb ON mb.id = c.mailbox_id WHERE mb.address = $1 ORDER BY c.created_at DESC LIMIT 200`, [address])).rows;
    return rows.map((r) => ({ id: r.id, subject: r.subject, createdAt: r.created_at, expiresAt: r.expires_at, state: this.state(r), verify: r.verify, files: r.files, recipients: r.recipients ?? [], replies: r.replies }));
  }

  async detail(address: string, id: string) {
    const m = await this.mineMsg(address, id);
    const content = m.content ? await this.open<Content>(m.org_id, m.id, m.content) : null;
    const recipients = (await this.db.query("SELECT id, address, opens, first_opened_at, revoked_at, locked_at FROM confidential_recipients WHERE message_id = $1 ORDER BY address", [id])).rows
      .map((r) => ({ id: r.id, address: r.address, opens: r.opens, firstOpenedAt: r.first_opened_at, revoked: !!r.revoked_at, locked: !!r.locked_at }));
    const events = (await this.db.query(
      "SELECT e.action, e.ip, e.user_agent, e.at, r.address FROM confidential_events e LEFT JOIN confidential_recipients r ON r.id = e.recipient_id WHERE e.message_id = $1 ORDER BY e.at DESC LIMIT 200", [id])).rows
      .map((e) => ({ action: e.action, address: e.address, ip: e.ip, userAgent: e.user_agent, at: e.at }));
    const replies = [];
    for (const r of (await this.db.query("SELECT x.id, x.content, x.created_at, x.delivered_at, r.address FROM confidential_replies x JOIN confidential_recipients r ON r.id = x.recipient_id WHERE x.message_id = $1 ORDER BY x.created_at", [id])).rows) {
      replies.push({ id: r.id, from: r.address, at: r.created_at, delivered: !!r.delivered_at, text: r.content ? (await this.open<{ text: string }>(m.org_id, `${m.id}:reply`, r.content)).text : null });
    }
    return {
      id: m.id, subject: m.subject, createdAt: m.created_at, expiresAt: m.expires_at, state: this.state(m as never), verify: m.verify, allowReply: m.allow_reply, allowDownload: m.allow_download,
      text: content?.text ?? null, attachments: content?.attachments.map((a, i) => ({ index: i, filename: a.filename, size: Math.floor((a.content.length * 3) / 4) })) ?? [],
      recipients, events, replies,
    };
  }

  async revoke(address: string, id: string, recipientId?: string) {
    const m = await this.mineMsg(address, id);
    if (recipientId) {
      const r = await this.db.one("UPDATE confidential_recipients SET revoked_at = now(), session_hash = NULL WHERE id = $1 AND message_id = $2 AND revoked_at IS NULL RETURNING address", [recipientId, id]);
      if (!r) throw new NotFoundException({ error: "not_found", message: "That recipient doesn't exist or is already revoked." });
      await this.event(id, recipientId, "revoked", null, null);
    } else {
      await this.db.query("UPDATE confidential_messages SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1", [id]);
      await this.db.query("UPDATE confidential_recipients SET session_hash = NULL WHERE message_id = $1", [id]);
      await this.event(id, null, "revoked", null, null);
    }
    await this.audit.record({ orgId: m.org_id, action: "confidential.revoked", target: address, detail: { id, recipientId: recipientId ?? null } });
    return { ok: true };
  }

  async unlock(address: string, id: string, recipientId: string) {
    const m = await this.mineMsg(address, id);
    const r = await this.db.one("UPDATE confidential_recipients SET locked_at = NULL, failed_tries = 0 WHERE id = $1 AND message_id = $2 RETURNING id", [recipientId, id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That recipient doesn't exist." });
    await this.event(id, recipientId, "unlocked", null, null);
    await this.audit.record({ orgId: m.org_id, action: "confidential.unlocked", target: address, detail: { id, recipientId } });
    return { ok: true };
  }

  async setExpiry(address: string, id: string, days: number) {
    const m = await this.mineMsg(address, id);
    if (m.erased_at) throw new GoneException({ error: "erased", message: "This message has been erased; it can't be opened again." });
    const until = new Date(new Date(m.created_at as Date).getTime() + days * 86_400_000);
    await this.db.query("UPDATE confidential_messages SET expires_at = $2 WHERE id = $1", [id, until]);
    await this.audit.record({ orgId: m.org_id, action: "confidential.expiry_changed", target: address, detail: { id, expiresAt: until.toISOString() } });
    return { expiresAt: until.toISOString() };
  }

  // ---- Recipient (public portal) ----
  private async byToken(token: string) {
    const r = await this.db.one<Record<string, any>>(
      `SELECT r.*, c.org_id, c.sender, c.sender_name, c.subject, c.verify, c.passcode_hash, c.expires_at, c.revoked_at AS msg_revoked, c.erased_at, c.allow_reply, c.allow_download, c.content
         FROM confidential_recipients r JOIN confidential_messages c ON c.id = r.message_id WHERE r.token_hash = $1`, [hex(token)]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "This link isn't valid. Check you copied all of it." });
    return r;
  }
  private usable(r: Record<string, any>) {
    if (r.erased_at || new Date(r.expires_at) < new Date()) throw new GoneException({ error: "expired", message: `This message has expired. Ask ${r.sender_name || r.sender} to send it again.` });
    if (r.msg_revoked || r.revoked_at) throw new GoneException({ error: "revoked", message: `${r.sender_name || r.sender} has withdrawn this message.` });
    if (r.locked_at) throw new ForbiddenException({ error: "locked", message: `Too many wrong tries. Ask ${r.sender_name || r.sender} to unlock it for you.` });
  }

  async start(token: string, ip: string | null) {
    if (ip) await this.throttle.limit(`portal-ip:${ip}`, 60, 600_000);
    const r = await this.byToken(token);
    const base = { sender: r.sender, senderName: r.sender_name, to: mask(r.address), verify: r.verify as string, expiresAt: r.expires_at };
    try { this.usable(r); } catch (e) { return { ...base, state: (e as { response: { error: string; message: string } }).response.error, message: (e as { response: { message: string } }).response.message }; }
    return { ...base, state: "ready", codeSent: !!(r.code_sent_at && r.code_expires_at && new Date(r.code_expires_at) > new Date()) };
  }

  async sendCode(token: string, ip: string | null) {
    if (ip) await this.throttle.limit(`portal-ip:${ip}`, 60, 600_000);
    const r = await this.byToken(token);
    this.usable(r);
    if (r.verify !== "email_code") throw new BadRequestException({ error: "no_code", message: "This message is opened with a passcode from the sender." });
    if (r.code_sent_at && Date.now() - new Date(r.code_sent_at).getTime() < 60_000) throw new BadRequestException({ error: "too_soon", message: "A code was sent less than a minute ago. Check your inbox and spam folder." });
    await this.throttle.limit(`portal-code:${r.id}`, 5, 3_600_000, "Too many codes asked for. Wait an hour and try again.");
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await this.db.query("UPDATE confidential_recipients SET code_hash = $2, code_expires_at = now() + make_interval(mins => $3), code_sent_at = now() WHERE id = $1", [r.id, hex(`${r.id}:${code}`), CODE_MINUTES]);
    const who = r.sender_name || r.sender;
    const sent = await this.mail.send(r.address, `Your code to open ${who}'s message: ${code}`, {
      text: `Your code is ${code}. It works for ${CODE_MINUTES} minutes.\n\nYou asked to open a confidential message from ${who} <${r.sender}>. If that wasn't you, ignore this email.\n`,
      html: `<p>Your code is <b style="font-size:20px;letter-spacing:2px">${code}</b>. It works for ${CODE_MINUTES} minutes.</p><p style="color:#555">You asked to open a confidential message from ${esc(who)} &lt;${esc(r.sender)}&gt;. If that wasn't you, ignore this email.</p>`,
    }, `confidential-code:${r.id}:${Date.now()}`, CODE_MINUTES * 60);
    if (!sent.sent) throw new ServiceUnavailableException({ error: "code_not_sent", message: `The code couldn't be sent: ${sent.reason}` });
    await this.event(r.message_id, r.id, "code_sent", ip, null);
    return { sentTo: mask(r.address) };
  }

  async verify(token: string, code: string | undefined, ip: string | null, ua: string | null) {
    if (ip) await this.throttle.limit(`portal-ip:${ip}`, 60, 600_000);
    const r = await this.byToken(token);
    this.usable(r);
    let ok = false;
    if (r.verify === "link") ok = true;
    else if (r.verify === "passcode") ok = !!code && !!r.passcode_hash && (await verifyPassword(code, r.passcode_hash));
    else ok = !!code && !!r.code_hash && new Date(r.code_expires_at) > new Date() && same(hex(`${r.id}:${code.replace(/\s/g, "")}`), r.code_hash);
    if (!ok) {
      const u = (await this.db.one<{ failed_tries: number }>(
        `UPDATE confidential_recipients SET failed_tries = failed_tries + 1, locked_at = CASE WHEN failed_tries + 1 >= $2 THEN now() ELSE locked_at END WHERE id = $1 RETURNING failed_tries`, [r.id, MAX_TRIES]))!;
      await this.event(r.message_id, r.id, u.failed_tries >= MAX_TRIES ? "locked" : "wrong_code", ip, ua);
      const left = MAX_TRIES - u.failed_tries;
      throw new UnauthorizedException({ error: left > 0 ? "wrong_code" : "locked", message: left > 0 ? `That isn't right. ${left} ${left === 1 ? "try" : "tries"} left.` : `Too many wrong tries. Ask ${r.sender_name || r.sender} to unlock it for you.` });
    }
    const session = newToken("smp");
    await this.db.query(
      `UPDATE confidential_recipients SET session_hash = $2, session_until = now() + make_interval(mins => $3), failed_tries = 0, code_hash = NULL,
              opens = opens + 1, first_opened_at = COALESCE(first_opened_at, now()) WHERE id = $1`, [r.id, hex(session), SESSION_MINUTES]);
    await this.event(r.message_id, r.id, "opened", ip, ua);
    return { session };
  }

  private async bySession(header: string | undefined) {
    const m = /^(smp_[A-Za-z0-9_-]{20,80})$/.exec(header ?? "");
    if (!m) throw new UnauthorizedException({ error: "unauthenticated", message: "Open the link from your email again." });
    const r = await this.db.one<Record<string, any>>(
      `SELECT r.*, c.org_id, c.sender, c.sender_name, c.subject, c.verify, c.expires_at, c.revoked_at AS msg_revoked, c.erased_at, c.allow_reply, c.allow_download, c.content, c.mailbox_id
         FROM confidential_recipients r JOIN confidential_messages c ON c.id = r.message_id WHERE r.session_hash = $1 AND r.session_until > now()`, [hex(m[1])]);
    if (!r) throw new UnauthorizedException({ error: "session_expired", message: "Your reading time ran out. Open the link from your email again." });
    this.usable(r);
    return r;
  }

  async read(header: string | undefined) {
    const r = await this.bySession(header);
    const c = await this.open<Content>(r.org_id, r.message_id, r.content);
    const replies = [];
    for (const x of (await this.db.query("SELECT content, created_at FROM confidential_replies WHERE recipient_id = $1 ORDER BY created_at", [r.id])).rows) {
      if (x.content) replies.push({ at: x.created_at, text: (await this.open<{ text: string }>(r.org_id, `${r.message_id}:reply`, x.content)).text });
    }
    return {
      sender: r.sender, senderName: r.sender_name, to: r.address, subject: r.subject, text: c.text, expiresAt: r.expires_at, sessionUntil: r.session_until,
      allowReply: r.allow_reply, allowDownload: r.allow_download, replies,
      attachments: c.attachments.map((a, i) => ({ index: i, filename: a.filename, contentType: a.contentType, size: Math.floor((a.content.length * 3) / 4) })),
    };
  }

  async attachment(header: string | undefined, index: number, ip: string | null, res: Response) {
    const r = await this.bySession(header);
    if (!r.allow_download) throw new ForbiddenException({ error: "no_download", message: "The sender turned off downloads for this message." });
    const c = await this.open<Content>(r.org_id, r.message_id, r.content);
    const a = c.attachments[index];
    if (!a) throw new NotFoundException({ error: "not_found", message: "That file doesn't exist." });
    await this.event(r.message_id, r.id, `downloaded:${a.filename}`.slice(0, 250), ip, null);
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
    res.setHeader("cache-control", "no-store");
    res.end(Buffer.from(a.content, "base64"));
  }

  async reply(header: string | undefined, text: string, ip: string | null) {
    const r = await this.bySession(header);
    if (!r.allow_reply) throw new ForbiddenException({ error: "no_reply", message: "The sender turned off replies for this message." });
    await this.throttle.limit(`portal-reply:${r.id}`, 20, 3_600_000, "That's a lot of replies. Wait a while and try again.");
    const id = (await this.db.one<{ id: string }>("INSERT INTO confidential_replies (message_id, recipient_id, bytes) VALUES ($1,$2,$3) RETURNING id", [r.message_id, r.id, Buffer.byteLength(text)]))!.id;
    await this.db.query("UPDATE confidential_replies SET content = $2 WHERE id = $1", [id, await this.seal(r.org_id, `${r.message_id}:reply`, { text })]);
    await this.event(r.message_id, r.id, "replied", ip, null);
    // Straight into the sender's inbox, through the mail server's background access; the page still shows it if that isn't set up.
    let delivered = false;
    const m = this.config.webmail?.master;
    if (m) {
      const raw = await this.build({
        from: { name: r.address, address: r.address }, to: { name: r.sender_name, address: r.sender }, subject: `Re: ${r.subject || "(no subject)"} [Confidential reply]`, date: new Date(),
        headers: { "X-SampMail-Confidential-Reply": r.message_id }, text: `${r.address} replied to your confidential message on SampMail:\n\n${text}`,
      });
      const c = this.wm.imap(`${r.sender}${m.separator}${m.user}`, m.password);
      try { await c.connect(); await c.append("INBOX", raw, []); delivered = true; } catch (e) { this.log.warn(`reply to ${r.sender} not delivered: ${(e as Error).message}`); } finally { await c.logout().catch(() => null); }
      if (delivered) await this.db.query("UPDATE confidential_replies SET delivered_at = now() WHERE id = $1", [id]);
    }
    return { ok: true, delivered };
  }

  private async event(messageId: string, recipientId: string | null, action: string, ip: string | null, ua: string | null) {
    await this.db.query("INSERT INTO confidential_events (message_id, recipient_id, action, ip, user_agent) VALUES ($1,$2,$3,$4,$5)", [messageId, recipientId, action, ip, ua?.slice(0, 300) ?? null]);
  }

  /** Erases the content (and replies) of messages that expired. */
  async eraseExpired() {
    const rows = (await this.db.query("UPDATE confidential_messages SET content = NULL, erased_at = now() WHERE erased_at IS NULL AND expires_at < now() RETURNING id, org_id, sender")).rows;
    for (const r of rows) {
      await this.db.query("UPDATE confidential_replies SET content = NULL WHERE message_id = $1", [r.id]);
      await this.db.query("UPDATE confidential_recipients SET session_hash = NULL, code_hash = NULL WHERE message_id = $1", [r.id]);
      await this.event(r.id, null, "erased", null, null);
      await this.audit.record({ orgId: r.org_id, action: "confidential.erased", target: r.sender, detail: { id: r.id } });
    }
    return rows.length;
  }
}

@Injectable()
export class ConfidentialWorker implements OnModuleDestroy {
  private log = new Logger("ConfidentialWorker");
  private timer: NodeJS.Timeout | null = null;
  constructor(private c: ConfidentialService) {}
  start(intervalMs = 5 * 60_000) { this.timer = setInterval(() => void this.c.eraseExpired().catch((e) => this.log.error(e)), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
}

const uuid = new ParseUUIDPipe({ version: "4" });

@Controller("webmail/confidential")
export class WebmailConfidentialController {
  constructor(private c: ConfidentialService, private wm: WebmailService) {}
  @Public() @Post() async send(@Headers("x-webmail-session") h: string | undefined, @Body(new Zod(SendBody)) b: ConfidentialInput) { return this.c.send(await this.wm.session(h), b); }
  @Public() @Get() async list(@Headers("x-webmail-session") h: string | undefined) { return this.c.list((await this.wm.session(h)).address); }
  @Public() @Get(":id") async detail(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string) { return this.c.detail((await this.wm.session(h)).address, id); }
  @Public() @Post(":id/revoke") @HttpCode(200) async revoke(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string) { return this.c.revoke((await this.wm.session(h)).address, id); }
  @Public() @Post(":id/recipients/:rid/revoke") @HttpCode(200) async revokeOne(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string, @Param("rid", uuid) rid: string) { return this.c.revoke((await this.wm.session(h)).address, id, rid); }
  @Public() @Post(":id/recipients/:rid/unlock") @HttpCode(200) async unlock(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string, @Param("rid", uuid) rid: string) { return this.c.unlock((await this.wm.session(h)).address, id, rid); }
  @Public() @Post(":id/expiry") @HttpCode(200) async expiry(@Headers("x-webmail-session") h: string | undefined, @Param("id", uuid) id: string, @Body(new Zod(ExpiryBody)) b: z.infer<typeof ExpiryBody>) { return this.c.setExpiry((await this.wm.session(h)).address, id, b.days); }
}

@Controller("portal")
export class PortalController {
  constructor(private c: ConfidentialService) {}
  @Public() @Post("start") @HttpCode(200) start(@Body(new Zod(TokenBody)) b: z.infer<typeof TokenBody>, @Req() r: Request) { return this.c.start(b.token, clientIp(r)); }
  @Public() @Post("code") @HttpCode(200) code(@Body(new Zod(TokenBody)) b: z.infer<typeof TokenBody>, @Req() r: Request) { return this.c.sendCode(b.token, clientIp(r)); }
  @Public() @Post("verify") @HttpCode(200) verify(@Body(new Zod(VerifyBody)) b: z.infer<typeof VerifyBody>, @Req() r: Request) { return this.c.verify(b.token, b.code, clientIp(r), r.headers["user-agent"] ?? null); }
  @Public() @Get("message") read(@Headers("x-portal-session") h: string | undefined) { return this.c.read(h); }
  @Public() @Get("attachments/:index") async file(@Headers("x-portal-session") h: string | undefined, @Param("index") i: string, @Req() r: Request, @Res() res: Response) {
    const n = Number(i); if (!Number.isInteger(n) || n < 0 || n > 100) throw new NotFoundException({ error: "not_found", message: "That file doesn't exist." });
    return this.c.attachment(h, n, clientIp(r), res);
  }
  @Public() @Post("reply") @HttpCode(200) reply(@Headers("x-portal-session") h: string | undefined, @Body(new Zod(ReplyBody)) b: z.infer<typeof ReplyBody>, @Req() r: Request) { return this.c.reply(h, b.text, clientIp(r)); }
}
