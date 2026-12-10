import { BadRequestException, Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Db, type Queryable } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { open, seal } from "../crypto/secretbox.js";
import { RETRY_MINUTES } from "./retry.js";
import { heartbeat } from "../common/metrics.js";

export type HookEvent = "message.accepted" | "message.deferred" | "message.failed" | "message.expired" | "message.suppressed"
  | "message.bounced" | "message.delayed" | "message.complained";

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses (IPv4 and IPv6). */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7));
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb") || v.startsWith("ff");
}

/** Signature header: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">. Receivers should reject t older than 5 minutes. */
export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

@Injectable()
export class WebhookService implements OnModuleDestroy {
  private log = new Logger("Webhooks");
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  /** Rejects URLs that could reach internal systems (SSRF). Checked when saved and again before every request. */
  async assertSafeUrl(raw: string): Promise<URL> {
    let u: URL;
    try { u = new URL(raw); } catch { throw new BadRequestException({ error: "invalid_url", message: "Enter a full URL starting with https://." }); }
    if (u.username || u.password) throw new BadRequestException({ error: "invalid_url", message: "Don't put a username or password in the URL. Requests are signed instead." });
    if (this.config.allowPrivateWebhooks) {
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new BadRequestException({ error: "invalid_url", message: "Use an https:// URL." });
      return u;
    }
    if (u.protocol !== "https:") throw new BadRequestException({ error: "invalid_url", message: "Webhooks must use https://." });
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
    if (addrs.length === 0) throw new BadRequestException({ error: "invalid_url", message: `Couldn't find ${host} in DNS.` });
    if (addrs.some(isPrivateAddress)) throw new BadRequestException({ error: "invalid_url", message: "Webhooks can't point at private or internal network addresses." });
    return u;
  }

  async configure(moduleId: string, url: string): Promise<string> {
    await this.assertSafeUrl(url);
    const secret = `whsec_${randomBytes(24).toString("base64url")}`;
    await this.db.query("UPDATE mail_modules SET webhook_url = $2, webhook_secret_enc = $3 WHERE id = $1", [moduleId, url, seal(this.config.secretKey, secret, `webhook:${moduleId}`)]);
    return secret;
  }

  async remove(moduleId: string) {
    await this.db.query("UPDATE mail_modules SET webhook_url = NULL, webhook_secret_enc = NULL WHERE id = $1", [moduleId]);
    await this.db.query("UPDATE webhook_deliveries SET status = 'failed', last_response = 'Webhook removed' WHERE module_id = $1 AND status = 'pending'", [moduleId]);
  }

  /** Queues an event for the module's webhook, if it has one. Runs inside the caller's transaction when given one. */
  async enqueue(q: Queryable, messageId: string, event: HookEvent, data: Record<string, unknown> = {}) {
    await q.query(
      `INSERT INTO webhook_deliveries (module_id, message_id, event, payload)
       SELECT m.module_id, m.id, $2::text, jsonb_build_object('event', $2::text, 'message_id', m.id, 'to', m.to_email, 'template', m.template_slug, 'status', m.status, 'at', now(), 'data', $3::jsonb)
         FROM messages m JOIN mail_modules md ON md.id = m.module_id
        WHERE m.id = $1 AND md.webhook_url IS NOT NULL`, [messageId, event, JSON.stringify(data)]);
  }

  /** Webhook calls about a simulated message (sandbox key): same shape as real ones, marked "sandbox": true. */
  async enqueueSandbox(q: Queryable, sandboxId: string, event: HookEvent, data: Record<string, unknown> = {}) {
    await q.query(
      `INSERT INTO webhook_deliveries (module_id, sandbox_message_id, event, payload)
       SELECT m.module_id, m.id, $2::text, jsonb_build_object('event', $2::text, 'message_id', m.id, 'to', m.to_email, 'template', m.template_slug, 'status', m.status, 'at', now(), 'sandbox', true, 'data', $3::jsonb)
         FROM sandbox_messages m JOIN mail_modules md ON md.id = m.module_id
        WHERE m.id = $1 AND md.webhook_url IS NOT NULL`, [sandboxId, event, JSON.stringify(data)]);
  }

