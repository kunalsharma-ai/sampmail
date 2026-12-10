import { HttpException, HttpStatus, BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req, Res, ServiceUnavailableException } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import * as oidc from "openid-client";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { open, seal } from "../crypto/secretbox.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import { Throttle } from "../common/throttle.js";
import { IdentityService } from "./identity.service.js";
import { certInfo, parseIdpMetadata, SamlService, toPem, type SamlIdp } from "./saml.js";

/**
 * Single sign-on with OpenID Connect, one identity provider per organisation (Microsoft Entra ID, Google Workspace,
 * Okta, Keycloak, Zoho…). Only people whose email is on one of the organisation's own verified domains can come in
 * through it, so an organisation's provider can never sign anyone into an address it doesn't own.
 *
 * Flow: the web app asks /auth/sso/start with the person's email → the browser goes to the provider (authorisation code
 * flow with PKCE, state and nonce) → the provider sends it back to /auth/sso/callback on this API → the API checks the
 * ID token, finds or creates the person, and sends the browser back to the web app with a one-time code → the web app
 * swaps the code for a session at /auth/sso/exchange. Session tokens never appear in a web address.
 *
 * Or with SAML 2.0 (saml.ts): /auth/sso/start sends the browser to the provider with an AuthnRequest → the provider
 * posts its signed answer to /auth/saml/<org>/acs → the same checks, people and one-time code as above.
 */

const LOGIN_MINUTES = 10;
const HANDOFF_SECONDS = 120;
const DISCOVERY_TTL_MS = 10 * 60_000;
export type SsoJoinRole = "member" | "developer" | "billing";
type Conn = { org_id: string; protocol: "oidc" | "saml"; issuer: string; client_id: string; client_secret_enc: string; domains: string[]; enabled: boolean; enforce: boolean; idp_mfa: boolean; join_role: SsoJoinRole | null;
  saml_entity_id: string | null; saml_sso_url: string | null; saml_certs: string[] | null; saml_metadata_url: string | null };
const idpOf = (c: Conn): SamlIdp => ({ entityId: c.saml_entity_id!, ssoUrl: c.saml_sso_url!, certs: c.saml_certs! });
const SELECT_CONN = "SELECT *, domains::text[] AS domains FROM sso_connections";

/** Error codes the web app turns into words; nothing from the provider is echoed back into the page. */
type Failure = "expired" | "denied" | "provider" | "domain" | "not_invited" | "disabled" | "unverified_email";

@Injectable()
export class SsoService {
  private discovered = new Map<string, { at: number; config: oidc.Configuration }>();

  constructor(private db: Db, private audit: AuditService, private access: AccessService, private ids: IdentityService, @Inject(CONFIG) private config: Config, private throttle: Throttle,
    private saml: SamlService) {}

  private get callbackUrl() {
    if (!this.config.publicApiUrl) throw new ServiceUnavailableException({ error: "sso_unavailable", message: "Single sign-on needs PUBLIC_API_URL set on the SampMail API, so your provider can send people back." });
    return `${this.config.publicApiUrl}/v1/auth/sso/callback`;
  }

