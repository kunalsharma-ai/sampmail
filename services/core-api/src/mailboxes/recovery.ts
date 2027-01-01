import { BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpException, HttpStatus, Injectable, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { Throttle } from "../common/throttle.js";
import { Zod } from "../common/zod.js";
import { clientIp, Public } from "../common/auth.js";
import { passwordProblem } from "../crypto/password.js";
import { hashMailboxPassword, verifySha512Crypt } from "../crypto/sha512-crypt.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import { layout, SystemMail } from "../system/system-mail.js";
import { WebmailService } from "../webmail/webmail.js";

const RESET_MINUTES = 30;
const CONFIRM_HOURS = 48;
const MAX_RESETS_PER_HOUR = 3;
const MAX_CONFIRMS_PER_HOUR = 5;
const MAX_PASSWORD_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;
const SAME_ANSWER = { message: "If that mailbox has a recovery email, we've sent a link there to choose a new password. The link works for 30 minutes. If nothing arrives, ask your administrator for a new password." };
const BAD_RESET = { error: "invalid_token", message: "This reset link has expired or was already used. Ask for a new one." };
const BAD_CONFIRM = { error: "invalid_token", message: "This link has expired or was already used. Add the recovery email again to get a new one." };

/** r•••@gmail.com: enough for an administrator to recognise a personal address without reading it. */
export const maskEmail = (e: string | null) => (e ? `${e[0]}•••${e.slice(e.lastIndexOf("@"))}` : null);

/**
 * Resetting a mailbox password without an administrator. The link goes to a recovery email outside the mailbox, which
 * the person adds in My Email (typing their mailbox password) or an administrator adds in Email Accounts. Either way
 * it's used only after the link sent there has been opened, so a typing mistake can't hand the mailbox to a stranger.
 */
@Injectable()
export class MailboxRecoveryService {
  constructor(private db: Db, private audit: AuditService, private mail: SystemMail, private throttle: Throttle) {}

  get available() { return this.mail.configured; }

  requireAvailable() {
    if (!this.available) throw new HttpException({ error: "email_unavailable", message: "Password reset by email isn't set up on this server yet. Ask your administrator for a new mailbox password." }, HttpStatus.SERVICE_UNAVAILABLE);
  }

  /** Refuses addresses that lead straight back into the mailbox itself. */
  async check(address: string, email: string) {
    const loops = email === address.toLowerCase() || !!(await this.db.one("SELECT 1 FROM mail_aliases WHERE address = $1 AND $2::citext = ANY (destinations)", [email, address]));
    if (loops) throw new BadRequestException({ error: "invalid_request", message: "The recovery email must be a different mailbox.", fields: [{ field: "email", problem: "Use an address that doesn't deliver to this mailbox, like a personal one." }] });
  }

  async status(mailboxId: string) {
    const m = await this.db.one("SELECT recovery_email, recovery_pending FROM mailboxes WHERE id = $1", [mailboxId]);
    return { available: this.available, email: m?.recovery_email ?? null, pending: m?.recovery_pending ?? null };
  }

  /** Sends the confirmation link. A recovery email that already works stays in use until the new one is confirmed. */
  async start(mailboxId: string, email: string, actorId: string | null, ip: string | null) {
    this.requireAvailable();
    const m = (await this.db.one("SELECT id, org_id, address, recovery_email FROM mailboxes WHERE id = $1", [mailboxId]))!;
    await this.check(m.address, email);
    if (m.recovery_email?.toLowerCase() === email) {
      await this.db.query("UPDATE mailboxes SET recovery_pending = NULL WHERE id = $1", [m.id]);
      return this.status(m.id);
    }
    await this.throttle.limit(`mailbox-recovery:${m.id}`, MAX_CONFIRMS_PER_HOUR, 60 * 60_000, "Too many confirmation emails for this mailbox. Try again in an hour.");
    const token = newToken("smc");
    const link = await this.db.tx(async (c) => {
      await c.query("UPDATE mailboxes SET recovery_pending = $2 WHERE id = $1", [m.id, email]);
      await c.query("UPDATE mailbox_recovery_links SET used_at = now() WHERE mailbox_id = $1 AND kind = 'confirm' AND used_at IS NULL", [m.id]);
      const r = await c.query("INSERT INTO mailbox_recovery_links (mailbox_id, kind, email, token_hash, ip, expires_at) VALUES ($1,'confirm',$2,$3,$4, now() + make_interval(hours => $5)) RETURNING id", [m.id, email, sha256(token), ip, CONFIRM_HOURS]);
      await this.audit.record({ orgId: m.org_id, actorId, action: "mailbox.recovery_email_requested", target: m.address, detail: { email: maskEmail(email), by: actorId ? "administrator" : "mailbox user" }, ip }, c);
      return r.rows[0].id as string;
    });
    const sent = await this.mail.send(email, "Confirm your recovery email", layout({
      heading: "Confirm your recovery email",
      paragraphs: [`This address was added as the recovery email for the mailbox ${m.address}. If its password is ever forgotten, the link to choose a new one comes here.`, `Confirm within ${CONFIRM_HOURS} hours to start using it.`],
      button: { label: "Confirm this address", url: this.mail.link("mailbox-confirm", token) },
      footer: "If you don't know this mailbox, ignore this email: nothing will be set up.",
    }), `mailbox-confirm-${link}`, CONFIRM_HOURS * 3600);
    if (!sent.sent) {
      await this.db.query("UPDATE mailboxes SET recovery_pending = NULL WHERE id = $1 AND recovery_pending = $2", [m.id, email]);
      throw new BadRequestException({ error: "email_not_sent", message: `The confirmation email couldn't be sent. ${sent.reason}` });
    }
    return this.status(m.id);
  }

  async confirm(token: string, ip: string | null) {
    const done = await this.db.tx(async (c) => {
      const l = (await c.query(
        `UPDATE mailbox_recovery_links l SET used_at = now() FROM mailboxes m
          WHERE l.token_hash = $1 AND l.kind = 'confirm' AND l.used_at IS NULL AND l.expires_at > now() AND m.id = l.mailbox_id AND m.recovery_pending = l.email
          RETURNING l.email, m.id, m.org_id, m.address, m.recovery_email AS previous`, [sha256(token)])).rows[0];
      if (!l) throw new BadRequestException(BAD_CONFIRM);
      await c.query("UPDATE mailboxes SET recovery_email = $2, recovery_pending = NULL WHERE id = $1", [l.id, l.email]);
      await this.audit.record({ orgId: l.org_id, action: "mailbox.recovery_email_confirmed", target: l.address, detail: { email: maskEmail(l.email) }, ip }, c);
      return l;
    });
    if (done.previous) await this.tellPrevious(done.previous, done.address, sha256(token).toString("hex").slice(0, 32));
    return { ok: true, address: done.address, message: `Done. If the password for ${done.address} is ever forgotten, the link to choose a new one comes to this address.` };
  }

  async remove(mailboxId: string, actorId: string | null, ip: string | null) {
    const m = (await this.db.one("SELECT id, org_id, address, recovery_email, recovery_pending FROM mailboxes WHERE id = $1", [mailboxId]))!;
    if (m.recovery_email || m.recovery_pending) {
      await this.db.query("UPDATE mailboxes SET recovery_email = NULL, recovery_pending = NULL WHERE id = $1", [m.id]);
      await this.audit.record({ orgId: m.org_id, actorId, action: "mailbox.recovery_email_removed", target: m.address, detail: { by: actorId ? "administrator" : "mailbox user" }, ip });
      if (m.recovery_email && this.available) await this.tellPrevious(m.recovery_email, m.address, newToken("n").slice(-32));
    }
    return this.status(m.id);
  }

  /** Someone taking over a mailbox would change this first, so the old address always hears about it. */
  private async tellPrevious(to: string, address: string, key: string) {
    await this.mail.send(to, "Recovery email changed", layout({
      heading: "This is no longer a recovery email",
      paragraphs: [`The recovery email for the mailbox ${address} was changed or removed, so links to reset its password won't come here any more.`],
      footer: "If you didn't expect this, tell your administrator straight away.",
    }), `mailbox-recovery-gone-${key}`);
  }

  /** The person in My Email proves it's them, not just someone at their open screen. */
  async requirePassword(ctx: { mailboxId: string; address: string }, password: string) {
    const key = `webmail-reauth:${ctx.mailboxId}`;
    await this.throttle.check(key, MAX_PASSWORD_FAILURES, "Too many wrong attempts. Wait 15 minutes and try again.");
    const m = await this.db.one("SELECT password_hash FROM mailboxes WHERE id = $1", [ctx.mailboxId]);
    if (!m || !verifySha512Crypt(password, m.password_hash)) {
      await this.throttle.hit(key, FAILURE_WINDOW_MS);
      throw new BadRequestException({ error: "bad_password", message: "The mailbox password is wrong.", fields: [{ field: "password", problem: "That isn't this mailbox's password." }] });
    }
    await this.throttle.clear(key);
  }

  /** Always gives the same answer, so it can't be used to find out which mailboxes exist or have a recovery email. */
  async requestReset(address: string, ip: string | null) {
    this.requireAvailable();
    if (ip) await this.throttle.limit(`mailbox-reset-ip:${ip}`, 20, 60 * 60_000);
    const m = await this.db.one("SELECT id, org_id, address, recovery_email FROM mailboxes WHERE address = $1 AND status = 'active' AND recovery_email IS NOT NULL", [address]);
    if (!m) return SAME_ANSWER;
    const recent = await this.db.one("SELECT count(*)::int AS n FROM mailbox_recovery_links WHERE mailbox_id = $1 AND kind = 'reset' AND created_at > now() - interval '1 hour'", [m.id]);
    if (recent.n >= MAX_RESETS_PER_HOUR) return SAME_ANSWER;
    const token = newToken("smp");
    const l = await this.db.one("INSERT INTO mailbox_recovery_links (mailbox_id, kind, email, token_hash, ip, expires_at) VALUES ($1,'reset',$2,$3,$4, now() + make_interval(mins => $5)) RETURNING id", [m.id, m.recovery_email, sha256(token), ip, RESET_MINUTES]);
    const sent = await this.mail.send(m.recovery_email, "Choose a new mailbox password", layout({
      heading: "Choose a new mailbox password",
      paragraphs: [`Someone (hopefully you) asked to reset the password for the mailbox ${m.address}. The link below works once, for ${RESET_MINUTES} minutes.`],
      button: { label: "Choose a new password", url: this.mail.link("mailbox-reset", token) },
      footer: "If you didn't ask for this, ignore this email: the password stays the same.",
    }), `mailbox-reset-${l.id}`, RESET_MINUTES * 60);
    await this.audit.record({ orgId: m.org_id, action: "mailbox.password_reset_requested", target: m.address, detail: { emailed: sent.sent }, ip });
    return SAME_ANSWER;
  }

  async confirmReset(token: string, password: string, ip: string | null) {
    // Checked before the slow password hash, so made-up links can't keep the server busy.
    if (!(await this.db.one("SELECT 1 FROM mailbox_recovery_links WHERE token_hash = $1 AND kind = 'reset' AND used_at IS NULL AND expires_at > now()", [sha256(token)]))) throw new BadRequestException(BAD_RESET);
    const hash = hashMailboxPassword(password);
    const m = await this.db.tx(async (c) => {
      // The link dies when the recovery email changes, the mailbox is suspended, or the password was changed since.
      const l = (await c.query(
        `UPDATE mailbox_recovery_links l SET used_at = now() FROM mailboxes m
          WHERE l.token_hash = $1 AND l.kind = 'reset' AND l.used_at IS NULL AND l.expires_at > now()
            AND m.id = l.mailbox_id AND m.status = 'active' AND m.recovery_email = l.email AND m.password_changed_at <= l.created_at
          RETURNING l.id AS link, l.email, m.id, m.org_id, m.address`, [sha256(token)])).rows[0];
      if (!l) throw new BadRequestException(BAD_RESET);
      await c.query("UPDATE mailboxes SET password_hash = $2, password_changed_at = now() WHERE id = $1", [l.id, hash]);
      await c.query("UPDATE mailbox_recovery_links SET used_at = now() WHERE mailbox_id = $1 AND kind = 'reset' AND used_at IS NULL", [l.id]);
      await c.query("UPDATE webmail_sessions SET revoked_at = now() WHERE mailbox_id = $1 AND revoked_at IS NULL", [l.id]);
      await this.audit.record({ orgId: l.org_id, action: "mailbox.password_reset", target: l.address, detail: { by: "recovery email" }, ip }, c);
      return l;
    });
    await this.throttle.clear(`webmail:${m.address.toLowerCase()}`);
    const notice = layout({
      heading: "Your mailbox password was changed",
      paragraphs: [`The password for ${m.address} was just changed with a link sent to its recovery email. Mail apps need the new password too.`],
      footer: "If this wasn't you, tell your administrator straight away.",
    });
    // To both: whoever holds the mailbox should hear of it as well as whoever holds the recovery email.
    await this.mail.send(m.email, "Your mailbox password was changed", notice, `mailbox-reset-done-${m.link}`);
    await this.mail.send(m.address, "Your mailbox password was changed", notice, `mailbox-reset-done-own-${m.link}`);
    return { ok: true, address: m.address, message: "Password changed. Open your mailbox with the new one, and type it in your mail apps too." };
  }
}

export const recoveryEmail = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const token = z.string().min(10).max(200);
const newPassword = z.string("Choose a password.").superRefine((pw, ctx) => { const p = passwordProblem(pw); if (p) ctx.addIssue({ code: "custom", message: p }); });
const current = z.string().min(1, "Enter the mailbox password.").max(200);
const SetBody = z.object({ email: recoveryEmail, password: current });
const RemoveBody = z.object({ password: current });
const TokenBody = z.object({ token });
const ResetBody = z.object({ address: recoveryEmail });
const ResetConfirmBody = z.object({ token, password: newPassword });

@Controller("webmail")
export class MailboxRecoveryController {
  constructor(private rec: MailboxRecoveryService, private wm: WebmailService) {}

  @Public() @Get("recovery-email")
  async status(@Headers("x-webmail-session") h: string | undefined) { return this.rec.status((await this.wm.session(h)).mailboxId); }

  @Public() @Put("recovery-email")
  async set(@Headers("x-webmail-session") h: string | undefined, @Body(new Zod(SetBody)) b: z.infer<typeof SetBody>, @Req() r: Request) {
    const ctx = await this.wm.session(h);
    await this.rec.requirePassword(ctx, b.password);
    return this.rec.start(ctx.mailboxId, b.email, null, clientIp(r));
  }

  @Public() @Post("recovery-email/remove") @HttpCode(200)
  async remove(@Headers("x-webmail-session") h: string | undefined, @Body(new Zod(RemoveBody)) b: z.infer<typeof RemoveBody>, @Req() r: Request) {
    const ctx = await this.wm.session(h);
    await this.rec.requirePassword(ctx, b.password);
    return this.rec.remove(ctx.mailboxId, null, clientIp(r));
  }

  @Public() @Post("recovery-email/confirm") @HttpCode(200)
  confirm(@Body(new Zod(TokenBody)) b: z.infer<typeof TokenBody>, @Req() r: Request) { return this.rec.confirm(b.token, clientIp(r)); }

  @Public() @Post("password-reset") @HttpCode(202)
  request(@Body(new Zod(ResetBody)) b: z.infer<typeof ResetBody>, @Req() r: Request) { return this.rec.requestReset(b.address, clientIp(r)); }

  @Public() @Post("password-reset/confirm") @HttpCode(200)
  reset(@Body(new Zod(ResetConfirmBody)) b: z.infer<typeof ResetConfirmBody>, @Req() r: Request) { return this.rec.confirmReset(b.token, b.password, clientIp(r)); }
}
