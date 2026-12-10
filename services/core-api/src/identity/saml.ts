import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { randomBytes, X509Certificate } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { DOMParser } from "@xmldom/xmldom";
import { SAML, SamlStatusError, ValidateInResponseTo, generateServiceProviderMetadata, type CacheProvider, type Profile } from "@node-saml/node-saml";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { isPrivateAddress } from "../mailer/webhooks.js";

/**
 * SAML 2.0 for single sign-on, next to OpenID Connect (sso.ts): for organisations whose identity provider is set up
 * for SAML (Microsoft Entra ID, Okta, Google Workspace, ADFS, OneLogin, JumpCloud, Keycloak…).
 *
 * SampMail is the service provider, one per organisation: its entity ID and sign-in return address (ACS) carry the
 * organisation's id. Only SP-initiated sign-in: SampMail sends an AuthnRequest (HTTP-Redirect binding) and accepts
 * one answer to it, posted back (HTTP-POST binding). The answer must:
 *  - be signed by one of the organisation's provider certificates (the whole Response, or its single Assertion;
 *    signature checks, wrapping attacks and canonicalisation are handled by node-saml and xml-crypto),
 *  - come from the provider's entity ID (Issuer), for this organisation's SampMail (Audience),
 *  - answer a request SampMail made in the last 10 minutes (InResponseTo, used once), and
 *  - hold an assertion that is in date (60 seconds clock skew) and hasn't been used before.
 * Anything else is refused. Unsolicited (IdP-initiated) answers are refused, since nothing ties them to a browser.
 */

export const REQUEST_MINUTES = 10;
const CLOCK_SKEW_MS = 60_000;
const METADATA_MAX_BYTES = 1_000_000;
const MD = "urn:oasis:names:tc:SAML:2.0:metadata";
const DS = "http://www.w3.org/2000/09/xmldsig#";
const REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";

export interface SamlIdp { entityId: string; ssoUrl: string; certs: string[] }
export interface CertInfo { subject: string; notAfter: string; fingerprint: string; expired: boolean; expiresSoon: boolean }

const bad = (field: string, problem: string, message = "Check your identity provider's SAML details.") =>
  new BadRequestException({ error: "invalid_request", message, fields: [{ field, problem }] });

