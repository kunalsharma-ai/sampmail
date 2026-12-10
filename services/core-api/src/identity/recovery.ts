import { BadRequestException, Body, Controller, HttpCode, HttpException, HttpStatus, Injectable, Post, Req, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { Zod } from "../common/zod.js";
import { clientIp, Public } from "../common/auth.js";
import { hashPassword, passwordProblem } from "../crypto/password.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import { layout, SystemMail } from "../system/system-mail.js";
import { Throttle } from "../common/throttle.js";
import { IdentityService } from "./identity.service.js";

const RESET_MINUTES = 30;
const MAX_RESETS_PER_HOUR = 3;
const MAX_CODE_FAILURES = 5;
const SAME_ANSWER = { message: "If an account uses that email, we've sent it a link to reset the password. The link works for 30 minutes." };
const BAD_LINK = { error: "invalid_token", message: "This reset link has expired or was already used. Ask for a new one." };

@Injectable()
export class RecoveryService {
  constructor(private db: Db, private audit: AuditService, private mail: SystemMail, private ids: IdentityService, private throttle: Throttle) {}

  /** Always gives the same answer, so it can't be used to find out which emails have accounts. */
  async request(email: string, ip: string | null) {
    if (!this.mail.configured) {
      throw new HttpException({ error: "email_unavailable", message: "Password reset by email isn't set up on this server yet. Ask your SampMail administrator for help." }, HttpStatus.SERVICE_UNAVAILABLE);
    }
    if (ip) await this.throttle.limit(`reset-ip:${ip}`, 20, 60 * 60_000);
    const u = await this.db.one("SELECT id, email, name FROM users WHERE email = $1 AND disabled_at IS NULL", [email]);
    if (!u) return SAME_ANSWER;
    const recent = await this.db.one("SELECT count(*)::int AS n FROM password_resets WHERE user_id = $1 AND created_at > now() - interval '1 hour'", [u.id]);
    if (recent.n >= MAX_RESETS_PER_HOUR) return SAME_ANSWER;

    const token = newToken("smr");
    const r = await this.db.one(
      "INSERT INTO password_resets (user_id, token_hash, ip, expires_at) VALUES ($1,$2,$3, now() + make_interval(mins => $4)) RETURNING id",
      [u.id, sha256(token), ip, RESET_MINUTES]);
    const body = layout({
      heading: "Reset your SampMail password",
      paragraphs: [`Hello ${u.name},`, `Someone (hopefully you) asked to reset the password for ${u.email}. The link below works once, for ${RESET_MINUTES} minutes.`],
      button: { label: "Choose a new password", url: this.mail.link("reset", token) },
      footer: "If you didn't ask for this, ignore this email: your password stays the same.",
    });
    const sent = await this.mail.send(u.email, "Reset your SampMail password", body, `reset-${r.id}`, RESET_MINUTES * 60);
    await this.audit.record({ actorId: u.id, action: "auth.password_reset_requested", target: u.email, detail: { emailed: sent.sent }, ip });
    return SAME_ANSWER;
  }

  async confirm(token: string, password: string, code: string | undefined, ip: string | null) {
    const r = await this.db.one(
      `SELECT r.id, r.user_id, r.code_failures, u.email, u.name, u.totp_enabled FROM password_resets r JOIN users u ON u.id = r.user_id
        WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now() AND u.disabled_at IS NULL`, [sha256(token)]);
    if (!r || r.code_failures >= MAX_CODE_FAILURES) throw new BadRequestException(BAD_LINK);
    // An email link alone mustn't get past MFA.
    if (r.totp_enabled) {
      if (!code) throw new BadRequestException({ error: "mfa_required", message: "This account uses MFA. Enter the 6-digit code from your authenticator app too.", fields: [{ field: "code", problem: "Enter the 6-digit code." }] });
      if (!(await this.ids.checkCode(r.user_id, code))) {
        await this.db.query("UPDATE password_resets SET code_failures = code_failures + 1 WHERE id = $1", [r.id]);
        throw new UnauthorizedException({ error: "bad_code", message: "That code didn't work. Try the newest code from your authenticator app." });
      }
    }
    const hash = await hashPassword(password);
    await this.db.tx(async (c) => {
      const claimed = await c.query("UPDATE password_resets SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id", [r.id]);
      if (!claimed.rowCount) throw new BadRequestException(BAD_LINK);
      await c.query("UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [r.user_id]);
      await c.query("UPDATE users SET password_hash = $2 WHERE id = $1", [r.user_id, hash]);
      await c.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [r.user_id]);
      await this.audit.record({ actorId: r.user_id, action: "auth.password_reset", target: r.email, ip }, c);
    });
    const notice = layout({
      heading: "Your SampMail password was changed",
      paragraphs: [`Hello ${r.name},`, `The password for ${r.email} was just changed with a reset link, and every signed-in device was signed out.`],
      footer: "If this wasn't you, reset your password again straight away and tell your administrator.",
    });
    await this.mail.send(r.email, "Your SampMail password was changed", notice, `reset-done-${r.id}`);
    return { ok: true, message: "Password changed. Sign in with your new password." };
  }
}

const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const RequestBody = z.object({ email });
const ConfirmBody = z.object({
  token: z.string().min(10).max(200),
  password: z.string("Choose a password.").superRefine((pw, ctx) => { const p = passwordProblem(pw); if (p) ctx.addIssue({ code: "custom", message: p }); }),
  code: z.string().trim().regex(/^(\d{6}|[A-Za-z2-9]{5}-?[A-Za-z2-9]{5})$/, "Enter the 6-digit code, or a recovery code.").optional(),
});

@Controller("auth/password-reset")
export class RecoveryController {
  constructor(private rec: RecoveryService) {}

  @Public() @Post() @HttpCode(202)
  request(@Body(new Zod(RequestBody)) b: z.infer<typeof RequestBody>, @Req() req: Request) { return this.rec.request(b.email, clientIp(req)); }

  @Public() @Post("confirm") @HttpCode(200)
  confirm(@Body(new Zod(ConfirmBody)) b: z.infer<typeof ConfirmBody>, @Req() req: Request) { return this.rec.confirm(b.token, b.password, b.code, clientIp(req)); }
}
