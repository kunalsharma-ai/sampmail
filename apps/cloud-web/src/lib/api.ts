/**
 * Client for the SampMail Core API.
 * Live mode is on when the app is built with NEXT_PUBLIC_SAMPMAIL_API_URL; otherwise every screen
 * uses clearly labelled simulated data (the shared preview runs this way).
 */
export const API_URL = (process.env.NEXT_PUBLIC_SAMPMAIL_API_URL ?? "").replace(/\/+$/, "");
export const LIVE = API_URL !== "";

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

export async function api<T = any>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const token = tokenStore.get();
  let res: Response;
  try {
    res = await fetch(`${API_URL}/v1${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "network", "Can't reach SampMail. Check your connection and try again.");
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? "error", data?.message && typeof data.message === "string" ? data.message : "Something went wrong on our side. Try again in a moment.", data?.fields ?? []);
  }
  return data as T;
}

export interface Me { id: string; email: string; name: string; mfaEnabled: boolean; organisations: { id: string; name: string; slug: string; role: string }[] }
export type CheckStatus = "pass" | "warn" | "fail";
export interface DnsCheck { id: "ownership" | "spf" | "dkim" | "dmarc" | "mx"; status: CheckStatus; message: string; found: string[]; fix?: string }
export interface DnsRecord { purpose: DnsCheck["id"]; type: "TXT" | "MX"; host: string; value: string; priority?: number }
export interface Domain { id: string; name: string; verified: boolean; verifiedAt: string | null; createdAt: string; records: DnsRecord[]; lastCheck: DnsCheck[] | null; lastCheckedAt: string | null }
export interface Session { id: string; state: string; user_agent: string | null; ip: string | null; created_at: string; last_seen_at: string; current: boolean }
