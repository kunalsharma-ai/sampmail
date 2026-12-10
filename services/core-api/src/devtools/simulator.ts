import { HttpException, HttpStatus, Injectable, Logger, NotFoundException, type OnModuleDestroy } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { compose, type ComposeInput } from "../mailer/compose.js";
import { WebhookService, type HookEvent } from "../mailer/webhooks.js";
import type { KeyContext } from "../mailer/send.service.js";

/**
 * Transactional simulator. Messages sent with a sandbox key (smk_test_…) pass the same checks as live ones
 * (template, variables, limits, suppression list, idempotency) and then play out a scripted outcome chosen by the
 * recipient's address: bounce@…, defer@…, complaint@… and so on. Each step is recorded like a real event and sent to
 * the module's webhook marked "sandbox": true, so an application can test its handling of every outcome.
 *
 * Nothing is handed to a mail server, and simulated messages are kept in their own tables, so no report, bill or
 * SLA can count them as sent. Every event detail starts with "Simulated".
 */

interface Step { afterMs: number; type: string; status: string; detail: string; hook: HookEvent | null }
interface Scenario { label: string; summary: string; steps: Step[] }

const accepted = (afterMs: number): Step => ({ afterMs, type: "accepted", status: "accepted", detail: "Simulated: accepted by the receiving mail server (250 2.0.0 OK).", hook: "message.accepted" });

export const SCENARIOS: Record<string, Scenario> = {
  delivered: { label: "Accepted", summary: "The receiving server takes the message straight away.", steps: [accepted(800)] },
  bounce: { label: "Hard bounce", summary: "Accepted, then the receiver reports the mailbox doesn't exist (5.1.1).", steps: [accepted(800),
    { afterMs: 2500, type: "bounced", status: "bounced", detail: "Simulated: the receiver reported 5.1.1, the email account doesn't exist. A live send would add the address to the suppression list.", hook: "message.bounced" }] },
  defer: { label: "Temporary failure", summary: "The receiver says try later (4.2.2 mailbox full), and the retry is accepted.", steps: [
    { afterMs: 800, type: "deferred", status: "deferred", detail: "Simulated: temporary problem (452 4.2.2 Mailbox full). Retrying.", hook: "message.deferred" }, accepted(5000)] },
  complaint: { label: "Spam complaint", summary: "Accepted, then the recipient marks it as spam.", steps: [accepted(800),
    { afterMs: 3000, type: "complained", status: "complained", detail: "Simulated: the recipient marked the message as spam (feedback loop report). A live send would add the address to the suppression list.", hook: "message.complained" }] },
  reject: { label: "Rejected", summary: "The receiver refuses the message for policy reasons (5.7.1).", steps: [
    { afterMs: 800, type: "failed", status: "failed", detail: "Simulated: rejected permanently (550 5.7.1 Message rejected by the receiver's policy).", hook: "message.failed" }] },
  expire: { label: "Code expired", summary: "The receiver keeps deferring until the one-time code is too old to send.", steps: [
    { afterMs: 800, type: "deferred", status: "deferred", detail: "Simulated: temporary problem (421 4.7.0 Try again later). Retrying.", hook: "message.deferred" },
    { afterMs: 4000, type: "expired", status: "expired", detail: "Simulated: not sent, the message expired before the receiver would take it.", hook: "message.expired" }] },
  slow: { label: "Slow handover", summary: "Accepted after 12 seconds, to test timeouts and SLA alerts in your app.", steps: [accepted(12_000)] },
  outage: { label: "Relay outage", summary: "No mail server answers for a while; the message waits and is accepted after failover.", steps: [
    { afterMs: 800, type: "relay_unreachable", status: "sending", detail: "Simulated: the first mail server didn't answer (connection timed out); trying the next relay.", hook: null },
    { afterMs: 1600, type: "deferred", status: "deferred", detail: "Simulated: no mail server can send it right now. Trying again shortly.", hook: "message.deferred" }, accepted(7000)] },
};
const SUPPRESSED: Scenario = { label: "Suppressed", summary: "The address is on the suppression list, so it isn't sent.", steps: [] };

