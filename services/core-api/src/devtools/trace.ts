import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import type { AuthUser } from "../common/auth.js";

/**
 * End-to-end trace: one message's whole journey from SampMail's own records, as stages with timings: the request
 * (which key, which address, which channel), the checks, the queue, each handover attempt and relay, what the
 * receiver reported later, opens and clicks, and every webhook call with each of its attempts.
 * Also failed-event replay for messages: sends failed messages again once the cause is fixed.
 */

type StageState = "done" | "waiting" | "failed" | "skipped";
interface Stage { id: string; label: string; state: StageState; at: string | null; ms: number | null; detail: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_LABEL: Record<string, string> = {
  api: "REST API", smtp: "SMTP submission", web_test: "Test send from the web app", campaign: "Campaign", automation: "Automation",
  inbox: "Shared inbox reply", system: "SampMail's own email", studio: "AI Studio app",
};
const HANDOFF_FAIL = new Set(["failed", "expired"]);
const RECEIVER = new Set(["bounced", "delayed", "complained"]);

@Injectable()
export class TraceService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService) {}

  /** Finds messages by id, recipient, idempotency key or subject words, newest first. */
  async search(user: AuthUser, orgId: string, q: string) {
    await this.access.require(user, orgId, CAN.view);
    const t = q.trim();
    if (t.length < 3) throw new BadRequestException({ error: "invalid_request", message: "Type at least 3 characters: a message id, an email address, an idempotency key or words from the subject." });
    const rows = (await this.db.query(
      `SELECT x.id, x.to_email, x.subject, x.status, x.created_at, x.idempotency_key, md.slug AS module_slug,
              coalesce(x.source, CASE WHEN x.campaign_id IS NOT NULL THEN 'campaign' WHEN x.automation_id IS NOT NULL THEN 'automation' WHEN x.shared_inbox_id IS NOT NULL THEN 'inbox' END) AS source
         FROM messages x LEFT JOIN mail_modules md ON md.id = x.module_id
        WHERE x.org_id = $1 AND (
              ($2::uuid IS NOT NULL AND x.id = $2::uuid) OR x.to_email = $3 OR x.idempotency_key = $4
              OR ($2::uuid IS NULL AND position('@' in $4) = 0 AND x.subject ILIKE '%' || $5 || '%'))
        ORDER BY x.created_at DESC LIMIT 50`,
      [orgId, UUID.test(t) ? t : null, t.toLowerCase(), t, t.replace(/[\\%_]/g, (c) => `\\${c}`)])).rows;
    return rows;
  }

  async trace(user: AuthUser, orgId: string, messageId: string) {
    await this.access.require(user, orgId, CAN.view);
    const m = await this.db.one(
      `SELECT x.id, x.to_email, x.subject, x.template_slug, x.status, x.attempts, x.relay_response, x.idempotency_key, x.created_at, x.expires_at,
              x.next_attempt_at, x.opened_at, x.clicked_at, x.pool, x.replays, host(x.source_ip) AS source_ip,
              coalesce(x.source, CASE WHEN x.campaign_id IS NOT NULL THEN 'campaign' WHEN x.automation_id IS NOT NULL THEN 'automation' WHEN x.shared_inbox_id IS NOT NULL THEN 'inbox' END) AS source,
              md.id AS module_id, md.slug AS module_slug, md.name AS module_name, md.webhook_url IS NOT NULL AS has_webhook,
              k.name AS key_name, k.last4 AS key_last4, c.id AS campaign_id, c.name AS campaign_name, a.id AS automation_id, a.name AS automation_name,
              si.name AS inbox_name, s.name AS server_name, s.hostname AS server_hostname,
              d.name AS domain, d.last_check AS domain_check, d.last_checked_at AS domain_checked_at,
              (x.html = '' AND x.text_body = '') AS redacted
         FROM messages x
         LEFT JOIN mail_modules md ON md.id = x.module_id
         LEFT JOIN shared_inboxes si ON si.id = x.shared_inbox_id
         LEFT JOIN api_keys k ON k.id = x.api_key_id
         LEFT JOIN campaigns c ON c.id = x.campaign_id
         LEFT JOIN automations a ON a.id = x.automation_id
         LEFT JOIN mail_servers s ON s.id = x.relayed_via
         LEFT JOIN domains d ON d.id = coalesce(md.domain_id, si.domain_id)
        WHERE x.id = $1 AND x.org_id = $2`, [messageId, orgId]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "No message with that id in this organisation." });
    const events = (await this.db.query<{ type: string; detail: string | null; at: Date }>("SELECT type, detail, at FROM message_events WHERE message_id = $1 ORDER BY id", [messageId])).rows;
    const hooks = (await this.db.query(
      `SELECT w.id::text, w.event, w.status, w.attempts, w.replays, w.created_at, w.last_response,
              coalesce((SELECT json_agg(json_build_object('attempt', a.attempt, 'http_status', a.http_status, 'response', a.response, 'ms', a.ms, 'at', a.at) ORDER BY a.id)
                          FROM webhook_attempts a WHERE a.delivery_id = w.id), '[]') AS attempts_log
         FROM webhook_deliveries w WHERE w.message_id = $1 ORDER BY w.id`, [messageId])).rows;

    const t0 = new Date(m.created_at).getTime();
    const off = (at: Date | string | null) => (at ? new Date(at).getTime() - t0 : null);
    const iso = (at: Date | string | null) => (at ? new Date(at).toISOString() : null);
    const first = (types: string[]) => events.find((e) => types.includes(e.type));
    const last = (types: string[]) => [...events].reverse().find((e) => types.includes(e.type));

    const origin = SOURCE_LABEL[m.source ?? ""] ?? "Unknown (sent before tracing was added)";
    const via = m.source === "api" || m.source === "smtp" ? (m.key_name ? ` with key “${m.key_name}” …${m.key_last4}` : "") : m.campaign_name ? ` “${m.campaign_name}”` : m.automation_name ? ` “${m.automation_name}”` : m.inbox_name ? ` from ${m.inbox_name}` : "";
    const stages: Stage[] = [];
    stages.push({ id: "request", label: "Request received", state: "done", at: iso(m.created_at), ms: 0, detail: `${origin}${via}${m.source_ip ? ` from ${m.source_ip}` : ""}. Idempotency key ${m.idempotency_key}.` });

    const supp = first(["suppressed"]);
    const queued = first(["queued"]);
    stages.push(supp && !queued
      ? { id: "checks", label: "Checks", state: "failed", at: iso(supp.at), ms: off(supp.at), detail: supp.detail ?? "Not sent: the address is on the suppression list." }
      : { id: "checks", label: "Checks", state: "done", at: iso(queued?.at ?? m.created_at), ms: off(queued?.at ?? m.created_at), detail: `Template ${m.template_slug === "(content)" ? "not used (ready-made content)" : `“${m.template_slug}” filled in`}; limits, pause and suppression list passed.` });

    const tries = events.filter((e) => ["relay_unreachable", "deferred", "accepted", "failed", "expired"].includes(e.type));
    const handed = first(["accepted"]);
    const ended = last(["failed", "expired"]);
    const waitingNow = ["queued", "deferred", "sending"].includes(m.status);
    if (supp && !queued) stages.push({ id: "handoff", label: "Handed to a mail server", state: "skipped", at: null, ms: null, detail: "Not attempted." });
    else if (handed) stages.push({ id: "handoff", label: "Handed to a mail server", state: "done", at: iso(handed.at), ms: off(handed.at),
      detail: `${m.server_name ? `${m.server_name} (${m.server_hostname})` : "The relay"}${m.pool ? `, IP pool ${m.pool}` : ""}, after ${m.attempts} attempt${m.attempts === 1 ? "" : "s"}. ${handed.detail ?? ""}`.trim() });
    else if (ended && HANDOFF_FAIL.has(m.status)) stages.push({ id: "handoff", label: "Handed to a mail server", state: "failed", at: iso(ended.at), ms: off(ended.at), detail: ended.detail ?? m.relay_response ?? "Failed." });
    else stages.push({ id: "handoff", label: "Handed to a mail server", state: waitingNow ? "waiting" : "skipped", at: null, ms: null,
      detail: waitingNow ? `Waiting${m.attempts ? ` after ${m.attempts} attempt${m.attempts === 1 ? "" : "s"}` : ""}; next try ${m.next_attempt_at ? new Date(m.next_attempt_at).toISOString() : "soon"}.${m.relay_response ? ` Last answer: ${m.relay_response}` : ""}` : "Not attempted." });

    const rec = events.filter((e) => RECEIVER.has(e.type));
    const lastRec = rec[rec.length - 1];
    stages.push(lastRec
      ? { id: "receiver", label: "Receiving server", state: lastRec.type === "delayed" ? "waiting" : "failed", at: iso(lastRec.at), ms: off(lastRec.at), detail: lastRec.detail ?? lastRec.type }
      : { id: "receiver", label: "Receiving server", state: handed ? "done" : "skipped", at: null, ms: null, detail: handed ? "No bounce, delay or complaint reported." : "Not reached." });

    stages.push(m.opened_at || m.clicked_at
      ? { id: "engagement", label: "Opened and clicked", state: "done", at: iso(m.opened_at ?? m.clicked_at), ms: off(m.opened_at ?? m.clicked_at), detail: `${m.opened_at ? `Opened ${new Date(m.opened_at).toISOString()}` : "Open not seen"}${m.clicked_at ? `; clicked ${new Date(m.clicked_at).toISOString()}` : ""}.` }
      : { id: "engagement", label: "Opened and clicked", state: "skipped", at: null, ms: null, detail: m.campaign_id || m.automation_id ? "No open or click tracked yet." : "Not tracked for app emails." });

    const hookFailed = hooks.some((h) => h.status === "failed"), hookPending = hooks.some((h) => h.status === "pending");
    stages.push(!m.has_webhook && !hooks.length
      ? { id: "webhooks", label: "Your webhook", state: "skipped", at: null, ms: null, detail: "No webhook set for this sender." }
      : { id: "webhooks", label: "Your webhook", state: hookFailed ? "failed" : hookPending ? "waiting" : "done", at: hooks.length ? iso(hooks[hooks.length - 1].created_at) : null, ms: null,
        detail: `${hooks.length} event${hooks.length === 1 ? "" : "s"}: ${hooks.filter((h) => h.status === "delivered").length} delivered${hookPending ? `, ${hooks.filter((h) => h.status === "pending").length} retrying` : ""}${hookFailed ? `, ${hooks.filter((h) => h.status === "failed").length} failed (replay them once your endpoint is fixed)` : ""}.` });

    const checks = (m.domain_check ?? []) as { id: string; status: string; message: string }[];
    const replayable = await this.replayProblem(m);
    return {
      message: { id: m.id, to: m.to_email, subject: m.subject, template: m.template_slug, status: m.status, attempts: m.attempts, replays: m.replays, createdAt: iso(m.created_at), expiresAt: iso(m.expires_at),
        module: m.module_id ? { id: m.module_id, slug: m.module_slug, name: m.module_name } : null, campaign: m.campaign_id ? { id: m.campaign_id, name: m.campaign_name } : null,
        automation: m.automation_id ? { id: m.automation_id, name: m.automation_name } : null, sharedInbox: m.inbox_name, source: m.source, redacted: m.redacted },
      stages,
      timings: { handoffMs: handed ? off(handed.at) : null, attempts: tries.length, totalMs: off(events[events.length - 1]?.at ?? m.created_at) },
      events: events.map((e) => ({ type: e.type, detail: e.detail, at: iso(e.at), ms: off(e.at) })),
      webhooks: hooks.map((h) => ({ id: h.id, event: h.event, status: h.status, attempts: h.attempts, replays: h.replays, createdAt: iso(h.created_at), lastResponse: h.last_response, log: h.attempts_log })),
      authentication: { domain: m.domain, checkedAt: iso(m.domain_checked_at), checks: checks.filter((c) => ["spf", "dkim", "dmarc", "mta_sts"].includes(c.id)).map((c) => ({ id: c.id, status: c.status, message: c.message })) },
      replay: { possible: replayable === null, reason: replayable },
    };
  }

  /** Why a message can't be sent again, or null when it can. */
  private async replayProblem(m: { id: string; status: string; redacted: boolean; module_id: string | null }): Promise<string | null> {
    if (m.status !== "failed") return m.status === "expired" ? "It expired: sending an out-of-date code would only confuse the recipient." : "Only failed messages can be sent again.";
    if (!m.module_id) return "Shared inbox replies are sent again from the conversation.";
    if (m.redacted) return "Its content wasn't kept (enhanced privacy), so it can't be sent again. Ask the app to send it again.";
    const supp = await this.db.one("SELECT reason FROM suppressions s JOIN messages x ON x.org_id = s.org_id AND x.to_email = s.email WHERE x.id = $1", [m.id]);
    if (supp) return `The address is now on the suppression list (${supp.reason}).`;
    return null;
  }

  /**
   * Sends failed messages again: the ids given, or every failed message of a module in a time range. Messages whose
   * content wasn't kept, whose address is now suppressed, or that are shared inbox replies are skipped and counted.
   */
  async replayMessages(user: AuthUser, orgId: string, sel: { ids?: string[]; moduleId?: string; from?: string; to?: string }, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    if (sel.moduleId) await this.access.requireOn(user, orgId, CAN.manageModules, { type: "module", id: sel.moduleId });
    if (!sel.ids?.length && !sel.moduleId) throw new BadRequestException({ error: "invalid_request", message: "Choose messages, or a sender and a time range." });
    const scope = await this.access.scopeOf(user, orgId, "module");
    return this.db.tx(async (c) => {
      const rows = (await c.query(
        `SELECT x.id, x.module_id, (x.html = '' AND x.text_body = '') AS redacted,
                EXISTS (SELECT 1 FROM suppressions s WHERE s.org_id = x.org_id AND s.email = x.to_email) AS suppressed
           FROM messages x
          WHERE x.org_id = $1 AND x.status = 'failed' AND x.module_id IS NOT NULL
            AND ($2::uuid[] IS NULL OR x.id = ANY($2::uuid[]))
            AND ($3::uuid IS NULL OR x.module_id = $3) AND ($4::timestamptz IS NULL OR x.created_at >= $4) AND ($5::timestamptz IS NULL OR x.created_at < $5)
            AND ($6::uuid[] IS NULL OR x.module_id = ANY($6::uuid[]))
          ORDER BY x.created_at LIMIT 10000 FOR UPDATE OF x`,
        [orgId, sel.ids?.length ? sel.ids : null, sel.moduleId ?? null, sel.from ?? null, sel.to ?? null, scope])).rows;
      const ok = rows.filter((r) => !r.redacted && !r.suppressed).map((r) => r.id);
      if (ok.length) {
        await c.query(`UPDATE messages SET status = 'queued', attempts = 0, next_attempt_at = now(), claimed_until = NULL, relay_response = NULL, replays = replays + 1 WHERE id = ANY($1::uuid[])`, [ok]);
        await c.query(`INSERT INTO message_events (message_id, type, detail) SELECT unnest($1::uuid[]), 'replayed', $2`, [ok, `Sent again by ${user.email} (failed-event replay).`]);
      }
      const skipped = { redacted: rows.filter((r) => r.redacted).length, suppressed: rows.filter((r) => !r.redacted && r.suppressed).length };
      await this.audit.record({ orgId, actorId: user.id, action: "messages.replayed", target: sel.moduleId ?? `${ok.length} messages`, detail: { requeued: ok.length, skipped, from: sel.from ?? null, to: sel.to ?? null }, ip });
      return { requeued: ok.length, skipped };
    });
  }
}
