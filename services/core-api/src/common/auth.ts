import { createParamDecorator, type CanActivate, type ExecutionContext, Injectable, UnauthorizedException, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { Db } from "../db/db.service.js";
import { sha256 } from "../crypto/tokens.js";

/**
 * `totpEnabled` means "this session meets two-step sign-in": the account uses an authenticator app, or this session
 * was signed in with a passkey (phishing-resistant on its own).
 */
export interface AuthUser { id: string; email: string; name: string; sessionId: string; sessionState: "active" | "mfa_pending"; totpEnabled: boolean; authMethod?: "password" | "passkey" | "sso";
  /** The account has an authenticator app set up (whatever this session used). */
  hasTotp?: boolean;
  /** SSO sessions: the organisation whose identity provider signed the person in and vouched for a second step. Counts as MFA only there. */
  ssoMfaOrgId?: string | null }
export type AuthedRequest = Request & { user?: AuthUser };

const PUBLIC = "sm:public";
const ALLOW_MFA_PENDING = "sm:mfa-pending";
/** Endpoint needs no session (register, login, health). */
export const Public = () => SetMetadata(PUBLIC, true);
/** Endpoint accepts a half-signed-in session that still has to pass MFA. */
export const AllowMfaPending = () => SetMetadata(ALLOW_MFA_PENDING, true);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext) => (ctx.switchToHttp().getRequest() as AuthedRequest).user!);

export function clientIp(req: Request): string | null {
  const ip = req.ip ?? req.socket.remoteAddress ?? null;
  return ip?.startsWith("::ffff:") ? ip.slice(7) : ip;
}

/** Global guard: every endpoint needs a valid bearer session unless marked @Public(). */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private db: Db, private reflector: Reflector) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;
    const req = ctx.switchToHttp().getRequest() as AuthedRequest;
    const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    if (!m) throw new UnauthorizedException({ error: "unauthenticated", message: "Sign in first." });
    const row = await this.db.one(
      `UPDATE sessions s SET last_seen_at = now()
         FROM users u
        WHERE s.token_hash = $1 AND s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > now() AND u.disabled_at IS NULL
        RETURNING s.id AS session_id, s.state, s.auth_method, s.sso_org_id, s.sso_mfa, u.id, u.email, u.name, u.totp_enabled`,
      [sha256(m[1])],
    );
    if (!row) throw new UnauthorizedException({ error: "unauthenticated", message: "Your session has ended. Sign in again." });
    if (row.state === "mfa_pending" && !this.reflector.getAllAndOverride<boolean>(ALLOW_MFA_PENDING, targets)) {
      throw new UnauthorizedException({ error: "mfa_required", message: "Enter the code from your authenticator app first." });
    }
    req.user = { id: row.id, email: row.email, name: row.name, sessionId: row.session_id, sessionState: row.state, totpEnabled: row.totp_enabled || row.auth_method === "passkey", authMethod: row.auth_method,
      hasTotp: row.totp_enabled, ssoMfaOrgId: row.auth_method === "sso" && row.sso_mfa ? row.sso_org_id : null };
    return true;
  }
}
