import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Req, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransport, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, type Config } from "../config.js";
import { AllowMfaPending, clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { Throttle } from "../common/throttle.js";
import { IdentityService } from "./identity.service.js";

/**
 * Passkeys (WebAuthn). A passkey is made for the web address it's created on (its relying party ID, the host name of
 * the web app); the browser's Origin header picks it, and only the web app's own origins (CORS_ORIGINS, WEB_APP_URL)
 * are accepted. Passkey sign-ins are "usernameless": the device offers the person's passkeys for this address.
 */

const CHALLENGE_MINUTES = 5;
const MAX_PASSKEYS = 20;
type Purpose = "register" | "signin" | "mfa";

@Injectable()
export class PasskeyService {
  constructor(private db: Db, private audit: AuditService, private ids: IdentityService, @Inject(CONFIG) private config: Config, private throttle: Throttle) {}

  /** The web app origin making the request, if it's one of ours, and the relying party ID that goes with it. */
  private site(req: Request) {
    const origin = req.headers.origin;
    const allowed = new Set([...(this.config.corsOrigins ?? []), ...(this.config.webAppUrl ? [new URL(this.config.webAppUrl).origin] : [])]);
    if (!origin || !allowed.has(origin)) throw new BadRequestException({ error: "passkey_origin", message: "Passkeys work only from SampMail's own web app." });
    const rpID = new URL(origin).hostname;
    if (/^[\d.]+$|^\[/.test(rpID)) throw new BadRequestException({ error: "passkey_origin", message: "Passkeys need the web app to be opened by its name, not an IP address." });
    return { origin, rpID };
  }

  private async saveChallenge(purpose: Purpose, userId: string | null, challenge: string, site: { origin: string; rpID: string }) {
    await this.db.query("DELETE FROM webauthn_challenges WHERE expires_at < now()");
    return (await this.db.one(
      "INSERT INTO webauthn_challenges (user_id, purpose, challenge, rp_id, origin, expires_at) VALUES ($1,$2,$3,$4,$5, now() + make_interval(mins => $6)) RETURNING id",
      [userId, purpose, challenge, site.rpID, site.origin, CHALLENGE_MINUTES]))!.id as string;
  }

  /** Single use: the challenge is deleted as it's read. */
  private async takeChallenge(id: string, purpose: Purpose, userId: string | null) {
    const c = await this.db.one("DELETE FROM webauthn_challenges WHERE id = $1 AND purpose = $2 AND expires_at > now() RETURNING user_id, challenge, rp_id, origin", [id, purpose]);
    if (!c || (userId && c.user_id !== userId)) throw new BadRequestException({ error: "passkey_expired", message: "That took too long or was already used. Try again." });
    return c as { user_id: string | null; challenge: string; rp_id: string; origin: string };
  }

  // Adding passkeys ------------------------------------------------------------------------------------------------

  async registerOptions(user: AuthUser, req: Request) {
    const site = this.site(req);
    const existing = (await this.db.query("SELECT credential_id, transports FROM passkeys WHERE user_id = $1 AND rp_id = $2", [user.id, site.rpID])).rows;
    if (existing.length >= MAX_PASSKEYS) throw new BadRequestException({ error: "too_many_passkeys", message: `You can keep up to ${MAX_PASSKEYS} passkeys. Remove one you no longer use.` });
    const options = await generateRegistrationOptions({
      rpName: "SampMail", rpID: site.rpID, userName: user.email, userDisplayName: user.name,
      userID: Buffer.from(user.id.replace(/-/g, ""), "hex"),
      attestationType: "none",
      excludeCredentials: existing.map((e) => ({ id: e.credential_id, transports: e.transports as AuthenticatorTransport[] })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    return { challengeId: await this.saveChallenge("register", user.id, options.challenge, site), options };
  }

  async register(user: AuthUser, b: { challengeId: string; name: string; response: unknown }, ip: string | null) {
    const c = await this.takeChallenge(b.challengeId, "register", user.id);
    let v;
    try {
      v = await verifyRegistrationResponse({ response: b.response as RegistrationResponseJSON, expectedChallenge: c.challenge, expectedOrigin: c.origin, expectedRPID: c.rp_id, requireUserVerification: true });
    } catch (e) {
      throw new BadRequestException({ error: "passkey_invalid", message: `The passkey couldn't be checked: ${(e as Error).message}` });
    }
    if (!v.verified) throw new BadRequestException({ error: "passkey_invalid", message: "The passkey couldn't be checked. Try again." });
    const k = v.registrationInfo.credential;
    const row = await this.db.one(
      `INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, rp_id, name, device_type, backed_up)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (credential_id) DO NOTHING RETURNING id, name, rp_id, created_at`,
      [user.id, k.id, Buffer.from(k.publicKey), k.counter, k.transports ?? [], c.rp_id, b.name, v.registrationInfo.credentialDeviceType, v.registrationInfo.credentialBackedUp]);
    if (!row) throw new BadRequestException({ error: "passkey_exists", message: "This passkey is already added." });
    await this.audit.record({ actorId: user.id, action: "passkey.added", target: b.name, detail: { rpId: c.rp_id }, ip });
    return row;
  }

  async list(user: AuthUser) {
    return (await this.db.query("SELECT id, name, rp_id, device_type, backed_up, created_at, last_used_at FROM passkeys WHERE user_id = $1 ORDER BY created_at", [user.id])).rows;
  }

  async remove(user: AuthUser, id: string, ip: string | null) {
    const r = await this.db.one("DELETE FROM passkeys WHERE id = $1 AND user_id = $2 RETURNING name", [id, user.id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "Passkey not found." });
    await this.audit.record({ actorId: user.id, action: "passkey.removed", target: r.name, ip });
    return { ok: true };
  }

  // Signing in -----------------------------------------------------------------------------------------------------

  /** Usernameless sign-in (purpose signin), or the second step for a half-signed-in session (purpose mfa). */
  async authOptions(req: Request, user: AuthUser | null) {
    const site = this.site(req);
    if (!user) await this.throttle.limit(`passkey-ip:${clientIp(req) ?? "unknown"}`, 120, 10 * 60_000);
    const mine = user ? (await this.db.query("SELECT credential_id, transports FROM passkeys WHERE user_id = $1 AND rp_id = $2", [user.id, site.rpID])).rows : [];
    if (user && !mine.length) throw new BadRequestException({ error: "no_passkey", message: "You haven't added a passkey for this address. Use your authenticator code." });
    const options = await generateAuthenticationOptions({
      rpID: site.rpID, userVerification: "required",
      allowCredentials: mine.map((m) => ({ id: m.credential_id, transports: m.transports as AuthenticatorTransport[] })),
    });
    return { challengeId: await this.saveChallenge(user ? "mfa" : "signin", user?.id ?? null, options.challenge, site), options };
  }

  private async check(challengeId: string, purpose: Purpose, userId: string | null, response: AuthenticationResponseJSON) {
    const c = await this.takeChallenge(challengeId, purpose, userId);
    const k = await this.db.one(
      "SELECT p.id, p.user_id, p.credential_id, p.public_key, p.counter, p.transports, p.name, u.email, u.disabled_at FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.credential_id = $1 AND p.rp_id = $2",
      [response?.id, c.rp_id]);
    const no = () => new UnauthorizedException({ error: "passkey_failed", message: "That passkey wasn't accepted. Try again, or sign in with your password." });
    if (!k || k.disabled_at || (userId && k.user_id !== userId)) throw no();
    // The device says whose passkey it is; it must match the account the passkey belongs to.
    const handle = response.response?.userHandle;
    if (handle && Buffer.from(handle, "base64url").toString("hex") !== k.user_id.replace(/-/g, "")) throw no();
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response, expectedChallenge: c.challenge, expectedOrigin: c.origin, expectedRPID: c.rp_id, requireUserVerification: true,
        credential: { id: k.credential_id, publicKey: new Uint8Array(k.public_key), counter: Number(k.counter), transports: k.transports },
      });
    } catch { throw no(); }
    if (!v.verified) throw no();
    await this.db.query("UPDATE passkeys SET counter = $2, last_used_at = now() WHERE id = $1", [k.id, v.authenticationInfo.newCounter]);
    return k as { user_id: string; email: string; name: string };
  }

  async signIn(b: { challengeId: string; response: AuthenticationResponseJSON }, req: Request) {
    const k = await this.check(b.challengeId, "signin", null, b.response);
    const ctx = { ip: clientIp(req), userAgent: req.headers["user-agent"] ?? null };
    await this.ids.requireNoSso(k.user_id, k.email);
    await this.audit.record({ actorId: k.user_id, action: "auth.signed_in", target: k.email, detail: { method: "passkey", passkey: k.name }, ip: ctx.ip });
    return { mfaRequired: false, token: await this.ids.createSession(k.user_id, "active", ctx, "passkey") };
  }

  /** Finishes a password sign-in with a passkey instead of the authenticator code. */
  async completeMfa(user: AuthUser, b: { challengeId: string; response: AuthenticationResponseJSON }, ip: string | null) {
    if (user.sessionState !== "mfa_pending") return { ok: true };
    const k = await this.check(b.challengeId, "mfa", user.id, b.response);
    await this.db.query("UPDATE sessions SET state = 'active', auth_method = 'passkey', expires_at = now() + make_interval(hours => $2) WHERE id = $1", [user.sessionId, this.config.sessionHours]);
    await this.audit.record({ actorId: user.id, action: "auth.signed_in", target: user.email, detail: { mfa: true, method: "passkey", passkey: k.name }, ip });
    return { ok: true };
  }
}

const uuid = new ParseUUIDPipe();
const Resp = z.object({ id: z.string().min(1).max(1024), rawId: z.string().max(1024), type: z.literal("public-key"), response: z.record(z.string(), z.unknown()) }).passthrough();
const RegisterBody = z.object({ challengeId: z.uuid(), name: z.string().trim().min(1, "Name this passkey, e.g. “Work laptop”.").max(60), response: Resp });
const AuthBody = z.object({ challengeId: z.uuid(), response: Resp });

@Controller("auth")
export class PasskeyController {
  constructor(private p: PasskeyService) {}
  @Post("passkeys/options") @HttpCode(200) regOptions(@CurrentUser() u: AuthUser, @Req() r: Request) { return this.p.registerOptions(u, r); }
  @Post("passkeys") register(@CurrentUser() u: AuthUser, @Body(new Zod(RegisterBody)) b: z.infer<typeof RegisterBody>, @Req() r: Request) { return this.p.register(u, b, clientIp(r)); }
  @Get("passkeys") list(@CurrentUser() u: AuthUser) { return this.p.list(u); }
  @Delete("passkeys/:id") remove(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.p.remove(u, id, clientIp(r)); }
  @Public() @Post("passkey/options") @HttpCode(200) signInOptions(@Req() r: Request) { return this.p.authOptions(r, null); }
  @Public() @Post("passkey") @HttpCode(200) signIn(@Body(new Zod(AuthBody)) b: z.infer<typeof AuthBody>, @Req() r: Request) { return this.p.signIn(b as never, r); }
  @AllowMfaPending() @Post("mfa/passkey/options") @HttpCode(200) mfaOptions(@CurrentUser() u: AuthUser, @Req() r: Request) { return this.p.authOptions(r, u); }
  @AllowMfaPending() @Post("mfa/passkey") @HttpCode(200) mfa(@CurrentUser() u: AuthUser, @Body(new Zod(AuthBody)) b: z.infer<typeof AuthBody>, @Req() r: Request) { return this.p.completeMfa(u, b as never, clientIp(r)); }
}