  start(intervalMs = 2000) {
    this.timer = setInterval(() => void this.tick().then(() => heartbeat("webhooks"), (e) => { heartbeat("webhooks", false); this.log.error(e); }), intervalMs);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** Sends due webhook requests. Returns how many were attempted. */
  async tick(batch = 50): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const rows = (await this.db.query(
        `UPDATE webhook_deliveries w SET attempts = attempts + 1, claimed_until = now() + interval '1 minute'
          FROM mail_modules md
         WHERE w.id IN (SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now() AND (claimed_until IS NULL OR claimed_until < now())
                         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
           AND md.id = w.module_id
        RETURNING w.id, w.module_id, w.event, w.payload, w.attempts, w.replays, md.webhook_url, md.webhook_secret_enc`, [batch])).rows;
      for (const r of rows) await this.deliver(r);
      return rows.length;
    } finally {
      this.running = false;
    }
  }

  private async deliver(r: { id: string; module_id: string; event: string; payload: unknown; attempts: number; replays: number; webhook_url: string | null; webhook_secret_enc: string | null }) {
    const started = Date.now();
    let httpStatus: number | null = null;
    const done = async (status: "delivered" | "failed" | "pending", resp: string, retryMin?: number) => {
      // Every attempt is kept, so the trace view and replay show the whole history, not only the last answer.
      await this.db.query("INSERT INTO webhook_attempts (delivery_id, attempt, http_status, response, ms) VALUES ($1,$2,$3,$4,$5)", [r.id, r.attempts, httpStatus, resp.slice(0, 500), Date.now() - started]);
      await this.db.query(
        `UPDATE webhook_deliveries SET status = $2, last_response = $3, claimed_until = NULL, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1`,
        [r.id, status, resp.slice(0, 500), retryMin ?? 0]);
    };
    if (!r.webhook_url || !r.webhook_secret_enc) return done("failed", "No webhook configured");
    const { replay_base: _base, ...payload } = r.payload as Record<string, unknown>;
    const body = JSON.stringify({ id: String(r.id), ...payload, ...(r.replays ? { replay: r.replays } : {}) });
    let resp: string, ok = false;
    try {
      await this.assertSafeUrl(r.webhook_url);
      const secret = open(this.config.secretKey, r.webhook_secret_enc, `webhook:${r.module_id}`);
      const res = await fetch(r.webhook_url, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/json", "user-agent": "SampMail-Webhooks/1", "sampmail-event": r.event, "sampmail-delivery": String(r.id), "sampmail-signature": sign(secret, body) },
        body,
      });
      httpStatus = res.status;
      ok = res.status >= 200 && res.status < 300;
      resp = `HTTP ${res.status}`;
    } catch (e) {
      resp = (e as Error).message;
    }
    if (ok) return done("delivered", resp);
    // A replay gets one fresh round of retries from where it was restarted.
    const wait = RETRY_MINUTES[r.attempts - 1 - this.replayBase(r)];
    return wait === undefined ? done("failed", `Gave up after ${r.attempts} attempts: ${resp}`) : done("pending", resp, wait);
  }

  /** Attempts made before the latest replay, so a replayed call gets the full retry schedule again. */
  private replayBase(r: { payload: unknown }) { return Number((r.payload as { replay_base?: number }).replay_base ?? 0); }

  async deliveries(moduleId: string, f: { status?: "pending" | "delivered" | "failed"; event?: string; before?: string } = {}) {
    return (await this.db.query(
      `SELECT id::text, event, coalesce(message_id, sandbox_message_id) AS message_id, sandbox_message_id IS NOT NULL AS sandbox, status, attempts, replays, last_response, created_at
         FROM webhook_deliveries WHERE module_id = $1 AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR event = $3) AND ($4::bigint IS NULL OR id < $4)
        ORDER BY id DESC LIMIT 100`, [moduleId, f.status ?? null, f.event ?? null, f.before ?? null])).rows;
  }

  /** Every attempt at one webhook call. */
  async attempts(moduleId: string, deliveryId: string) {
    const d = await this.db.one("SELECT id::text, event, status, attempts, replays, payload, created_at FROM webhook_deliveries WHERE id = $1 AND module_id = $2", [deliveryId, moduleId]);
    if (!d) return null;
    const attempts = (await this.db.query("SELECT attempt, http_status, response, ms, at FROM webhook_attempts WHERE delivery_id = $1 ORDER BY id", [deliveryId])).rows;
    return { ...d, attempts };
  }

  /**
   * Failed-event replay: sends finished webhook calls again, with a fresh round of retries. Either the ids given,
   * or every failed call in a time range (optionally one event type). Returns how many were queued again.
   */
  async replay(moduleId: string, sel: { ids?: string[]; from?: string; to?: string; event?: string; includeDelivered?: boolean }) {
    const r = await this.db.query(
      `UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = now(), claimed_until = NULL, replays = replays + 1,
              payload = payload || jsonb_build_object('replay_base', attempts)
        WHERE module_id = $1 AND status <> 'pending'
          AND ($6::boolean OR $2::bigint[] IS NOT NULL OR status = 'failed')
          AND ($2::bigint[] IS NULL OR id = ANY($2::bigint[]))
          AND ($3::timestamptz IS NULL OR created_at >= $3) AND ($4::timestamptz IS NULL OR created_at < $4)
          AND ($5::text IS NULL OR event = $5)
          AND id IN (SELECT id FROM webhook_deliveries WHERE module_id = $1 ORDER BY id DESC LIMIT 10000)
        RETURNING id`,
      [moduleId, sel.ids?.length ? sel.ids : null, sel.from ?? null, sel.to ?? null, sel.event ?? null, !!sel.includeDelivered]);
    return r.rowCount ?? 0;
  }
}