  /** Providers must be on https; plain http only when the server allows it for local testing. */
  private checkIssuer(issuer: string) {
    let u: URL;
    try { u = new URL(issuer); } catch { throw new BadRequestException({ error: "invalid_request", message: "Check the issuer address.", fields: [{ field: "issuer", problem: "Enter the issuer URL, like https://login.microsoftonline.com/<tenant>/v2.0." }] }); }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && this.config.ssoAllowHttp)) {
      throw new BadRequestException({ error: "invalid_request", message: "The issuer must use https.", fields: [{ field: "issuer", problem: "Use the https issuer address from your identity provider." }] });
    }
    return u;
  }

  private async provider(c: Pick<Conn, "org_id" | "issuer" | "client_id" | "client_secret_enc">, fresh = false) {
    const key = `${c.org_id}|${c.issuer}|${c.client_id}`;
    const hit = this.discovered.get(key);
    if (!fresh && hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.config;
    const secret = open(this.config.secretKey, c.client_secret_enc, `sso:${c.org_id}`);
    const config = await oidc.discovery(this.checkIssuer(c.issuer), c.client_id, secret, undefined, {
      timeout: 10, ...(this.config.ssoAllowHttp ? { execute: [oidc.allowInsecureRequests] } : {}),
    });
    this.discovered.set(key, { at: Date.now(), config });
    return config;
  }

  // Settings (owners and admins) ----------------------------------------------------------------------------------

  async get(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageSecurity);
    const c = await this.db.one<Conn & { last_tested_at: Date | null; updated_at: Date }>(`${SELECT_CONN} WHERE org_id = $1`, [orgId]);
    const verified = (await this.db.query("SELECT name FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL ORDER BY name", [orgId])).rows.map((r) => r.name as string);
    return {
      available: !!this.config.publicApiUrl,
      callbackUrl: this.config.publicApiUrl ? `${this.config.publicApiUrl}/v1/auth/sso/callback` : null,
      verifiedDomains: verified,
      // What to enter in the provider for SAML: this organisation's own service provider.
      saml: this.config.publicApiUrl ? this.saml.sp(orgId) : null,
      connection: c ? {
        protocol: c.protocol, issuer: c.issuer, clientId: c.client_id, hasClientSecret: !!c.client_secret_enc,
        saml: c.saml_entity_id ? { entityId: c.saml_entity_id, ssoUrl: c.saml_sso_url, metadataUrl: c.saml_metadata_url, certificates: (c.saml_certs ?? []).map(certInfo) } : null,
        domains: c.domains, enabled: c.enabled, enforce: c.enforce, idpMfa: c.idp_mfa, joinRole: c.join_role, lastTestedAt: c.last_tested_at, updatedAt: c.updated_at,
      } : null,
    };
  }

  async save(user: AuthUser, orgId: string, b: z.infer<typeof SaveBody>, ip: string | null) {
    const role = await this.access.require(user, orgId, CAN.manageSecurity);
    if (b.enforce && role !== "owner") throw new ForbiddenException({ error: "forbidden", message: "Only owners can make single sign-on the only way in." });
    if (b.enabled && b.enforce && this.config.product === "cloud") {
      // "Require SSO for everyone" is part of Pro and Enterprise; Business can offer SSO alongside passwords.
      const plan = await this.db.one("SELECT p.name, p.sso_enforce FROM subscriptions su JOIN plans p ON p.id = su.plan_id WHERE su.org_id = $1", [orgId]);
      if (plan && !plan.sso_enforce) throw new HttpException({ error: "plan_feature", message: `Making single sign-on the only way in isn't part of the ${plan.name} plan. Upgrade to Pro in Billing to require it.`, fields: [{ field: "enforce", problem: "Needs Pro or Enterprise." }] }, HttpStatus.PAYMENT_REQUIRED);
    }
    this.callbackUrl;
    const old = await this.db.one<Conn>(`${SELECT_CONN} WHERE org_id = $1`, [orgId]);
    const domains = [...new Set(b.domains.map((d) => d.toLowerCase()))];
    const ok = new Set((await this.db.query("SELECT name FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL AND name = ANY($2::citext[])", [orgId, domains])).rows.map((r) => String(r.name).toLowerCase()));
    const missing = domains.filter((d) => !ok.has(d));
    if (missing.length) throw new BadRequestException({ error: "invalid_request", message: `Verify ${missing.join(", ")} in Domains first.`, fields: [{ field: "domains", problem: `Only this organisation's verified domains can use its single sign-on. Not verified here: ${missing.join(", ")}.` }] });

    // OpenID Connect details: required when it's the protocol in use, otherwise kept as they were.
    let issuer = old?.issuer ?? null, clientId = old?.client_id ?? null, secretEnc = old?.client_secret_enc ?? null;
    // SAML details: from the metadata (address or pasted XML), or typed in, or kept as they were.
    let idp: SamlIdp | null = old?.saml_entity_id ? idpOf(old) : null, metadataUrl = old?.saml_metadata_url ?? null;
    let tested = false;
    if (b.protocol === "oidc") {
      if (!b.issuer) throw new BadRequestException({ error: "invalid_request", message: "Enter the issuer URL.", fields: [{ field: "issuer", problem: "Enter the issuer URL, like https://login.microsoftonline.com/<tenant>/v2.0." }] });
      if (!b.clientId) throw new BadRequestException({ error: "invalid_request", message: "Enter the client (application) ID.", fields: [{ field: "clientId", problem: "Enter the client (application) ID." }] });
      issuer = this.checkIssuer(b.issuer).toString().replace(/\/+$/, "");
      clientId = b.clientId;
      if (!secretEnc && !b.clientSecret) throw new BadRequestException({ error: "invalid_request", message: "Enter the client secret.", fields: [{ field: "clientSecret", problem: "Paste the client secret from your identity provider." }] });
      if (b.clientSecret) secretEnc = seal(this.config.secretKey, b.clientSecret, `sso:${orgId}`);
      // Talk to the provider before saving, so a typo shows up now rather than when people try to sign in.
      if (b.enabled || b.test) {
        try { await this.provider({ org_id: orgId, issuer, client_id: clientId, client_secret_enc: secretEnc! }, true); tested = true; }
        catch (e) { throw new BadRequestException({ error: "sso_provider", message: `SampMail couldn't read your provider's OpenID configuration at ${issuer}/.well-known/openid-configuration: ${(e as Error).message}` }); }
      }
    } else {
      if (b.metadataXml?.trim()) { idp = parseIdpMetadata(b.metadataXml.trim()); metadataUrl = null; }
      else if (b.metadataUrl?.trim()) { idp = await this.saml.fetchMetadata(b.metadataUrl.trim()); metadataUrl = b.metadataUrl.trim(); tested = true; }
      else if (b.entityId || b.ssoUrl || b.certificate) {
        if (!b.entityId) throw new BadRequestException({ error: "invalid_request", message: "Enter the provider's entity ID.", fields: [{ field: "entityId", problem: "Enter the identity provider's entity ID (issuer), from its SAML set-up page." }] });
        if (!b.ssoUrl || !/^https:\/\//.test(b.ssoUrl) && !(this.config.ssoAllowHttp && /^http:\/\//.test(b.ssoUrl))) throw new BadRequestException({ error: "invalid_request", message: "Enter the provider's sign-in URL.", fields: [{ field: "ssoUrl", problem: "Enter the single sign-on URL (HTTP-Redirect), starting with https://." }] });
        // Left empty: keep the certificates already saved.
        let certs = idp?.certs ?? [];
        if (b.certificate?.trim() || !certs.length) {
          try { certs = [toPem(b.certificate ?? "")]; } catch { throw new BadRequestException({ error: "invalid_request", message: "That certificate couldn't be read.", fields: [{ field: "certificate", problem: "Paste the provider's signing certificate (X.509, PEM or base64)." }] }); }
        }
        idp = { entityId: b.entityId, ssoUrl: b.ssoUrl, certs }; metadataUrl = null;
      }
      if (!idp) throw new BadRequestException({ error: "invalid_request", message: "Add your provider's SAML details.", fields: [{ field: "metadataUrl", problem: "Enter the provider's metadata URL, paste its metadata XML, or type its details in." }] });
      if (idp.certs.every((p) => certInfo(p).expired)) throw new BadRequestException({ error: "invalid_request", message: "The provider's signing certificate has expired.", fields: [{ field: "certificate", problem: "Every signing certificate given has expired. Download the current one from your provider." }] });
    }
    await this.db.query(
      `INSERT INTO sso_connections (org_id, protocol, issuer, client_id, client_secret_enc, domains, enabled, enforce, idp_mfa, join_role, last_tested_at, saml_entity_id, saml_sso_url, saml_certs, saml_metadata_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $11 THEN now() END, $12,$13,$14,$15)
       ON CONFLICT (org_id) DO UPDATE SET protocol = $2, issuer = $3, client_id = $4, client_secret_enc = $5, domains = $6, enabled = $7, enforce = $8, idp_mfa = $9, join_role = $10,
         last_tested_at = CASE WHEN $11 THEN now() ELSE sso_connections.last_tested_at END, saml_entity_id = $12, saml_sso_url = $13, saml_certs = $14, saml_metadata_url = $15, updated_at = now()`,
      [orgId, b.protocol, issuer, clientId, secretEnc, domains, b.enabled, b.enabled && b.enforce, b.idpMfa, b.joinRole, tested, idp?.entityId ?? null, idp?.ssoUrl ?? null, idp?.certs ?? null, metadataUrl]);
    await this.audit.record({ orgId, actorId: user.id, action: "sso.saved", target: b.protocol === "saml" ? idp!.entityId : issuer!,
      detail: { protocol: b.protocol, domains, enabled: b.enabled, enforce: b.enabled && b.enforce, idpMfa: b.idpMfa, joinRole: b.joinRole, secretChanged: !!b.clientSecret,
        ...(b.protocol === "saml" ? { certificates: idp!.certs.map((p) => certInfo(p).fingerprint) } : {}) }, ip });
    return this.get(user, orgId);
  }

  async remove(user: AuthUser, orgId: string, ip: string | null) {
    const role = await this.access.require(user, orgId, CAN.manageSecurity);
    const c = await this.db.one<Conn>(`${SELECT_CONN} WHERE org_id = $1`, [orgId]);
    if (!c) throw new NotFoundException({ error: "not_found", message: "Single sign-on isn't set up." });
    if (c.enforce && role !== "owner") throw new ForbiddenException({ error: "forbidden", message: "Only owners can remove single sign-on while it's the only way in." });
    await this.db.query("DELETE FROM sso_connections WHERE org_id = $1", [orgId]);
    await this.audit.record({ orgId, actorId: user.id, action: "sso.removed", target: c.protocol === "saml" ? c.saml_entity_id : c.issuer, ip });
    return { ok: true };
  }

  // Signing in ----------------------------------------------------------------------------------------------------

  /** The enabled connection for an email's domain, if any. Domains are unique across organisations. */
  async forEmail(email: string) {
    const domain = email.toLowerCase().split("@")[1];
    if (!domain) return null;
    return (await this.db.one<Conn & { org_name: string }>(
      `SELECT s.*, s.domains::text[] AS domains, o.name AS org_name FROM sso_connections s JOIN organisations o ON o.id = s.org_id
        WHERE s.enabled AND $1 = ANY(s.domains)
          AND EXISTS (SELECT 1 FROM domains d WHERE d.org_id = s.org_id AND d.name = $1 AND d.verified_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM subscriptions su JOIN plans p ON p.id = su.plan_id WHERE su.org_id = s.org_id AND p.features->>'sso' = 'false')`, [domain])) ?? null;
  }

  private webOrigin(req: Request) {
    const origin = req.headers.origin;
    const allowed = new Set([...(this.config.corsOrigins ?? []), ...(this.config.webAppUrl ? [new URL(this.config.webAppUrl).origin] : [])]);
    if (!origin || !allowed.has(origin)) throw new BadRequestException({ error: "sso_origin", message: "Single sign-on starts from SampMail's own web app." });
    return origin;
  }

  async start(email: string, req: Request) {
    const origin = this.webOrigin(req);
    await this.throttle.limit(`sso-ip:${clientIp(req) ?? "unknown"}`, 60, 10 * 60_000);
    const c = await this.forEmail(email);
    if (!c) return { sso: false as const };
    if (c.protocol === "saml") {
      this.callbackUrl;
      return { sso: true as const, organisation: c.org_name, url: await this.saml.authorizeUrl(c.org_id, idpOf(c), origin, email) };
    }
    const provider = await this.provider(c).catch(() => { throw new ServiceUnavailableException({ error: "sso_provider", message: `${c.org_name}'s sign-in provider isn't answering. Try again in a few minutes, or ask your IT team.` }); });
    const state = oidc.randomState(), nonce = oidc.randomNonce(), verifier = oidc.randomPKCECodeVerifier();
    await this.db.query("DELETE FROM sso_logins WHERE expires_at < now()");
    await this.db.query(
      "INSERT INTO sso_logins (state_hash, org_id, nonce, code_verifier_enc, web_origin, login_hint, expires_at) VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(mins => $7))",
      [sha256(state).toString("hex"), c.org_id, nonce, seal(this.config.secretKey, verifier, `sso-login:${c.org_id}`), origin, email.toLowerCase(), LOGIN_MINUTES]);
    const url = oidc.buildAuthorizationUrl(provider, {
      redirect_uri: this.callbackUrl, scope: "openid email profile", response_type: "code",
      state, nonce, code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256", login_hint: email,
    });
    return { sso: true as const, organisation: c.org_name, url: url.href };
  }

  /** Sends the browser back to the web app it came from (or shows a short page when that's unknown). */
  private back(res: Response, origin: string | null, hash: string) {
    return origin ? res.redirect(302, `${origin}/#${hash}`)
      : res.status(400).type("text/plain").send("This sign-in link has expired. Go back to SampMail and sign in again.");
  }
  private get fallbackOrigin() { return this.config.webAppUrl ? new URL(this.config.webAppUrl).origin : null; }
  private async failed(res: Response, req: Request, login: { org_id: string; web_origin: string; login_hint: string | null } | null | undefined, why: Failure, detail?: Record<string, unknown>) {
    if (login) await this.audit.record({ orgId: login.org_id, action: "sso.failed", target: (detail?.email as string) ?? login.login_hint, detail: { reason: why, ...detail }, ip: clientIp(req) });
    return this.back(res, login?.web_origin ?? this.fallbackOrigin, `sso_error=${why}`);
  }

  /** The OpenID Connect provider sends the browser here. Always ends with a redirect to the web app (or a short page when that's unknown). */
  async callback(req: Request, res: Response) {
    const params = new URL(req.originalUrl, "http://x").searchParams;
    const state = params.get("state");
    const login = state ? await this.db.one("DELETE FROM sso_logins WHERE state_hash = $1 RETURNING *", [sha256(state).toString("hex")]) : undefined;
    const fail = (why: Failure, detail?: Record<string, unknown>) => this.failed(res, req, login as never, why, detail);
    if (!login || new Date(login.expires_at) < new Date()) return fail("expired");
    if (params.get("error")) return fail(params.get("error") === "access_denied" ? "denied" : "provider", { error: params.get("error")?.slice(0, 60) });
    const c = await this.db.one<Conn>(`${SELECT_CONN} WHERE org_id = $1 AND enabled AND protocol = 'oidc'`, [login.org_id]);
    if (!c) return fail("expired");

    let claims: oidc.IDToken;
    try {
      const provider = await this.provider(c);
      const current = new URL(`${this.callbackUrl}?${params.toString()}`);
      const tokens = await oidc.authorizationCodeGrant(provider, current, {
        pkceCodeVerifier: open(this.config.secretKey, login.code_verifier_enc, `sso-login:${login.org_id}`),
        expectedState: state!, expectedNonce: login.nonce, idTokenExpected: true,
      });
      claims = tokens.claims()!;
    } catch (e) {
      return fail("provider", { message: (e as Error).message.slice(0, 200) });
    }
    // Microsoft Entra ID often has no "email" claim; its preferred_username is the sign-in address.
    const raw = typeof claims.email === "string" ? claims.email : typeof claims.preferred_username === "string" && /@/.test(claims.preferred_username) ? claims.preferred_username : "";
    const email = raw.trim().toLowerCase();
    if (claims.email_verified === false) return fail("unverified_email", { email });
    const name = (typeof claims.name === "string" && claims.name.trim()) || email.split("@")[0];
    return this.finish(req, res, c, login, email, name, { issuer: c.issuer });
  }

  /** The SAML provider posts its answer here (HTTP-POST binding). Same ending as the OpenID Connect callback. */
  async acs(orgId: string, req: Request, res: Response) {
    const body = (req.body ?? {}) as Record<string, string>;
    const c = await this.db.one<Conn>(`${SELECT_CONN} WHERE org_id = $1 AND enabled AND protocol = 'saml'`, [orgId]);
    if (!c || typeof body.SAMLResponse !== "string") return this.failed(res, req, null, "expired");
    const r = await this.saml.validate(orgId, idpOf(c), body);
    const login = r.request ? { org_id: orgId, web_origin: r.request.web_origin, login_hint: r.request.login_hint } : null;
    if (!r.ok) {
      // Answers to no request of ours (unsolicited, replayed, or too late) are still worth a line in the audit log.
      if (!login) await this.audit.record({ orgId, action: "sso.failed", target: null, detail: { reason: "expired", protocol: "saml", message: r.message }, ip: clientIp(req) });
      return this.failed(res, req, login, login ? r.reason : "expired", { protocol: "saml", message: r.message });
    }
    return this.finish(req, res, c, login!, r.email, r.name, { protocol: "saml", entityId: c.saml_entity_id });
  }

  /**
   * After the provider vouched for someone: their address must be on one of the organisation's verified SSO domains;
   * then find or create them, add them to the organisation if they may join, and hand the web app a one-time code.
   */
  private async finish(req: Request, res: Response, c: Conn, login: { org_id: string; web_origin: string; login_hint: string | null }, email: string, name: string, via: Record<string, unknown>) {
    const fail = (why: Failure, detail?: Record<string, unknown>) => this.failed(res, req, login, why, { ...detail, ...("protocol" in via ? { protocol: via.protocol } : {}) });
    const domain = email.split("@")[1] ?? "";
    const owned = await this.db.one("SELECT 1 FROM domains WHERE org_id = $1 AND name = $2 AND verified_at IS NOT NULL", [c.org_id, domain]);
    if (!email || !c.domains.map((d) => d.toLowerCase()).includes(domain) || !owned) return fail("domain", { email, domain });

    const outcome = await this.db.tx(async (q) => {
      let u = (await q.query("SELECT id, disabled_at FROM users WHERE email = $1", [email])).rows[0];
      if (u?.disabled_at) return { error: "disabled" as const };
      // Switched off by the organisation's provisioning (SCIM): no way back in until the provider switches them on.
      if (u && (await q.query("SELECT 1 FROM scim_users WHERE org_id = $1 AND user_id = $2 AND NOT active", [c.org_id, u.id])).rowCount) return { error: "disabled" as const };
      const member = u ? (await q.query("SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2", [c.org_id, u.id])).rows[0] : undefined;
      let joined: string | null = null;
      if (!member) {
        const inv = (await q.query("SELECT id, role FROM invitations WHERE org_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR UPDATE", [c.org_id, email])).rows[0];
        joined = inv?.role ?? c.join_role;
        if (!joined && !u) return { error: "not_invited" as const };
        if (!u) {
          // People who only use SSO get no password; "!" never matches a password hash. They can set one with a reset link.
          u = (await q.query("INSERT INTO users (email, name, password_hash) VALUES ($1,$2,'!sso') RETURNING id", [email, name.slice(0, 120)])).rows[0];
          await this.audit.record({ actorId: u.id, action: "user.registered", target: email, detail: { via: "sso", org: c.org_id }, ip: clientIp(req) }, q);
        }
        if (joined) {
          await q.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [c.org_id, u.id, joined]);
          if (inv) await q.query("UPDATE invitations SET accepted_at = now() WHERE id = $1", [inv.id]);
          await this.audit.record({ orgId: c.org_id, actorId: u.id, action: inv ? "invitation.accepted" : "sso.joined", target: email, detail: { role: joined }, ip: clientIp(req) }, q);
        }
      }
      const code = newToken("ssh");
      await q.query("INSERT INTO sso_handoffs (code_hash, user_id, org_id, mfa, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5))",
        [sha256(code).toString("hex"), u.id, c.org_id, c.idp_mfa, HANDOFF_SECONDS]);
      return { code, userId: u.id as string, joined };
    });
    if ("error" in outcome) return fail(outcome.error!, { email });
    await this.audit.record({ orgId: c.org_id, actorId: outcome.userId, action: "auth.signed_in", target: email, detail: { method: "sso", ...via, providerMfa: c.idp_mfa }, ip: clientIp(req) });
    return this.back(res, login.web_origin, `sso=${outcome.code}`);
  }

  spMetadata(orgId: string) {
    if (!this.config.publicApiUrl) throw new NotFoundException({ error: "not_found", message: "Not found." });
    return this.saml.spMetadata(orgId);
  }

  async exchange(code: string, req: Request) {
    const h = await this.db.one("DELETE FROM sso_handoffs WHERE code_hash = $1 AND expires_at > now() RETURNING user_id, org_id, mfa", [sha256(code).toString("hex")]);
    if (!h) throw new BadRequestException({ error: "sso_expired", message: "That sign-in has expired. Sign in again." });
    const token = await this.ids.createSession(h.user_id, "active", { ip: clientIp(req), userAgent: req.headers["user-agent"] ?? null }, "sso");
    await this.db.query("UPDATE sessions SET sso_org_id = $2, sso_mfa = $3 WHERE token_hash = $1", [sha256(token), h.org_id, h.mfa]);
    return { token, orgId: h.org_id };
  }
}

