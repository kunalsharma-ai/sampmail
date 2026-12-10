import {
  BadRequestException, Body, Controller, Get, Headers, HttpCode, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, Param, ParseIntPipe, ParseUUIDPipe, Post,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ImapFlow } from "imapflow";
import nodemailer, { type Transporter } from "nodemailer";
import { simpleParser } from "mailparser";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { Public } from "../common/auth.js";
import { open, seal } from "../crypto/secretbox.js";
import { ComposeBody, WebmailService, type ComposeInput, type Ctx } from "./webmail.js";

/** Minutes to wait after a temporary failure, then give up. */
const RETRY = [1, 5, 15, 60];
const MAX_AHEAD_DAYS = 366;
export const SNOOZE_FOLDER = "Snoozed";

/** Removes header fields (with their folded lines) from a raw message's header block and adds new ones at the top. */
export function rewriteHeaders(raw: Buffer, remove: string[], add: Record<string, string>): Buffer {
  const s = raw.toString("binary");
  const end = s.search(/\r?\n\r?\n/);
  const head = end < 0 ? s : s.slice(0, end), rest = end < 0 ? "" : s.slice(end);
  const drop = new Set(remove.map((h) => h.toLowerCase()));
  const lines = head.split(/\r?\n/); const kept: string[] = [];
  let skipping = false;
  for (const l of lines) {
    if (/^[ \t]/.test(l)) { if (!skipping) kept.push(l); continue; }
    const name = l.slice(0, l.indexOf(":")).trim().toLowerCase();
    skipping = drop.has(name);
    if (!skipping) kept.push(l);
  }
  return Buffer.from([...Object.entries(add).map(([k, v]) => `${k}: ${v}`), ...kept].join("\r\n") + rest, "binary");
}

const who = (a: { name: string; address: string }[]) => a.map((x) => x.name || x.address).join(", ");

