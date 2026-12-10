/**
 * SampMail Core client for Sampledge products.
 *
 *   import { SampMail } from "@sampmail/node";
 *   const mail = new SampMail({ apiUrl: process.env.SAMPMAIL_API_URL!, apiKey: process.env.SAMPMAIL_API_KEY! });
 *   await mail.send({ to: "anita@example.com", template: "verify-email", vars: { name: "Anita", code: "482913", minutes: "10" } });
 *
 * No dependencies; uses the built-in fetch and crypto. Node 18 or newer.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface SampMailOptions {
  /** Core API base URL, such as https://core-api.example.com (without /v1). */
  apiUrl: string;
  /** Module API key, smk_… */
  apiKey: string;
  /** Per-request timeout. Default 8000 ms. */
  timeoutMs?: number;
  /** Extra attempts after a network error or a 5xx answer. Safe because every send carries an idempotency key. Default 2. */
  retries?: number;
  fetch?: typeof fetch;
}

export interface SendInput {
  to: string;
  /** A template stored for the module, such as "verify-email". Use this or content. */
  template?: string;
  /** Ready-made content, for products that build their own HTML. */
  content?: { subject: string; html: string; text?: string };
  vars?: Record<string, string | number>;
  /**
   * Makes retries safe: the same key never sends twice. Defaults to a hash of recipient, template or content
   * and variables, so a double click doesn't send twice while a new code does.
   */
  idempotencyKey?: string;
  /** Seconds after which an unsent message is dropped instead of sent late (codes). OTP templates default to 300. */
  expiresIn?: number;
  /**
   * For bulk mail such as survey invitations: adds a one-click List-Unsubscribe header (RFC 8058). Must be https and accept a POST.
   * A template variable called unsubscribe_url is used automatically when this isn't set.
   */
  unsubscribeUrl?: string;
}

export type MessageStatus = "queued" | "sending" | "deferred" | "accepted" | "failed" | "expired" | "suppressed" | "bounced" | "complained" | "cancelled";
export interface SendResult { id: string; status: MessageStatus; duplicate: boolean }
export interface MessageInfo { id: string; to_email: string; template_slug: string; status: MessageStatus; attempts: number; relay_response: string | null; expires_at: string | null; created_at: string; events: { type: string; detail: string | null; at: string }[] }

export interface WebhookEvent {
  event: "message.accepted" | "message.deferred" | "message.failed" | "message.expired" | "message.suppressed" | "message.bounced" | "message.delayed" | "message.complained";
  message_id: string; to: string; template: string; status: MessageStatus; at: string; data: Record<string, unknown>;
}

export class SampMailError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: { field: string; problem: string }[];
  constructor(status: number, code: string, message: string, fields: { field: string; problem: string }[] = []) {
    super(message);
    this.name = "SampMailError";
    this.status = status; this.code = code; this.fields = fields;
  }
  /**
   * True when the product should use its old email route instead: SampMail couldn't be reached, answered with a
   * server error, the module is paused, or a limit was reached. False for mistakes in the request, which a
   * fallback wouldn't fix, and for a bad key.
   */
  get canFallBack() { return this.status === 0 || this.status >= 500 || this.status === 429; }
}