/** The scenario a recipient address asks for: the part before @ (and before any +tag), e.g. bounce+42@example.com. */
export function scenarioFor(to: string): string {
  const local = to.split("@")[0].split("+")[0].toLowerCase();
  return local in SCENARIOS || local === "suppressed" ? local : "delivered";
}

const KEEP_DAYS = 7;

@Injectable()
export class SimulatorService {
  constructor(private db: Db, private hooks: WebhookService) {}

  scenarios() {
    return [...Object.entries(SCENARIOS), ["suppressed", SUPPRESSED] as const].map(([id, s]) => ({ id, label: s.label, summary: s.summary, address: `${id}@simulator.sampmail.test` }));
  }

  async send(ctx: KeyContext, b: ComposeInput & { to: string; idempotencyKey: string; expiresIn?: number }, scenario?: string) {
    return this.db.tx(async (c) => {
      const mod = (await c.query("SELECT id, paused_at, hourly_limit, daily_limit FROM mail_modules WHERE id = $1 FOR UPDATE", [ctx.moduleId])).rows[0];
      const dup = (await c.query("SELECT id, status FROM sandbox_messages WHERE module_id = $1 AND idempotency_key = $2", [ctx.moduleId, b.idempotencyKey])).rows[0];
      if (dup) return { id: dup.id, status: dup.status, duplicate: true, sandbox: true };
      if (mod.paused_at) throw new HttpException({ error: "module_paused", message: `Sending for ${ctx.moduleSlug} is paused by an administrator.` }, HttpStatus.SERVICE_UNAVAILABLE);
      const { r, slug, kind } = await compose(c, ctx.moduleId, ctx.moduleSlug, b);
      // The module's real limits, counted over simulated messages only, so an app can see a 429 without touching live sending.
      const counts = (await c.query(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour, count(*)::int AS day
           FROM sandbox_messages WHERE module_id = $1 AND created_at > now() - interval '1 day' AND status <> 'suppressed'`, [ctx.moduleId])).rows[0];
      if (counts.hour >= mod.hourly_limit || counts.day >= mod.daily_limit) {
        const which = counts.hour >= mod.hourly_limit ? `hourly limit of ${mod.hourly_limit}` : `daily limit of ${mod.daily_limit}`;
        throw new HttpException({ error: "rate_limited", message: `${ctx.moduleSlug} has reached its ${which} (sandbox). Ask an administrator to raise it, or try later.` }, HttpStatus.TOO_MANY_REQUESTS);
      }
      const onList = (await c.query("SELECT reason FROM suppressions WHERE org_id = $1 AND email = $2", [ctx.orgId, b.to])).rows[0];
      const id = onList ? "suppressed" : scenario && (scenario in SCENARIOS || scenario === "suppressed") ? scenario : scenarioFor(b.to);
      const steps = id === "suppressed" ? [] : SCENARIOS[id].steps;
      const expiresIn = b.expiresIn ?? (kind === "otp" ? 300 : null);
      const m = (await c.query(
        `INSERT INTO sandbox_messages (org_id, module_id, api_key_id, idempotency_key, to_email, template_slug, subject, html, text_body, scenario, status, steps, next_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb, CASE WHEN $13::int IS NULL THEN NULL ELSE now() + $13::int * interval '1 millisecond' END,
                 CASE WHEN $14::int IS NULL THEN NULL ELSE now() + make_interval(secs => $14) END)
         RETURNING id, status`,
        [ctx.orgId, ctx.moduleId, ctx.keyId || null, b.idempotencyKey, b.to, slug, r.subject, r.html, r.text, id, id === "suppressed" ? "suppressed" : "queued", JSON.stringify(steps), steps[0]?.afterMs ?? null, expiresIn])).rows[0];
      await c.query("INSERT INTO sandbox_events (message_id, type, detail) VALUES ($1,$2,$3)", [m.id, id === "suppressed" ? "suppressed" : "queued",
        id === "suppressed" ? `Simulated: not sent, the address is on the suppression list${onList ? ` (${onList.reason})` : ""}.` : `Accepted by the API with a sandbox key. Scenario: ${(SCENARIOS[id] ?? SUPPRESSED).label}. Nothing will be delivered.`]);
      if (id === "suppressed") await this.hooks.enqueueSandbox(c, m.id, "message.suppressed", { reason: onList?.reason ?? "simulated" });
      return { id: m.id, status: m.status, duplicate: false, sandbox: true, scenario: id };
    });
  }

  async status(ctx: KeyContext, id: string) {
    const m = await this.db.one("SELECT id, to_email, template_slug, status, scenario, expires_at, created_at FROM sandbox_messages WHERE id = $1 AND module_id = $2", [id, ctx.moduleId]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Message not found for this module." });
    const events = (await this.db.query("SELECT type, detail, at FROM sandbox_events WHERE message_id = $1 ORDER BY id", [id])).rows;
    return { ...m, sandbox: true, events };
  }

  async list(moduleId: string) {
    return (await this.db.query(
      `SELECT m.id, m.to_email, m.template_slug, m.subject, m.status, m.scenario, m.created_at, m.next_at IS NOT NULL AS playing,
              coalesce((SELECT json_agg(json_build_object('type', e.type, 'detail', e.detail, 'at', e.at) ORDER BY e.id) FROM sandbox_events e WHERE e.message_id = m.id), '[]') AS events,
              coalesce((SELECT json_agg(json_build_object('id', w.id::text, 'event', w.event, 'status', w.status, 'attempts', w.attempts, 'last_response', w.last_response) ORDER BY w.id)
                          FROM webhook_deliveries w WHERE w.sandbox_message_id = m.id), '[]') AS webhooks
         FROM sandbox_messages m WHERE m.module_id = $1 ORDER BY m.created_at DESC LIMIT 50`, [moduleId])).rows;
  }

  async clear(moduleId: string) {
    const r = await this.db.query("DELETE FROM sandbox_messages WHERE module_id = $1", [moduleId]);
    return r.rowCount ?? 0;
  }
}

/** Plays out the scripted steps of simulated messages as they come due. */
@Injectable()
export class SimulatorWorker implements OnModuleDestroy {
  private log = new Logger("Simulator");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastCleanup = 0;
  constructor(private db: Db, private hooks: WebhookService) {}

  start(intervalMs = 500) { this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      if (Date.now() - this.lastCleanup > 3_600_000) {
        this.lastCleanup = Date.now();
        await this.db.query(`DELETE FROM sandbox_messages WHERE created_at < now() - interval '${KEEP_DAYS} days'`);
      }
      // Steps that came due together (a slow tick) all play out now, in order.
      let total = 0;
      for (let round = 0; round < 10; round++) {
        const n = await this.step();
        total += n;
        if (!n) break;
      }
      return total;
    } finally {
      this.running = false;
    }
  }

  private async step(): Promise<number> {
    return this.db.tx(async (c) => {
        const due = (await c.query("SELECT id, steps, next_step, created_at FROM sandbox_messages WHERE next_at <= now() ORDER BY next_at LIMIT 100 FOR UPDATE SKIP LOCKED")).rows;
        for (const m of due) {
          const steps = m.steps as Step[];
          const s = steps[m.next_step];
          const next = steps[m.next_step + 1];
          await c.query(
            `UPDATE sandbox_messages SET status = $2, next_step = next_step + 1,
                    next_at = CASE WHEN $3::int IS NULL THEN NULL ELSE created_at + $3::int * interval '1 millisecond' END WHERE id = $1`,
            [m.id, s.status, next?.afterMs ?? null]);
          await c.query("INSERT INTO sandbox_events (message_id, type, detail) VALUES ($1,$2,$3)", [m.id, s.type, s.detail]);
          if (s.hook) await this.hooks.enqueueSandbox(c, m.id, s.hook, { detail: s.detail, simulated: true });
        }
        return due.length;
    });
  }
}
