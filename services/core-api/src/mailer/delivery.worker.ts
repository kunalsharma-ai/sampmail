import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import nodemailer, { type Transporter } from "nodemailer";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { open } from "../crypto/secretbox.js";

import { RETRY_MINUTES } from "./retry.js";
import { WebhookService, type HookEvent } from "./webhooks.js";
export { RETRY_MINUTES };

interface Claimed { id: string; org_id: string; to_email: string; subject: string; html: string; text_body: string; attempts: number; expires_at: Date | null; unsubscribe_url: string | null;
  thread_headers: { messageId: string; inReplyTo: string | null; references: string[]; cc: string[] } | null;
  from_email: string; from_name: string; domain: string; dkim_selector: string; dkim_private_enc: string }

/**
 * Hands queued messages to the SMTP relay (the hosting team's Postfix), DKIM-signed with the domain's key.
 * "accepted" means the relay took the message; final delivery is reported later by the relay's bounce handling.
 */
@Injectable()
export class DeliveryWorker implements OnModuleDestroy {
  private log = new Logger("DeliveryWorker");
  private transport: Transporter | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private db: Db, @Inject(CONFIG) private config: Config, private hooks: WebhookService) {
    const r = config.relay;
    if (r) this.transport = nodemailer.createTransport({
      host: r.host, port: r.port, secure: r.port === 465, requireTLS: r.tls === "require", ignoreTLS: r.tls === "none",
      auth: r.user ? { user: r.user, pass: r.pass } : undefined, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000,
    });
  }

  get configured() { return this.transport !== null; }

  start(intervalMs = 2000) {
    if (!this.transport) { this.log.warn("SMTP_RELAY_HOST is not set: messages stay queued until a relay is configured."); return; }
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs);
  }

  onModuleDestroy() { if (this.timer) clearInterval(this.timer); this.transport?.close(); }

  /** Enhanced-privacy modules: once a message is finished, its body isn't kept. */
  private async redact(id: string) {
    await this.db.query("UPDATE messages SET html = '', text_body = '' WHERE id = $1 AND EXISTS (SELECT 1 FROM mail_modules md WHERE md.id = messages.module_id AND md.redact_bodies)", [id]);
  }

  private async event(id: string, type: string, detail: string, hook?: HookEvent, data: Record<string, unknown> = {}) {
    await this.db.query("INSERT INTO message_events (message_id, type, detail) VALUES ($1,$2,$3)", [id, type, detail]);
    if (hook) await this.hooks.enqueue(this.db.pool, id, hook, { detail, ...data });
  }

  /** Processes one batch. Returns how many messages were handled. Safe to run on several workers at once. */
  async tick(batch = 20): Promise<number> {
    if (!this.transport || this.running) return 0;
    this.running = true;
    try {
      const rows = (await this.db.query<Claimed>(
        `UPDATE messages SET status = 'sending', attempts = attempts + 1, claimed_until = now() + interval '2 minutes'
          WHERE id IN (
            SELECT x.id FROM messages x LEFT JOIN mail_modules md ON md.id = x.module_id
             WHERE (md.id IS NULL OR md.paused_at IS NULL) AND x.next_attempt_at <= now()
               -- Held while the platform team has the organisation suspended.
               AND NOT EXISTS (SELECT 1 FROM organisations so WHERE so.id = x.org_id AND so.suspended_at IS NOT NULL)
               AND (x.status IN ('queued', 'deferred') OR (x.status = 'sending' AND x.claimed_until < now()))
             ORDER BY x.next_attempt_at LIMIT $1 FOR UPDATE OF x SKIP LOCKED)
          RETURNING id`, [batch])).rows;
      for (const { id } of rows) await this.deliver(id);
      return rows.length;
    } finally {
      this.running = false;
    }
  }

  private async deliver(id: string) {
    const m = (await this.db.query<Claimed>(
      `SELECT x.id, x.org_id, x.to_email, x.subject, x.html, x.text_body, x.attempts, x.expires_at, x.unsubscribe_url, x.thread_headers,
              coalesce(md.from_email, si.address::text) AS from_email, coalesce(md.from_name, si.name) AS from_name, d.name AS domain, d.dkim_selector, d.dkim_private_enc
         FROM messages x LEFT JOIN mail_modules md ON md.id = x.module_id LEFT JOIN shared_inboxes si ON si.id = x.shared_inbox_id
         JOIN domains d ON d.id = coalesce(md.domain_id, si.domain_id) WHERE x.id = $1`, [id])).rows[0];
    const th = m.thread_headers;

    if (m.expires_at && m.expires_at.getTime() <= Date.now()) {
      await this.db.query("UPDATE messages SET status = 'expired', claimed_until = NULL WHERE id = $1", [id]);
      await this.event(id, "expired", "Not sent: it expired before it could be handed over. Sending an out-of-date code would only confuse the recipient.", "message.expired");
      await this.redact(id);
      return;
    }

    try {
      const info = await this.transport!.sendMail({
        from: { name: m.from_name, address: m.from_email }, to: m.to_email, subject: m.subject, html: m.html, text: m.text_body,
        // Shared inbox replies: our own Message-ID and the thread's, so mail apps keep the conversation together.
        ...(th ? { messageId: `<${th.messageId}>`, ...(th.inReplyTo ? { inReplyTo: `<${th.inReplyTo}>` } : {}), ...(th.references.length ? { references: th.references.map((r) => `<${r}>`) } : {}), ...(th.cc.length ? { cc: th.cc } : {}) } : {}),
        headers: {
          "X-SampMail-Message-Id": m.id,
          // Campaign mail: one-click unsubscribe (RFC 8058), which Gmail and Yahoo require for bulk senders.
          ...(m.unsubscribe_url ? { "List-Unsubscribe": `<${m.unsubscribe_url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {}),
        },
        // Per-message return address, so a later bounce report identifies exactly this message.
        ...(this.config.bounceDomain ? { envelope: { from: `bounces+${m.id}@${this.config.bounceDomain}`, to: [m.to_email, ...(th?.cc ?? [])] } } : {}),
        dkim: { domainName: m.domain, keySelector: m.dkim_selector, privateKey: open(this.config.secretKey, m.dkim_private_enc, `dkim:${m.domain}`) },
      });
      await this.db.query("UPDATE messages SET status = 'accepted', relay_response = $2, claimed_until = NULL WHERE id = $1", [id, info.response]);
      await this.event(id, "accepted", `Accepted by the relay: ${info.response}`, "message.accepted");
      await this.redact(id);
    } catch (e) {
      const err = e as { responseCode?: number; response?: string; message: string };
      const detail = err.response ?? err.message;
      const permanent = typeof err.responseCode === "number" && err.responseCode >= 500;
      if (permanent) {
        await this.db.query("UPDATE messages SET status = 'failed', relay_response = $2, claimed_until = NULL WHERE id = $1", [id, detail]);
        await this.redact(id);
        await this.event(id, "failed", `Rejected permanently: ${detail}`, "message.failed");
        if (/\b5\.1\.1\b|user unknown|no such user/i.test(detail)) {
          await this.db.query("INSERT INTO suppressions (org_id, email, reason) VALUES ($1,$2,'hard_bounce') ON CONFLICT DO NOTHING", [m.org_id, m.to_email]);
          await this.event(id, "suppressed", "The address doesn't exist, so it was added to the suppression list.");
        }
        return;
      }
      const wait = RETRY_MINUTES[m.attempts - 1];
      if (wait === undefined) {
        await this.db.query("UPDATE messages SET status = 'failed', relay_response = $2, claimed_until = NULL WHERE id = $1", [id, detail]);
        await this.event(id, "failed", `Gave up after ${m.attempts} attempts. Last error: ${detail}`, "message.failed");
        await this.redact(id);
        return;
      }
      await this.db.query("UPDATE messages SET status = 'deferred', relay_response = $2, claimed_until = NULL, next_attempt_at = now() + make_interval(mins => $3) WHERE id = $1", [id, detail, wait]);
      await this.event(id, "deferred", `Temporary problem (${detail}). Retrying in ${wait} minute${wait === 1 ? "" : "s"}.`, "message.deferred", { retryInMinutes: wait });
    }
  }
}
