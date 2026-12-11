import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { randomInt } from "node:crypto";
import { Db, type Queryable } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { AuditService } from "../audit/audit.service.js";
import { hashPassword, verifyPassword } from "../crypto/password.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import { newTotpSecret, otpauthUri, verifyTotp } from "../crypto/totp.js";
import { open, seal } from "../crypto/secretbox.js";
import type { AuthUser } from "../common/auth.js";
import { ssoBlocks } from "./sso-policy.js";
import { Throttle } from "../common/throttle.js";
import { PlatformAccess, PLATFORM_ROLES } from "../platform/staff.js";
import { permissionsOf, roleLabel } from "../orgs/access.service.js";

export interface Ctx { ip: string | null; userAgent: string | null }

const MFA_PENDING_MINUTES = 5;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_FAILURES_PER_IP = 100;

/** Recovery codes: 10 characters from an alphabet without look-alikes, shown as XXXXX-XXXXX. */
const RC_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const RECOVERY_CODE_COUNT = 10;
export const normaliseRecoveryCode = (code: string) => code.toUpperCase().replace(/[\s-]/g, "");
export const isRecoveryCodeShape = (code: string) => /^[A-Z2-9]{10}$/.test(normaliseRecoveryCode(code));
export function newRecoveryCode() {
  let s = ""; for (let i = 0; i < 10; i++) s += RC_ALPHABET[randomInt(RC_ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** Replaces a person's recovery codes with a new set and returns them (the only time they are readable). */
export async function issueRecoveryCodes(q: Queryable, userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  await q.query("DELETE FROM mfa_recovery_codes WHERE user_id = $1", [userId]);
  await q.query("INSERT INTO mfa_recovery_codes (user_id, code_hash) SELECT $1, unnest($2::bytea[])", [userId, codes.map((c) => sha256(normaliseRecoveryCode(c)))]);
  return codes;
}

@Injectable()
export class IdentityService {
  constructor(private db: Db, private audit: AuditService, @Inject(CONFIG) private config: Config, private throttle: Throttle, private staff: PlatformAccess) {}

  async createSession(userId: string, state: "active" | "mfa_pending", ctx: Ctx, method: "password" | "passkey" | "sso" = "password") {
    const token = newToken("sms");
    const minutes = state === "active" ? this.config.sessionHours * 60 : MFA_PENDING_MINUTES;
    await this.db.query(
      "INSERT INTO sessions (user_id, token_hash, state, user_agent, ip, expires_at, auth_method) VALUES ($1,$2,$3,$4,$5, now() + make_interval(mins => $6), $7)",
      [userId, sha256(token), state, ctx.userAgent?.slice(0, 300) ?? null, ctx.ip, minutes, method],
    );
    return token;
  }

  async register(input: { email: string; name: string; password: string }, ctx: Ctx) {
    if (ctx.ip) await this.throttle.limit(`register-ip:${ctx.ip}`, 30, 60 * 60_000, "Too many new accounts from your network. Try again in an hour.");
    const passwordHash = await hashPassword(input.password);
    const user = await this.db.one(
      "INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING RETURNING id, email, name",
      [input.email, input.name, passwordHash],
    );
    if (!user) throw new ConflictException({ error: "email_taken", message: "An account with this email already exists. Sign in instead." });
    await this.audit.record({ actorId: user.id, action: "user.registered", target: user.email, ip: ctx.ip });
    return { user, token: await this.createSession(user.id, "active", ctx) };
  }

  private async fail(email: string, ctx: Ctx, userId?: string) {
    const n = await this.throttle.hit(`login:${email}`, FAILURE_WINDOW_MS);
    if (ctx.ip) await this.throttle.hit(`login-ip:${ctx.ip}`, FAILURE_WINDOW_MS);
    if (n === MAX_FAILURES) await this.audit.record({ actorId: userId ?? null, action: "auth.locked_out", target: email, detail: { failures: n }, ip: ctx.ip });
  }

  async login(input: { email: string; password: string }, ctx: Ctx) {
    const email = input.email.toLowerCase();
    await this.throttle.check(`login:${email}`, MAX_FAILURES, "Too many wrong attempts. Wait 15 minutes or reset your password.");
    // One network trying many accounts.
    if (ctx.ip) await this.throttle.check(`login-ip:${ctx.ip}`, MAX_FAILURES_PER_IP, "Too many wrong sign-ins from your network. Wait 15 minutes and try again.");
    const u = await this.db.one("SELECT id, email, name, password_hash, totp_enabled FROM users WHERE email = $1 AND disabled_at IS NULL", [email]);
    // Hash even when the account doesn't exist, so timing doesn't reveal which emails are registered.
    const ok = u ? await verifyPassword(input.password, u.password_hash) : (await hashPassword(input.password), false);
    if (!u || !ok) {
      await this.fail(email, ctx, u?.id);
      throw new UnauthorizedException({ error: "bad_credentials", message: "Email or password is wrong." });
    }
    await this.throttle.clear(`login:${email}`);
    await this.requireNoSso(u.id, u.email);
    if (u.totp_enabled) {
      return { mfaRequired: true, token: await this.createSession(u.id, "mfa_pending", ctx) };
    }
    await this.audit.record({ actorId: u.id, action: "auth.signed_in", target: u.email, detail: { mfa: false }, ip: ctx.ip });
    return { mfaRequired: false, token: await this.createSession(u.id, "active", ctx) };
  }

  /** Organisations can make their single sign-on the only way in for their domains. */
  async requireNoSso(userId: string, email: string) {
    const b = await ssoBlocks(this.db, userId, email);
    if (b) throw new ForbiddenException({ error: "sso_required", message: `${b.org} signs you in through its own sign-in page (single sign-on).` });
  }

  /** Checks a TOTP code and records the step so the same code can't be used twice. */
  async checkCode(userId: string, code: string): Promise<boolean> {
    if (isRecoveryCodeShape(code)) return this.useRecoveryCode(userId, code);
    return this.db.tx(async (c) => {
      const u = (await c.query("SELECT totp_secret_enc, totp_last_step FROM users WHERE id = $1 FOR UPDATE", [userId])).rows[0];
      if (!u?.totp_secret_enc) return false;
      const secret = open(this.config.secretKey, u.totp_secret_enc, `totp:${userId}`);
      const step = verifyTotp(secret, code, Date.now() / 1000, u.totp_last_step === null ? null : Number(u.totp_last_step));
      if (step === null) return false;
      await c.query("UPDATE users SET totp_last_step = $2 WHERE id = $1", [userId, step]);
      return true;
    });
  }

  /** A recovery code works once, in place of an authenticator code. */
  async useRecoveryCode(userId: string, code: string): Promise<boolean> {
    return this.db.tx(async (c) => {
      const r = (await c.query(
        `UPDATE mfa_recovery_codes SET used_at = now() WHERE id = (
           SELECT id FROM mfa_recovery_codes WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL LIMIT 1 FOR UPDATE)
         RETURNING (SELECT count(*)::int - 1 FROM mfa_recovery_codes WHERE user_id = $1 AND used_at IS NULL) AS left`,
        [userId, sha256(normaliseRecoveryCode(code))])).rows[0];
      if (!r) return false;
      await this.audit.record({ actorId: userId, action: "auth.recovery_code_used", detail: { left: r.left } }, c);
      return true;
    });
  }

  /** New recovery codes; the old ones stop working. Needs a current code so a stolen session alone can't take them. */
  async regenerateRecoveryCodes(user: AuthUser, code: string, ctx: Ctx) {
    if (!user.hasTotp) throw new ConflictException({ error: "mfa_off", message: "Turn on two-step sign-in first." });
    if (!(await this.checkCode(user.id, code))) throw new UnauthorizedException({ error: "bad_code", message: "That code didn't work. Enter the newest code from your authenticator app." });
    return this.db.tx(async (c) => {
      const recoveryCodes = await issueRecoveryCodes(c, user.id);
      await this.audit.record({ actorId: user.id, action: "auth.recovery_codes_created", target: user.email, ip: ctx.ip }, c);
      return { recoveryCodes };
    });
  }

  async completeMfa(user: AuthUser, code: string, ctx: Ctx) {
    if (user.sessionState !== "mfa_pending") return { ok: true };
    if (!(await this.checkCode(user.id, code))) {
      await this.fail(user.email, ctx, user.id);
      throw new UnauthorizedException({ error: "bad_code", message: "That code didn't work. Check your authenticator app and try the newest code." });
    }
    await this.db.query("UPDATE sessions SET state = 'active', expires_at = now() + make_interval(hours => $2) WHERE id = $1", [user.sessionId, this.config.sessionHours]);
    await this.audit.record({ actorId: user.id, action: "auth.signed_in", target: user.email, detail: { mfa: true }, ip: ctx.ip });
    return { ok: true };
  }

  async startMfaSetup(user: AuthUser) {
    if (user.hasTotp) throw new ConflictException({ error: "mfa_already_on", message: "MFA is already on for this account." });
    const secret = newTotpSecret();
    await this.db.query("UPDATE users SET totp_secret_enc = $2, totp_last_step = NULL WHERE id = $1", [user.id, seal(this.config.secretKey, secret, `totp:${user.id}`)]);
    return { secret, otpauthUri: otpauthUri(secret, user.email) };
  }

  async enableMfa(user: AuthUser, code: string, ctx: Ctx) {
    if (user.hasTotp) throw new ConflictException({ error: "mfa_already_on", message: "MFA is already on for this account." });
    if (!(await this.checkCode(user.id, code))) throw new UnauthorizedException({ error: "bad_code", message: "That code didn't work. Scan the QR code again and enter the newest code." });
    return this.db.tx(async (c) => {
      await c.query("UPDATE users SET totp_enabled = true WHERE id = $1", [user.id]);
      const recoveryCodes = await issueRecoveryCodes(c, user.id);
      await this.audit.record({ actorId: user.id, action: "auth.mfa_enabled", target: user.email, ip: ctx.ip }, c);
      return { ok: true, recoveryCodes };
    });
  }

  async logout(user: AuthUser) {
    await this.db.query("UPDATE sessions SET revoked_at = now() WHERE id = $1", [user.sessionId]);
    return { ok: true };
  }

  async sessions(user: AuthUser) {
    const r = await this.db.query(
      "SELECT id, state, user_agent, host(ip) AS ip, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC",
      [user.id]);
    return r.rows.map((s) => ({ ...s, current: s.id === user.sessionId }));
  }

  async revokeSession(user: AuthUser, id: string, ctx: Ctx) {
    const r = await this.db.one("UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id", [id, user.id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That session doesn't exist or has already ended." });
    await this.audit.record({ actorId: user.id, action: "auth.session_revoked", target: id, ip: ctx.ip });
    return { ok: true };
  }

  async me(user: AuthUser) {
    const orgs = await this.db.query(
      `SELECT o.id, o.name, o.slug, m.role, NULL AS managed_by, cr.name::text AS custom_role_name, cr.permissions AS custom_permissions, o.playground
         FROM memberships m JOIN organisations o ON o.id = m.org_id LEFT JOIN org_roles cr ON cr.id = m.custom_role_id WHERE m.user_id = $1
       UNION ALL
       -- Clients of resellers this person runs, unless they're also a member of the client.
       SELECT c.id, c.name, c.slug, 'admin', r.brand_name, NULL, NULL, c.playground FROM memberships m JOIN resellers r ON r.org_id = m.org_id
         JOIN organisations c ON c.reseller_org_id = m.org_id
        WHERE m.user_id = $1 AND m.role IN ('owner', 'admin', 'reseller_admin') AND NOT EXISTS (SELECT 1 FROM memberships x WHERE x.org_id = c.id AND x.user_id = $1)
       ORDER BY 2`, [user.id]);
    const organisations = orgs.rows.map(({ custom_role_name, custom_permissions, ...o }) => ({ ...o, roleLabel: roleLabel(o.role, custom_role_name), permissions: permissionsOf(o.role, custom_permissions) }));
    const platform = await this.staff.roleOf(user);
    const flags = await this.db.one("SELECT u.totp_enabled, (SELECT count(*)::int FROM passkeys p WHERE p.user_id = u.id) AS passkeys, (SELECT count(*)::int FROM mfa_recovery_codes r WHERE r.user_id = u.id AND r.used_at IS NULL) AS recovery_left FROM users u WHERE u.id = $1", [user.id]);
    return { id: user.id, email: user.email, name: user.name, mfaEnabled: flags!.totp_enabled as boolean, passkeys: flags!.passkeys as number, recoveryCodesLeft: flags!.recovery_left as number, signedInWith: user.authMethod ?? "password", organisations, platformAdmin: !!platform,
      platformRole: platform?.role ?? null, platformPermissions: platform ? PLATFORM_ROLES[platform.role].permissions : [] };
  }
}