export function defaultIdempotencyKey(b: Pick<SendInput, "to" | "template" | "content" | "vars">) {
  const vars = Object.fromEntries(Object.entries(b.vars ?? {}).sort(([a], [c]) => (a < c ? -1 : 1)).map(([k, v]) => [k, String(v)]));
  return "auto-" + createHash("sha256").update(JSON.stringify([b.to.toLowerCase(), b.template ?? null, b.content ?? null, vars])).digest("hex").slice(0, 40);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SampMail {
  private base: string;
  private key: string;
  private timeoutMs: number;
  private retries: number;
  private f: typeof fetch;

  constructor(o: SampMailOptions) {
    if (!o.apiUrl) throw new Error("SampMail: apiUrl is required.");
    if (!/^smk_/.test(o.apiKey ?? "")) throw new Error("SampMail: apiKey must be a module API key (smk_…).");
    this.base = o.apiUrl.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1";
    this.key = o.apiKey;
    this.timeoutMs = o.timeoutMs ?? 8000;
    this.retries = o.retries ?? 2;
    this.f = o.fetch ?? fetch;
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let last: SampMailError | null = null;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt) await sleep(250 * 2 ** (attempt - 1));
      let res: Response;
      try {
        res = await this.f(this.base + path, {
          method, signal: AbortSignal.timeout(this.timeoutMs),
          headers: { authorization: `Bearer ${this.key}`, "user-agent": "sampmail-node/1.0", ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        last = new SampMailError(0, "unreachable", `SampMail couldn't be reached: ${(e as Error).message}`);
        continue;
      }
      const text = await res.text();
      let data: any = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* not JSON, e.g. a proxy error page */ }
      if (res.ok) return data as T;
      last = new SampMailError(res.status, data?.error ?? "http_" + res.status, data?.message ?? `SampMail answered ${res.status}.`, data?.fields ?? []);
      // Only server errors are worth repeating; a paused module (503) stays paused for a while.
      if (res.status < 500 || last.code === "module_paused") break;
    }
    throw last!;
  }

  /** Queues one email. Resolves once SampMail has stored it ("queued"), or "suppressed" when the address can't receive mail. */
  send(b: SendInput): Promise<SendResult> {
    if (!!b.template === !!b.content) throw new Error("SampMail: pass either template or content.");
    const vars = Object.fromEntries(Object.entries(b.vars ?? {}).map(([k, v]) => [k, String(v)]));
    return this.request("POST", "/send", {
      to: b.to, ...(b.template ? { template: b.template } : { content: b.content }), vars,
      idempotency_key: b.idempotencyKey ?? defaultIdempotencyKey(b), ...(b.expiresIn ? { expires_in: b.expiresIn } : {}), ...(b.unsubscribeUrl ? { unsubscribe_url: b.unsubscribeUrl } : {}),
    });
  }

  /** A message's status and timeline. */
  status(id: string): Promise<MessageInfo> {
    return this.request("GET", `/messages/${encodeURIComponent(id)}`);
  }

  /**
   * Sends through SampMail, or through `fallback` when SampMail can't take the message right now (see
   * SampMailError.canFallBack). A suppressed address is not a failure: it returns without falling back.
   */
  async sendOrFallBack<T>(b: SendInput, fallback: (err: SampMailError) => Promise<T>): Promise<{ via: "sampmail"; result: SendResult } | { via: "fallback"; result: T; error: SampMailError }> {
    try {
      return { via: "sampmail", result: await this.send(b) };
    } catch (e) {
      if (e instanceof SampMailError && e.canFallBack) return { via: "fallback", result: await fallback(e), error: e };
      throw e;
    }
  }
}

/**
 * Checks a webhook request from SampMail and returns its event. Pass the raw request body exactly as received
 * (not re-serialised JSON) and the SampMail-Signature header. Throws when the signature is wrong or older than
 * `toleranceSec` (default 5 minutes).
 */
export function verifyWebhook(secret: string, rawBody: string | Buffer, signatureHeader: string | undefined | null, toleranceSec = 300, now = Date.now()): WebhookEvent {
  const parts = Object.fromEntries((signatureHeader ?? "").split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t), v1 = parts.v1 ?? "";
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/.test(v1)) throw new Error("SampMail webhook: missing or malformed SampMail-Signature header.");
  if (Math.abs(now / 1000 - t) > toleranceSec) throw new Error("SampMail webhook: signature is too old (or the clock is wrong).");
  const body = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
  const want = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  if (!timingSafeEqual(want, Buffer.from(v1, "hex"))) throw new Error("SampMail webhook: signature doesn't match.");
  return JSON.parse(body) as WebhookEvent;
}