/** Scheduled sending and snoozing for webmail. Both finish in the background, after the person has signed out. */
@Injectable()
export class LaterService {
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private wm: WebmailService) {}

  get canSchedule() { return !!this.config.webmail && !!this.config.relay; }
  get canSnooze() { return !!this.config.webmail?.master; }

  /** IMAP as the mailbox, through the master user. */
  masterImap(address: string) {
    const m = this.config.webmail?.master;
    if (!m) throw new ServiceUnavailableException({ error: "master_unavailable", message: "Background mailbox access isn't set up on this server." });
    return this.wm.imap(`${address}${m.separator}${m.user}`, m.password);
  }

  async schedule(ctx: Ctx, b: ComposeInput & { sendAt: string }) {
    if (!this.canSchedule) throw new ServiceUnavailableException({ error: "schedule_unavailable", message: "Scheduled sending isn't switched on for this server yet (it needs the outgoing relay)." });
    const at = new Date(b.sendAt);
    if (at.getTime() < Date.now() + 60_000) throw new BadRequestException({ error: "invalid_request", message: "Some fields need fixing.", fields: [{ field: "sendAt", problem: "Choose a time at least a minute from now." }] });
    if (at.getTime() > Date.now() + MAX_AHEAD_DAYS * 864e5) throw new BadRequestException({ error: "invalid_request", message: "Some fields need fixing.", fields: [{ field: "sendAt", problem: "Choose a time within a year." }] });
    if (b.smime?.sign || b.smime?.encrypt || b.pgp?.sign || b.pgp?.encrypt) throw new BadRequestException({ error: "smime_not_scheduled", message: "Signed or encrypted messages can't be scheduled yet. Send it now, or schedule it without signing." });
    // Built now (attachments from stored messages are read now), with Bcc kept so it can be turned back into a draft.
    const needsImap = !!b.include?.indexes.length;
    const raw = needsImap ? await this.wm.withImap(ctx, (c) => this.wm.compose(ctx, c, b, true)) : await this.wm.compose(ctx, null, b, true);
    const rcpt = [...b.to, ...b.cc, ...b.bcc];
    const row = await this.db.tx(async (q) => {
      const r = (await q.query(
        `INSERT INTO webmail_scheduled (mailbox_id, send_at, recipients, subject, to_summary, raw_enc) VALUES ($1,$2,$3,$4,$5,'') RETURNING id, send_at, subject, to_summary, status`,
        [ctx.mailboxId, at, rcpt, b.subject, [...b.to, ...b.cc].join(", ") || "(Bcc only)"])).rows[0];
      await q.query("UPDATE webmail_scheduled SET raw_enc = $2 WHERE id = $1", [r.id, seal(this.config.secretKey, raw.toString("base64"), `scheduled:${r.id}`)]);
      return r;
    });
    if (b.draftUid) await this.wm.withImap(ctx, async (c) => this.wm.deleteFrom(c, await this.wm.special(c, "\\Drafts", "Drafts"), b.draftUid!)).catch(() => null);
    return { ok: true, scheduled: this.view(row) };
  }

  private view(r: any) {
    return { id: r.id, sendAt: r.send_at, subject: r.subject, to: r.to_summary, status: r.status, error: r.last_error ?? null, sentAt: r.sent_at ?? null, savedToSent: r.saved_to_sent ?? null };
  }

  async listScheduled(ctx: Ctx) {
    const r = await this.db.query(
      `SELECT * FROM webmail_scheduled WHERE mailbox_id = $1 AND (status IN ('scheduled', 'sending', 'failed') OR sent_at > now() - interval '7 days') ORDER BY send_at`, [ctx.mailboxId]);
    return { available: this.canSchedule, items: r.rows.map((x) => this.view(x)) };
  }

  /** Stops a scheduled message and puts it back in Drafts to edit. */
  async cancelToDraft(ctx: Ctx, id: string) {
    // Read and cancel in one step, so the worker can't send it while it becomes a draft.
    const r = await this.db.one(
      `UPDATE webmail_scheduled s SET status = 'cancelled', raw_enc = '' FROM (SELECT id, raw_enc FROM webmail_scheduled WHERE id = $1 AND mailbox_id = $2 AND status IN ('scheduled', 'failed') FOR UPDATE) prev
        WHERE s.id = prev.id RETURNING prev.raw_enc`, [id, ctx.mailboxId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That message has already been sent, or isn't scheduled any more." });
    const raw = Buffer.from(open(this.config.secretKey, r.raw_enc, `scheduled:${id}`), "base64");
    try {
      const uid = await this.wm.withImap(ctx, async (c) => {
        const drafts = await this.wm.special(c, "\\Drafts", "Drafts");
        const a = await c.append(drafts, raw, ["\\Draft", "\\Seen"]);
        return a && typeof a === "object" && "uid" in a ? a.uid ?? null : null;
      });
      return { ok: true, draftUid: uid };
    } catch (e) {
      // Couldn't make the draft: keep it scheduled rather than lose it.
      await this.db.query("UPDATE webmail_scheduled SET status = 'scheduled', raw_enc = $2 WHERE id = $1", [id, r.raw_enc]);
      throw e;
    }
  }

  // ---- Snooze ----

  async snooze(ctx: Ctx, folder: string, uid: number, until: string) {
    if (!this.canSnooze) throw new ServiceUnavailableException({ error: "snooze_unavailable", message: "Snoozing isn't switched on for this server yet (it needs background mailbox access)." });
    const at = new Date(until);
    if (at.getTime() < Date.now() + 60_000 || at.getTime() > Date.now() + MAX_AHEAD_DAYS * 864e5) throw new BadRequestException({ error: "invalid_request", message: "Some fields need fixing.", fields: [{ field: "until", problem: "Choose a time between a minute and a year from now." }] });
    if (folder === SNOOZE_FOLDER) throw new BadRequestException({ error: "already_snoozed", message: "That message is already snoozed." });
    return this.wm.withImap(ctx, async (c) => {
      if (!(await c.list()).some((f) => f.path === SNOOZE_FOLDER)) await c.mailboxCreate(SNOOZE_FOLDER);
      const lock = await c.getMailboxLock(folder).catch(() => { throw new NotFoundException({ error: "no_folder", message: `There's no folder called “${folder}”.` }); });
      try {
        const m = await c.fetchOne(String(uid), { envelope: true, headers: ["message-id"] }, { uid: true });
        if (!m || !m.envelope) throw new NotFoundException({ error: "not_found", message: "That message isn't in this folder any more." });
        const p = await simpleParser(m.headers ?? Buffer.alloc(0));
        const messageId = p.messageId ?? m.envelope.messageId ?? null;
        if (!messageId) throw new BadRequestException({ error: "no_message_id", message: "This message has no Message-ID, so it can't be found again later. Flag it instead." });
        const moved = await c.messageMove(String(uid), SNOOZE_FOLDER, { uid: true });
        if (!moved) throw new BadRequestException({ error: "move_failed", message: "Couldn't move the message to Snoozed." });
        const r = await this.db.one(
          `INSERT INTO webmail_snoozed (mailbox_id, message_id, subject, from_summary, folder, until) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
          [ctx.mailboxId, messageId, m.envelope.subject ?? "", who((m.envelope.from ?? []).map((a) => ({ name: a.name ?? "", address: a.address ?? "" }))), folder, at]);
        return { ok: true, snoozed: this.snoozeView(r) };
      } finally { lock.release(); }
    });
  }

  private snoozeView(r: any) { return { id: r.id, subject: r.subject, from: r.from_summary, folder: r.folder, until: r.until, status: r.status }; }

  async listSnoozed(ctx: Ctx) {
    const r = await this.db.query("SELECT * FROM webmail_snoozed WHERE mailbox_id = $1 AND status = 'snoozed' ORDER BY until", [ctx.mailboxId]);
    return { available: this.canSnooze, items: r.rows.map((x) => this.snoozeView(x)) };
  }

  /** Brings a snoozed message back now, with the person's own session. */
  async unsnooze(ctx: Ctx, id: string) {
    const r = await this.db.one("SELECT * FROM webmail_snoozed WHERE id = $1 AND mailbox_id = $2 AND status = 'snoozed'", [id, ctx.mailboxId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That message isn't snoozed any more." });
    const found = await this.wm.withImap(ctx, (c) => returnMessage(c, r.message_id, r.folder));
    await this.db.query("UPDATE webmail_snoozed SET status = 'returned', returned_at = now(), last_error = $2 WHERE id = $1", [id, found ? null : "It had already been moved out of Snoozed."]);
    return { ok: true, found };
  }
}

/** Moves the message with this Message-ID from Snoozed back to its folder, unread. False when it isn't in Snoozed. */
export async function returnMessage(c: ImapFlow, messageId: string, folder: string) {
  if (!(await c.list()).some((f) => f.path === SNOOZE_FOLDER)) return false;
  const lock = await c.getMailboxLock(SNOOZE_FOLDER);
  try {
    const uids = (await c.search({ header: { "message-id": messageId } }, { uid: true })) || [];
    if (!uids.length) return false;
    await c.messageFlagsRemove(uids, ["\\Seen"], { uid: true });
    const exists = (await c.list()).some((f) => f.path === folder);
    await c.messageMove(uids, exists ? folder : "INBOX", { uid: true });
    return true;
  } finally { lock.release(); }
}

/** Sends scheduled messages when they're due, and brings snoozed messages back. Safe to run on several servers. */
@Injectable()
export class LaterWorker implements OnModuleDestroy {
  private log = new Logger("LaterWorker");
  private transport: Transporter | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private db: Db, @Inject(CONFIG) private config: Config, private later: LaterService) {
    const r = config.relay;
    if (r && config.webmail) this.transport = nodemailer.createTransport({
      host: r.host, port: r.port, secure: r.port === 465, requireTLS: r.tls === "require", ignoreTLS: r.tls === "none",
      auth: r.user ? { user: r.user, pass: r.pass } : undefined, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 60_000,
    });
  }

  start(intervalMs = 15_000) {
    if (!this.config.webmail) return;
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); this.transport?.close(); }

  async tick() {
    if (this.running) return { sent: 0, returned: 0 };
    this.running = true;
    try { return { sent: await this.sendDue(), returned: await this.returnDue() }; } finally { this.running = false; }
  }

  private async sendDue() {
    if (!this.transport) return 0;
    const rows = (await this.db.query(
      `UPDATE webmail_scheduled SET status = 'sending', attempts = attempts + 1, claimed_until = now() + interval '5 minutes'
        WHERE id IN (SELECT id FROM webmail_scheduled WHERE (status = 'scheduled' AND send_at <= now() AND next_attempt_at <= now()) OR (status = 'sending' AND claimed_until < now())
                     ORDER BY send_at LIMIT 20 FOR UPDATE SKIP LOCKED)
        RETURNING id, mailbox_id, recipients::text[] AS recipients, raw_enc, attempts`)).rows;
    let n = 0;
    for (const r of rows) { await this.sendOne(r); n++; }
    return n;
  }

  private async sendOne(r: { id: string; mailbox_id: string; recipients: string[]; raw_enc: string; attempts: number }) {
    const mb = await this.db.one(
      `SELECT m.address::text, m.status, d.name AS domain, d.verified_at, d.dkim_selector, d.dkim_private_enc FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.id = $1`, [r.mailbox_id]);
    const fail = (msg: string) => this.db.query("UPDATE webmail_scheduled SET status = 'failed', last_error = $2, claimed_until = NULL WHERE id = $1", [r.id, msg]);
    if (!mb || mb.status !== "active" || !mb.verified_at) { await fail("The mailbox is suspended or its domain isn't verified, so it wasn't sent."); return; }
    const raw = rewriteHeaders(Buffer.from(open(this.config.secretKey, r.raw_enc, `scheduled:${r.id}`), "base64"), ["bcc", "date"], { Date: new Date().toUTCString().replace("GMT", "+0000") });
    try {
      await this.transport!.sendMail({
        envelope: { from: mb.address, to: r.recipients }, raw,
        dkim: { domainName: mb.domain, keySelector: mb.dkim_selector, privateKey: open(this.config.secretKey, mb.dkim_private_enc, `dkim:${mb.domain}`) },
      });
    } catch (e) {
      const err = e as { responseCode?: number; response?: string; message: string };
      const detail = err.response ?? err.message;
      const wait = RETRY[r.attempts - 1];
      if ((err.responseCode ?? 0) >= 500 || wait === undefined) { await fail(`The mail server didn't accept it: ${detail}`); return; }
      await this.db.query("UPDATE webmail_scheduled SET status = 'scheduled', last_error = $2, claimed_until = NULL, next_attempt_at = now() + make_interval(mins => $3) WHERE id = $1", [r.id, detail, wait]);
      return;
    }
    // Sent. A copy goes in Sent (with Bcc, as mail apps keep it) when SampMail can reach the mailbox in the background.
    let saved = false;
    if (this.config.webmail?.master) {
      const c = this.later.masterImap(mb.address);
      try {
        await c.connect();
        const list = await c.list();
        const sent = list.find((f) => f.specialUse === "\\Sent")?.path ?? list.find((f) => f.path.toLowerCase() === "sent")?.path ?? "Sent";
        if (!list.some((f) => f.path === sent)) await c.mailboxCreate(sent);
        await c.append(sent, rewriteHeaders(Buffer.from(open(this.config.secretKey, r.raw_enc, `scheduled:${r.id}`), "base64"), ["date"], { Date: new Date().toUTCString().replace("GMT", "+0000") }), ["\\Seen"]);
        saved = true;
      } catch (e) { this.log.warn(`Sent ${r.id} but couldn't save a copy in Sent: ${(e as Error).message}`); }
      finally { await c.logout().catch(() => c.close()); }
    }
    await this.db.query("UPDATE webmail_scheduled SET status = 'sent', sent_at = now(), raw_enc = '', last_error = NULL, claimed_until = NULL, saved_to_sent = $2 WHERE id = $1", [r.id, saved]);
  }

  private async returnDue() {
    if (!this.config.webmail?.master) return 0;
    const rows = (await this.db.query(
      `UPDATE webmail_snoozed SET claimed_until = now() + interval '5 minutes'
        WHERE id IN (SELECT id FROM webmail_snoozed WHERE status = 'snoozed' AND until <= now() AND (claimed_until IS NULL OR claimed_until < now()) ORDER BY until LIMIT 50 FOR UPDATE SKIP LOCKED)
        RETURNING id, mailbox_id, message_id, folder`)).rows;
    let n = 0;
    for (const r of rows) {
      const mb = await this.db.one("SELECT address::text, status FROM mailboxes WHERE id = $1", [r.mailbox_id]);
      if (!mb || mb.status !== "active") { await this.db.query("UPDATE webmail_snoozed SET claimed_until = NULL, until = now() + interval '1 hour' WHERE id = $1", [r.id]); continue; }
      const c = this.later.masterImap(mb.address);
      try {
        await c.connect();
        const found = await returnMessage(c, r.message_id, r.folder);
        await this.db.query("UPDATE webmail_snoozed SET status = 'returned', returned_at = now(), claimed_until = NULL, last_error = $2 WHERE id = $1", [r.id, found ? null : "It had already been moved out of Snoozed."]);
        n++;
      } catch (e) {
        this.log.warn(`Couldn't return snoozed ${r.id}: ${(e as Error).message}`);
        await this.db.query("UPDATE webmail_snoozed SET claimed_until = now() + interval '5 minutes', last_error = $2 WHERE id = $1", [r.id, (e as Error).message]);
      } finally { await c.logout().catch(() => c.close()); }
    }
    return n;
  }
}

const when = z.iso.datetime({ offset: true, message: "Use a date and time." });
const ScheduleBody = ComposeBody.extend({ sendAt: when }).refine((b) => b.to.length + b.cc.length + b.bcc.length > 0, { message: "Add at least one recipient.", path: ["to"] });
const SnoozeBody = z.object({ folder: z.string().min(1).max(200).default("INBOX"), until: when });

@Controller("webmail")
export class LaterController {
  constructor(private wm: WebmailService, private later: LaterService) {}

  @Public() @Post("schedule") @HttpCode(200)
  async schedule(@Headers("x-webmail-session") h: string | undefined, @Body(new Zod(ScheduleBody)) b: z.infer<typeof ScheduleBody>) { return this.later.schedule(await this.wm.session(h), b); }

  @Public() @Get("scheduled")
  async scheduled(@Headers("x-webmail-session") h: string | undefined) { return this.later.listScheduled(await this.wm.session(h)); }

  @Public() @Post("scheduled/:id/cancel") @HttpCode(200)
  async cancel(@Headers("x-webmail-session") h: string | undefined, @Param("id", ParseUUIDPipe) id: string) { return this.later.cancelToDraft(await this.wm.session(h), id); }

  @Public() @Post("messages/:uid/snooze") @HttpCode(200)
  async snooze(@Headers("x-webmail-session") h: string | undefined, @Param("uid", ParseIntPipe) uid: number, @Body(new Zod(SnoozeBody)) b: z.infer<typeof SnoozeBody>) { return this.later.snooze(await this.wm.session(h), b.folder, uid, b.until); }

  @Public() @Get("snoozed")
  async snoozed(@Headers("x-webmail-session") h: string | undefined) { return this.later.listSnoozed(await this.wm.session(h)); }

  @Public() @Post("snoozed/:id/return") @HttpCode(200)
  async unsnooze(@Headers("x-webmail-session") h: string | undefined, @Param("id", ParseUUIDPipe) id: string) { return this.later.unsnooze(await this.wm.session(h), id); }
}