const uuid = new ParseUUIDPipe();
const SaveBody = z.object({
  protocol: z.enum(["oidc", "saml"]).default("oidc"),
  // OpenID Connect
  issuer: z.string().trim().min(8).max(300).optional(),
  clientId: z.string().trim().max(300).optional(),
  clientSecret: z.string().trim().min(1).max(500).optional(),
  // SAML: the provider's metadata address, or its metadata XML, or its details typed in.
  metadataUrl: z.string().trim().max(1000).optional(),
  metadataXml: z.string().max(1_000_000).optional(),
  entityId: z.string().trim().max(500).optional(),
  ssoUrl: z.string().trim().max(1000).optional(),
  certificate: z.string().max(20_000).optional(),
  domains: z.array(z.string().trim().toLowerCase().min(3).max(253)).min(1, "Choose at least one verified domain.").max(50),
  enabled: z.boolean(),
  enforce: z.boolean().default(false),
  idpMfa: z.boolean().default(false),
  joinRole: z.enum(["member", "developer", "billing"]).nullable().default(null),
  test: z.boolean().optional(),
});
const StartBody = z.object({ email: z.email().max(254) });
const ExchangeBody = z.object({ code: z.string().min(10).max(200) });

@Controller()
export class SsoController {
  constructor(private s: SsoService) {}
  @Get("orgs/:org/sso") get(@CurrentUser() u: AuthUser, @Param("org", uuid) org: string) { return this.s.get(u, org); }
  @Put("orgs/:org/sso") save(@CurrentUser() u: AuthUser, @Param("org", uuid) org: string, @Body(new Zod(SaveBody)) b: z.infer<typeof SaveBody>, @Req() r: Request) { return this.s.save(u, org, b, clientIp(r)); }
  @Delete("orgs/:org/sso") remove(@CurrentUser() u: AuthUser, @Param("org", uuid) org: string, @Req() r: Request) { return this.s.remove(u, org, clientIp(r)); }
  @Public() @Post("auth/sso/start") @HttpCode(200) start(@Body(new Zod(StartBody)) b: z.infer<typeof StartBody>, @Req() r: Request) { return this.s.start(b.email, r); }
  @Public() @Get("auth/sso/callback") callback(@Req() r: Request, @Res() res: Response, @Query() _q: unknown) { return this.s.callback(r, res); }
  @Public() @Post("auth/saml/:org/acs") acs(@Param("org", uuid) org: string, @Req() r: Request, @Res() res: Response) { return this.s.acs(org, r, res); }
  @Public() @Get("auth/saml/:org/metadata") @Header("content-type", "application/samlmetadata+xml") metadata(@Param("org", uuid) org: string) { return this.s.spMetadata(org); }
  @Public() @Post("auth/sso/exchange") @HttpCode(200) exchange(@Body(new Zod(ExchangeBody)) b: z.infer<typeof ExchangeBody>, @Req() r: Request) { return this.s.exchange(b.code, r); }
}
