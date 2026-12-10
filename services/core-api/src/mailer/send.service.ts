import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { Throttle } from "../common/throttle.js";
import { Db } from "../db/db.service.js";
import { sha256 } from "../crypto/tokens.js";
import { cleanSubject, htmlToText, render } from "./render.js";
import { WebhookService } from "./webhooks.js";
import { PlanService } from "../billing/plans.js";

export interface KeyContext { keyId: string; orgId: string; moduleId: string; moduleSlug: string }

const OTP_DEFAULT_EXPIRY = 300;

const MAX_BAD_KEYS_PER_IP = 50;

@Injectable()
export class SendService {
  constructor(private db: Db, private hooks: WebhookService, private plans: PlanService, private throttle: Throttle) {}

  /** Resolves a module API key. Revoked keys and keys used from a non-allowed IP are refused. */
  async authenticate(header: string | undefined, ip: string | null): Promise<KeyContext> {
    const m = /^Bearer (smk_\S+)$/.exec(header ?? "");
    // Someone guessing keys: stop answering their network for a while.
    await this.throttle.check(`key-ip:${ip ?? "unknown"}`, MAX_BAD_KEYS_PER_IP, "Too many invalid API keys from your network. Wait 15 minutes.");
    if (!m) throw new UnauthorizedException({ error: "unauthenticated", message: "Send a module API key as: Authorization: Bearer smk_…" });
    const k = await this.db.one(
      `SELECT k.id, k.org_id, k.module_id, md.slug,
              (cardinality(k.allowed_ips) = 0 OR ($2::inet IS NOT NULL AND $2::inet <<= ANY(k.allowed_ips))) AS ip_ok
         FROM api_keys k JOIN mail_modules md ON md.id = k.module_id
        WHERE k.key_hash = $1 AND k.revoked_at IS NULL`, [sha256(m[1]), ip]);
    if (!k) {
      await this.throttle.hit(`key-ip:${ip ?? "unknown"}`, 15 * 60_000);
      throw new UnauthorizedException({ error: "unauthenticated", message: "This API key isn't valid or has been revoked." });
    }
    if (!k.ip_ok) throw new ForbiddenException({ error: "ip_not_allowed", message: `This key can't be used from ${ip}. Add the address to the key's allowed list.` });
    await this.db.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')", [k.id]);
    return { keyId: k.id, orgId: k.org_id, moduleId: k.module_id, moduleSlug: k.slug };
  }

  async send(ctx: KeyContext, b: { to: string; template?: string; content?: { subject: string; html: string; text?: string }; vars: Record<string, string>; idempotencyKey: string; expiresIn?: number; unsubscribeUrl?: string }, opts: { billed?: boolean } = {}) {
    return this.db.tx(async (c) => {
      // Lock the module row: serialises rate-limit counting and sees a pause immediately.
      const mod = (await c.query("SELECT id, paused_at, hourly_limit, daily_limit, redact_bodies FROM mail_modules WHERE id = $1 FOR UPDATE", [ctx.moduleId])).rows[0];

      const dup = (await c.query("SELECT id, status FROM messages WHERE module_id = $1 AND idempotency_key = $2", [ctx.moduleId, b.idempotencyKey])).rows[0];
      if (dup) return { id: dup.id, status: dup.status, duplicate: true };

      if (mod.paused_at) throw new HttpException({ error: "module_paused", message: `Sending for ${ctx.moduleSlug} is paused by an administrator.` }, HttpStatus.SERVICE_UNAVAILABLE);
      // Cloud: the plan's monthly allowance (SampMail's own emails, like password resets, aren't counted).
      if (opts.billed !== false) await this.plans.takeSend(c, ctx.orgId);

      // Either a stored template filled with vars, or ready-made content from the module (for modules that build their own HTML).
      let r: { subject: string; html: string; text: string }, slug: string, kind: string | null = null;
      if (b.template) {
        const t = (await c.query("SELECT kind, subject, html, text_body, variables FROM mail_templates WHERE module_id = $1 AND slug = $2", [ctx.moduleId, b.template])).rows[0];
        if (!t) throw new NotFoundException({ error: "unknown_template", message: `No template called “${b.template}” for ${ctx.moduleSlug}.` });
        const missing = (t.variables as string[]).filter((v) => !(v in b.vars));
        if (missing.length) throw new BadRequestException({ error: "missing_variables", message: `The template needs: ${missing.join(", ")}.`, fields: missing.map((v) => ({ field: `vars.${v}`, problem: "Required by the template." })) });
        r = render(t, b.vars); slug = b.template; kind = t.kind;
      } else {
        const ct = b.content!;
        r = { subject: cleanSubject(ct.subject), html: ct.html, text: ct.text ?? htmlToText(ct.html) }; slug = "(content)";
      }

      const expiresIn = b.expiresIn ?? (kind === "otp" ? OTP_DEFAULT_EXPIRY : null);
      const counts = (await c.query(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour, count(*)::int AS day
           FROM messages WHERE module_id = $1 AND created_at > now() - interval '1 day' AND status <> 'suppressed'`, [ctx.moduleId])).rows[0];
      if (counts.hour >= mod.hourly_limit || counts.day >= mod.daily_limit) {
        const which = counts.hour >= mod.hourly_limit ? `hourly limit of ${mod.hourly_limit}` : `daily limit of ${mod.daily_limit}`;
        throw new HttpException({ error: "rate_limited", message: `${ctx.moduleSlug} has reached its ${which}. Ask an administrator to raise it, or try later.` }, HttpStatus.TOO_MANY_REQUESTS);
      }

      // A template's https unsubscribe link doubles as the List-Unsubscribe header, so mailbox providers show their own unsubscribe button.
      const unsub = b.unsubscribeUrl ?? (/^https:\/\/[^\s"<>]+$/.test(b.vars.unsubscribe_url ?? "") && b.vars.unsubscribe_url.length <= 2000 ? b.vars.unsubscribe_url : null);
      const suppressed = (await c.query("SELECT reason FROM suppressions WHERE org_id = $1 AND email = $2", [ctx.orgId, b.to])).rows[0];
      const msg = await c.query(
        `INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, expires_at, unsubscribe_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $10::int IS NULL THEN NULL ELSE now() + make_interval(secs => $10) END, $11)
         RETURNING id, status, expires_at`,
        [ctx.orgId, ctx.moduleId, slug, b.to, r.subject, suppressed && mod.redact_bodies ? "" : r.html, suppressed && mod.redact_bodies ? "" : r.text, b.idempotencyKey, suppressed ? "suppressed" : "queued", expiresIn, unsub]);
      const m = msg.rows[0];
      await c.query("INSERT INTO message_events (message_id, type, detail) VALUES ($1,$2,$3)", [m.id, suppressed ? "suppressed" : "queued",
        suppressed ? `Not sent: the address is on the suppression list (${suppressed.reason}).` : `Accepted by the API${m.expires_at ? `; expires ${new Date(m.expires_at).toISOString()}` : ""}.`]);
      if (suppressed) await this.hooks.enqueue(c, m.id, "message.suppressed", { reason: suppressed.reason });
      return { id: m.id, status: m.status, duplicate: false };
    });
  }

  async status(ctx: KeyContext, id: string) {
    const m = await this.db.one("SELECT id, to_email, template_slug, status, attempts, relay_response, expires_at, created_at FROM messages WHERE id = $1 AND module_id = $2", [id, ctx.moduleId]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Message not found for this module." });
    const events = (await this.db.query("SELECT type, detail, at FROM message_events WHERE message_id = $1 ORDER BY id", [id])).rows;
    return { ...m, events };
  }
}
