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
        RETURNING w.id, w.module_id, w.event, w.payload, w.attempts, md.webhook_url, md.webhook_secret_enc`, [batch])).rows;
      for (const r of rows) await this.deliver(r);
      return rows.length;
    } finally {
      this.running = false;
    }
  }

  private async deliver(r: { id: string; module_id: string; event: string; payload: unknown; attempts: number; webhook_url: string | null; webhook_secret_enc: string | null }) {
    const done = (status: "delivered" | "failed" | "pending", resp: string, retryMin?: number) => this.db.query(
      `UPDATE webhook_deliveries SET status = $2, last_response = $3, claimed_until = NULL, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1`,
      [r.id, status, resp.slice(0, 500), retryMin ?? 0]);
    if (!r.webhook_url || !r.webhook_secret_enc) return done("failed", "No webhook configured");
    const body = JSON.stringify({ id: String(r.id), ...(r.payload as object) });
    let resp: string, ok = false;
    try {
      await this.assertSafeUrl(r.webhook_url);
      const secret = open(this.config.secretKey, r.webhook_secret_enc, `webhook:${r.module_id}`);
      const res = await fetch(r.webhook_url, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/json", "user-agent": "SampMail-Webhooks/1", "sampmail-event": r.event, "sampmail-delivery": String(r.id), "sampmail-signature": sign(secret, body) },
        body,
      });
      ok = res.status >= 200 && res.status < 300;
      resp = `HTTP ${res.status}`;
    } catch (e) {
      resp = (e as Error).message;
    }
    if (ok) return done("delivered", resp);
    const wait = RETRY_MINUTES[r.attempts - 1];
    return wait === undefined ? done("failed", `Gave up after ${r.attempts} attempts: ${resp}`) : done("pending", resp, wait);
  }

  async deliveries(moduleId: string) {
    return (await this.db.query("SELECT id::text, event, message_id, status, attempts, last_response, created_at FROM webhook_deliveries WHERE module_id = $1 ORDER BY id DESC LIMIT 100", [moduleId])).rows;
  }
}