/** A certificate as PEM, from PEM or bare base64 (as metadata and most admin screens show it). Throws when it isn't one. */
export function toPem(raw: string): string {
  const b64 = raw.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new Error("not base64");
  const pem = `-----BEGIN CERTIFICATE-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
  new X509Certificate(pem);
  return pem;
}

export function certInfo(pem: string): CertInfo {
  const c = new X509Certificate(pem);
  const notAfter = new Date(c.validTo);
  const left = notAfter.getTime() - Date.now();
  return { subject: c.subject.replace(/\n/g, ", "), notAfter: notAfter.toISOString(), fingerprint: c.fingerprint256, expired: left < 0, expiresSoon: left >= 0 && left < 30 * 86_400_000 };
}

/** Reads the provider's entity ID, HTTP-Redirect sign-in address and signing certificates from its metadata XML. */
export function parseIdpMetadata(xml: string): SamlIdp {
  if (xml.length > METADATA_MAX_BYTES) throw bad("metadataXml", "That metadata is too big. Paste your provider's SAML metadata (federation metadata) XML.");
  if (/<!DOCTYPE/i.test(xml)) throw bad("metadataXml", "Metadata with a DOCTYPE isn't accepted.");
  let doc: Document;
  const errors: string[] = [];
  try {
    doc = new DOMParser({ onError: (level: string, msg: string) => { if (level !== "warning") errors.push(msg); } } as never).parseFromString(xml, "text/xml") as unknown as Document;
  } catch { throw bad("metadataXml", "That isn't valid XML. Paste the whole metadata file from your provider."); }
  if (errors.length || !doc?.documentElement) throw bad("metadataXml", "That isn't valid XML. Paste the whole metadata file from your provider.");
  const idps = Array.from(doc.getElementsByTagNameNS(MD, "IDPSSODescriptor"));
  if (idps.length !== 1) throw bad("metadataXml", idps.length ? "This metadata describes more than one identity provider. Use your own provider's metadata." : "No identity provider (IDPSSODescriptor) in this metadata. Use your provider's SAML metadata, not SampMail's.");
  const idp = idps[0];
  const entity = idp.parentNode as Element | null;
  const entityId = entity?.localName === "EntityDescriptor" ? entity.getAttribute("entityID") ?? "" : "";
  if (!entityId) throw bad("metadataXml", "The metadata has no entityID.");
  const sso = Array.from(idp.getElementsByTagNameNS(MD, "SingleSignOnService")).find((e) => e.getAttribute("Binding") === REDIRECT)?.getAttribute("Location") ?? "";
  if (!sso) throw bad("metadataXml", "The provider doesn't offer sign-in with the HTTP-Redirect binding, which SampMail uses. Turn it on in your provider.");
  const certs: string[] = [];
  for (const kd of Array.from(idp.getElementsByTagNameNS(MD, "KeyDescriptor"))) {
    const use = kd.getAttribute("use");
    if (use && use !== "signing") continue;
    for (const c of Array.from(kd.getElementsByTagNameNS(DS, "X509Certificate"))) {
      try { const pem = toPem(c.textContent ?? ""); if (!certs.includes(pem)) certs.push(pem); } catch { /* skipped below if none is usable */ }
    }
  }
  if (!certs.length) throw bad("metadataXml", "The metadata has no signing certificate.");
  return { entityId, ssoUrl: sso, certs };
}

/** Stores SAML requests and used assertion IDs in PostgreSQL, so any API server can take the provider's answer. */
class DbCache implements CacheProvider {
  /** The request this answer turned out to belong to, once node-saml has checked InResponseTo. */
  answered: { request_id: string; web_origin: string; login_hint: string | null } | null = null;
  constructor(private db: Db, private orgId: string) {}
  // Requests are stored by SamlService.authorizeUrl with the sign-in details; node-saml's own save is only a check.
  async saveAsync(key: string, value: string) { return { value, createdAt: Date.now(), key } as never; }
  async getAsync(key: string) {
    // node-saml expects the instant the request was made.
    const r = await this.db.one("SELECT created_at FROM saml_requests WHERE request_id = $1 AND org_id = $2 AND expires_at > now()", [key, this.orgId]);
    return r ? new Date(r.created_at).toISOString() : null;
  }
  async consumeAsync(key: string) {
    const r = await this.db.one("DELETE FROM saml_requests WHERE request_id = $1 AND org_id = $2 AND expires_at > now() RETURNING request_id, web_origin, login_hint, created_at", [key, this.orgId]);
    if (!r) return null;
    this.answered = { request_id: r.request_id, web_origin: r.web_origin, login_hint: r.login_hint };
    return new Date(r.created_at).toISOString();
  }
  async removeAsync(key: string | null) { return key ? this.consumeAsync(key) : null; }
  async saveIfAbsentAsync(key: string, _value: string, expiresAtMs: number) {
    const r = await this.db.one("INSERT INTO saml_seen_assertions (org_id, assertion_id, expires_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1", [this.orgId, key.slice(0, 500), new Date(expiresAtMs)]);
    return !!r;
  }
}

const ATTR = {
  email: ["email", "mail", "emailaddress", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress", "urn:oid:0.9.2342.19200300.100.1.3", "Email", "EmailAddress", "User.email"],
  name: ["displayName", "displayname", "http://schemas.microsoft.com/identity/claims/displayname", "name", "urn:oid:2.16.840.1.113730.3.1.241", "cn", "urn:oid:2.5.4.3", "fullName"],
  given: ["givenName", "firstName", "first_name", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname", "urn:oid:2.5.4.42"],
  family: ["sn", "surname", "lastName", "last_name", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname", "urn:oid:2.5.4.4"],
  upn: ["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn", "upn", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name"],
};
const first = (p: Profile, keys: string[]) => {
  for (const k of keys) {
    const v = p[k];
    const s = Array.isArray(v) ? v[0] : v;
    if (typeof s === "string" && s.trim()) return s.trim();
  }
  return "";
};

/** Who the provider says signed in: an email (from the usual attributes, else the NameID when it's an address) and a name. */
export function personFrom(p: Profile): { email: string; name: string } {
  const isMail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  const candidates = [first(p, ATTR.email), p.nameID ?? "", first(p, ATTR.upn)].map((s) => s.trim());
  const email = (candidates.find(isMail) ?? "").toLowerCase();
  const name = first(p, ATTR.name) || [first(p, ATTR.given), first(p, ATTR.family)].filter(Boolean).join(" ");
  return { email, name: name || email.split("@")[0] };
}

@Injectable()
export class SamlService {
  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  /** This organisation's service provider addresses. The entity ID is the metadata address, as providers expect. */
  sp(orgId: string) {
    const base = `${this.config.publicApiUrl}/v1/auth/saml/${orgId}`;
    return { entityId: `${base}/metadata`, acsUrl: `${base}/acs`, metadataUrl: `${base}/metadata` };
  }

  spMetadata(orgId: string) {
    const sp = this.sp(orgId);
    return generateServiceProviderMetadata({ issuer: sp.entityId, callbackUrl: sp.acsUrl, identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress", wantAssertionsSigned: true });
  }

  /** Fetches the provider's metadata from its address: https only, public addresses only, 1 MB at most, 10 seconds. */
  async fetchMetadata(raw: string): Promise<SamlIdp> {
    let u: URL;
    try { u = new URL(raw); } catch { throw bad("metadataUrl", "Enter the full metadata address, starting with https://."); }
    const insecureOk = !!this.config.ssoAllowHttp;
    if (u.protocol !== "https:" && !(insecureOk && u.protocol === "http:")) throw bad("metadataUrl", "The metadata address must use https.");
    if (u.username || u.password) throw bad("metadataUrl", "Leave the username and password out of the address.");
    if (!insecureOk) {
      const host = u.hostname.replace(/^\[|\]$/g, "");
      const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
      if (!addrs.length) throw bad("metadataUrl", `Couldn't find ${host} in DNS.`);
      if (addrs.some(isPrivateAddress)) throw bad("metadataUrl", "The metadata address can't be on a private or internal network. Paste the metadata XML instead.");
    }
    let text: string;
    try {
      const res = await fetch(u, { signal: AbortSignal.timeout(10_000), redirect: "error", headers: { accept: "application/samlmetadata+xml, application/xml, text/xml" } });
      if (!res.ok) throw new Error(`it answered ${res.status}`);
      if (Number(res.headers.get("content-length") ?? 0) > METADATA_MAX_BYTES) throw new Error("the file is too big");
      text = await res.text();
    } catch (e) {
      throw new BadRequestException({ error: "sso_provider", message: `SampMail couldn't read your provider's SAML metadata at ${u.href}: ${(e as Error).message}. Check the address, or paste the metadata XML instead.` });
    }
    try { return parseIdpMetadata(text); } catch (e) {
      if (e instanceof BadRequestException) {
        const r = e.getResponse() as { fields: { problem: string }[] };
        throw bad("metadataUrl", r.fields[0].problem);
      }
      throw e;
    }
  }

  private client(orgId: string, idp: SamlIdp, cache: CacheProvider, requestId?: string) {
    const sp = this.sp(orgId);
    return new SAML({
      entryPoint: idp.ssoUrl,
      issuer: sp.entityId,
      callbackUrl: sp.acsUrl,
      audience: sp.entityId,
      idpIssuer: idp.entityId,
      idpCert: idp.certs,
      // Either the Response or its Assertion must be signed by the provider; providers differ in which they sign.
      wantAuthnResponseSigned: false,
      wantAssertionsSigned: false,
      validateInResponseTo: ValidateInResponseTo.always,
      requestIdExpirationPeriodMs: REQUEST_MINUTES * 60_000,
      rejectReplayedAssertions: true,
      acceptedClockSkewMs: CLOCK_SKEW_MS,
      cacheProvider: cache,
      // "unspecified" is accepted by every provider; asking for emailAddress breaks some Okta and ADFS set-ups.
      identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified",
      // Don't ask for password sign-in specifically: that would turn away people using MFA, passkeys or Windows sign-in.
      disableRequestedAuthnContext: true,
      signatureAlgorithm: "sha256",
      ...(requestId ? { generateUniqueId: () => requestId } : {}),
    });
  }

  /** Starts a sign-in: stores the request (so its answer can be checked and used once) and returns the provider's address. */
  async authorizeUrl(orgId: string, idp: SamlIdp, webOrigin: string, loginHint: string) {
    await this.db.query("DELETE FROM saml_requests WHERE expires_at < now()");
    await this.db.query("DELETE FROM saml_seen_assertions WHERE expires_at < now()");
    // AuthnRequest IDs must start with a letter or underscore (xs:ID).
    const id = `_sm${randomBytes(20).toString("hex")}`;
    await this.db.query("INSERT INTO saml_requests (request_id, org_id, web_origin, login_hint, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(mins => $5))",
      [id, orgId, webOrigin, loginHint.toLowerCase(), REQUEST_MINUTES]);
    const url = new URL(await this.client(orgId, idp, new DbCache(this.db, orgId), id).getAuthorizeUrlAsync("", undefined, {}));
    // Microsoft Entra ID and others fill the sign-in box from login_hint; the rest ignore it.
    url.searchParams.set("login_hint", loginHint);
    return url.href;
  }

  /**
   * Checks the provider's posted answer. Returns who signed in and the request it answered, or why it was refused
   * (`request` is set whenever the answer named one of this organisation's open requests, so the browser can be sent back).
   */
  async validate(orgId: string, idp: SamlIdp, body: Record<string, string>): Promise<
    { ok: true; email: string; name: string; nameId: string; request: NonNullable<DbCache["answered"]> } |
    { ok: false; reason: "denied" | "provider"; message: string; request: DbCache["answered"] }> {
    const cache = new DbCache(this.db, orgId);
    try {
      const { profile } = await this.client(orgId, idp, cache).validatePostResponseAsync({ SAMLResponse: body.SAMLResponse });
      if (!profile || !cache.answered) return { ok: false, reason: "provider", message: "no assertion", request: cache.answered };
      const who = personFrom(profile);
      return { ok: true, ...who, nameId: profile.nameID, request: cache.answered };
    } catch (e) {
      const message = (e as Error).message ?? String(e);
      // The provider said no (the person cancelled, or isn't assigned to the app): a status, not a forgery.
      const denied = e instanceof SamlStatusError;
      if (!cache.answered) cache.answered = await this.requestNamedIn(orgId, body.SAMLResponse);
      return { ok: false, reason: denied ? "denied" : "provider", message: message.slice(0, 200), request: cache.answered };
    }
  }

  /**
   * For refused answers: the open request it claims to answer, so the person goes back to the page they came from.
   * Unverified, so it's only used to pick where to send the browser (always one of SampMail's own web addresses), and
   * the request is used up so it can't be answered again.
   */
  private async requestNamedIn(orgId: string, samlResponse: string | undefined) {
    if (!samlResponse || samlResponse.length > 2_000_000) return null;
    const xml = Buffer.from(samlResponse, "base64").toString("utf8");
    const m = /<(?:\w+:)?Response\b[^>]*\bInResponseTo="([^"]{1,200})"/.exec(xml);
    if (!m) return null;
    return (await this.db.one("DELETE FROM saml_requests WHERE request_id = $1 AND org_id = $2 RETURNING request_id, web_origin, login_hint", [m[1], orgId])) as DbCache["answered"] ?? null;
  }
}
