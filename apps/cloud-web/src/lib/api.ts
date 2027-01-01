/**
 * Client for the SampMail Core API.
 * Live mode is on when the app is built with NEXT_PUBLIC_SAMPMAIL_API_URL; otherwise every screen
 * uses clearly labelled simulated data (the shared preview runs this way).
 * "same-origin" means the API is on whatever address the app was opened at, so one image works on any address.
 */
import { t } from "./i18n";

const BUILT_FOR = (process.env.NEXT_PUBLIC_SAMPMAIL_API_URL ?? "").replace(/\/+$/, "");
export const LIVE = BUILT_FOR !== "";
export const API_URL = BUILT_FOR !== "same-origin" ? BUILT_FOR : typeof window === "undefined" ? "" : window.location.origin;

const TOKEN_KEY = "sampmail.session";

// The session token lives in sessionStorage, so it ends when the tab closes.
export const tokenStore = {
  get: () => { try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; } },
  set: (t: string | null) => { try { if (t) sessionStorage.setItem(TOKEN_KEY, t); else sessionStorage.removeItem(TOKEN_KEY); } catch { /* storage blocked */ } },
};

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public fields: { field: string; problem: string }[] = []) {
    super(message);
  }
  /** Problem text for one field, for showing beside that input. */
  field(name: string) { return this.fields.find((f) => f.field === name)?.problem; }
}

export async function api<T = any>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const token = tokenStore.get();
  let res: Response;
  try {
    res = await fetch(`${API_URL}/v1${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "network", t("Can't reach SampMail. Check your connection and try again."));
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? "error", data?.message && typeof data.message === "string" ? data.message : t("Something went wrong on our side. Try again in a moment."), data?.fields ?? []);
  }
  return data as T;
}

export interface Me { id: string; email: string; name: string; mfaEnabled: boolean; organisations: { id: string; name: string; slug: string; role: string; roleLabel?: string; permissions?: string[]; managed_by?: string | null; playground?: boolean }[]; platformAdmin?: boolean; platformRole?: string | null; platformPermissions?: string[]; passkeys?: number; recoveryCodesLeft?: number; signedInWith?: "password" | "passkey" | "sso" }

/** Whether the person's role in this organisation includes a permission (see the API's access.service.ts). */
export function can(org: { role: string; permissions?: string[] } | null | undefined, permission: string): boolean {
  if (!org) return false;
  if (org.permissions) return org.permissions.includes(permission);
  return org.role === "owner" || org.role === "admin";
}
export type CheckStatus = "pass" | "warn" | "fail";
export interface DnsCheck { id: "ownership" | "spf" | "dkim" | "dmarc" | "mx" | "mta_sts" | "tls_rpt"; status: CheckStatus; message: string; found: string[]; fix?: string; suggested?: string }
export interface DnsRecord { purpose: DnsCheck["id"]; type: "TXT" | "MX" | "CNAME"; host: string; value: string; priority?: number }
export interface Domain { id: string; name: string; verified: boolean; verifiedAt: string | null; createdAt: string; records: DnsRecord[]; lastCheck: DnsCheck[] | null; lastCheckedAt: string | null; mtaSts?: { mode: "none" | "testing" | "enforce"; id: string; maxAge: number } | null; tlsReports?: boolean }
export interface Session { id: string; state: string; user_agent: string | null; ip: string | null; created_at: string; last_seen_at: string; current: boolean }
export interface MailModule { id: string; slug: string; name: string; from_email: string; from_name: string; hourly_limit: number; daily_limit: number; paused_at: string | null; created_at: string; webhook_url: string | null; sent_24h?: number; waiting?: number; product?: string | null; redact_bodies?: boolean; pool_id?: string | null }
export interface SampledgeProduct {
  id: string; name: string; sends: string; repository: string; enhancedPrivacy: boolean;
  suggested: { slug: string; sender: string; fromName: string; hourlyLimit: number; dailyLimit: number };
  module: { id: string; slug: string; from_email: string; from_name: string; paused_at: string | null; redact_bodies: boolean; webhook_url: string | null; active_keys: number; last_used_at: string | null; sent_24h: number } | null;
  templates: { slug: string; kind: "transactional" | "otp"; purpose: string; subject: string; variables: string[]; state: "current" | "customised" | "missing" }[];
}
export interface SampledgeConnectResult { product: string; module: { id: string; slug: string; from_email: string; redact_bodies: boolean }; installedTemplates: string[]; key: { id: string; key: string; last4: string } | null; webhookSecret: string | null }
export interface ApiKey { id: string; name: string; last4: string; allowed_ips: string[]; created_at: string; last_used_at: string | null; revoked_at: string | null; sandbox?: boolean }
export interface MailTemplate { slug: string; kind: "transactional" | "otp"; subject: string; html: string; text: string; variables: string[]; updated_at: string }
export type MessageStatus = "queued" | "sending" | "deferred" | "accepted" | "failed" | "expired" | "suppressed" | "bounced" | "complained" | "cancelled";
export interface MessageRow { id: string; template_slug: string; to_email: string; subject: string; status: MessageStatus; attempts: number; relay_response: string | null; created_at: string }
export interface MessageDetail extends MessageRow { expires_at: string | null; next_attempt_at: string | null; events: { type: string; detail: string | null; at: string }[] }
export interface WebhookDelivery { id: string; event: string; message_id: string; status: string; attempts: number; last_response: string | null; created_at: string }
export interface Suppression { email: string; reason: string; created_at: string }
/** What mail apps connect to. Incoming mail is always TLS from the start. */
export interface MailHosts { imapHost: string; imapPort: number; smtpHost: string; smtpPort: number; smtpTls: "tls" | "starttls" }
export interface ServerMeta { product: "core" | "cloud"; smtpSubmission: { host: string | null; port: number; starttls: boolean } | null; passwordResetByEmail: boolean; mailboxes: MailHosts | null; webmail: boolean; webmailRules?: boolean; webmailSchedule?: boolean; webmailSnooze?: boolean; webmailAttachmentLimit: number | null; campaigns: boolean; billing?: boolean; ai?: boolean; sso?: boolean; features?: Record<string, boolean> }
let metaPromise: Promise<ServerMeta> | null = null;
/** Public facts about this server (cached for the page's lifetime). */
export const serverMeta = () => (metaPromise ??= api<ServerMeta>("GET", "/meta").catch((e) => { metaPromise = null; throw e; }));
