import { BadRequestException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy } from "@nestjs/common";
import { CONFIG, type Config } from "../config.js";
import { Db, type Queryable } from "../db/db.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { layout, SystemMail } from "../system/system-mail.js";
import type { AuthUser } from "../common/auth.js";

/**
 * SLA monitoring: service level objectives measured every minute from SampMail's own message and webhook records.
 *
 *  - handoff_time: target% of app emails (not campaigns or automations) handed to a mail server within N seconds.
 *    Messages still waiting after N seconds count against it, so a stuck queue shows up, not only slow successes.
 *  - acceptance: target% of finished app emails accepted rather than failed, bounced or expired.
 *  - webhook_success: target% of finished webhook calls that your endpoint answered with 2xx.
 *  - webhook_time: target% of webhook events delivered to your endpoint within N seconds.
 *
 * Fewer samples than min_samples in the window means "no data" rather than a guess. A breach opens an incident and
 * emails the alert addresses (through SampMail's own system mail); recovery closes it and says so.
 */

export type Metric = "handoff_time" | "acceptance" | "webhook_success" | "webhook_time";
export const METRICS: Record<Metric, { label: string; needsThreshold: boolean }> = {
  handoff_time: { label: "App emails handed to a mail server in time", needsThreshold: true },
  acceptance: { label: "App emails accepted (not failed, bounced or expired)", needsThreshold: false },
  webhook_success: { label: "Webhook calls answered with 2xx", needsThreshold: false },
  webhook_time: { label: "Webhook events delivered in time", needsThreshold: true },
};

interface Objective { id: string; org_id: string; module_id: string | null; name: string; metric: Metric; target: string; threshold_seconds: number | null; window_minutes: number; min_samples: number; alert_emails: string[]; state: "ok" | "breached" | "no_data" }

/** Good and total samples for one objective right now. */
export async function measure(q: Queryable, o: Pick<Objective, "org_id" | "module_id" | "metric" | "threshold_seconds" | "window_minutes">): Promise<{ good: number; n: number }> {
  const p = [o.org_id, o.module_id, o.window_minutes, o.threshold_seconds ?? 0];
  const scope = "x.org_id = $1 AND ($2::uuid IS NULL OR x.module_id = $2) AND x.module_id IS NOT NULL AND x.campaign_id IS NULL AND x.automation_id IS NULL";
  let sql: string;
  switch (o.metric) {
    case "handoff_time":
      sql = `SELECT count(*)::int AS n, count(*) FILTER (WHERE a.at IS NOT NULL AND a.at - x.created_at <= make_interval(secs => $4))::int AS good
               FROM messages x LEFT JOIN LATERAL (SELECT e.at FROM message_events e WHERE e.message_id = x.id AND e.type = 'accepted' ORDER BY e.id LIMIT 1) a ON true
              WHERE ${scope} AND x.status <> 'suppressed'
                AND x.created_at > now() - make_interval(mins => $3) AND x.created_at <= now() - make_interval(secs => $4)`;
      break;
    case "acceptance":
      sql = `SELECT count(*)::int AS n, count(*) FILTER (WHERE x.status IN ('accepted', 'complained'))::int AS good
               FROM messages x WHERE ${scope} AND x.status IN ('accepted', 'complained', 'failed', 'bounced', 'expired')
                AND x.created_at > now() - make_interval(mins => $3) AND $4::int >= 0`;
      break;
    case "webhook_success":
      sql = `SELECT count(*)::int AS n, count(*) FILTER (WHERE w.status = 'delivered')::int AS good
               FROM webhook_deliveries w JOIN mail_modules x ON x.id = w.module_id
              WHERE x.org_id = $1 AND ($2::uuid IS NULL OR x.id = $2) AND w.sandbox_message_id IS NULL AND w.status IN ('delivered', 'failed')
                AND w.created_at > now() - make_interval(mins => $3) AND $4::int >= 0`;
      break;
    case "webhook_time":
      sql = `SELECT count(*)::int AS n, count(*) FILTER (WHERE ok.at IS NOT NULL AND ok.at - w.created_at <= make_interval(secs => $4))::int AS good
               FROM webhook_deliveries w JOIN mail_modules x ON x.id = w.module_id
               LEFT JOIN LATERAL (SELECT a.at FROM webhook_attempts a WHERE a.delivery_id = w.id AND a.http_status BETWEEN 200 AND 299 ORDER BY a.id LIMIT 1) ok ON true
              WHERE x.org_id = $1 AND ($2::uuid IS NULL OR x.id = $2) AND w.sandbox_message_id IS NULL
                AND w.created_at > now() - make_interval(mins => $3) AND w.created_at <= now() - make_interval(secs => $4)`;
      break;
  }
  const r = (await q.query(sql, p)).rows[0];
  return { good: r.good, n: r.n };
}

export function judge(o: Pick<Objective, "target" | "min_samples">, m: { good: number; n: number }) {
  if (m.n < o.min_samples || m.n === 0) return { state: "no_data" as const, value: m.n ? (m.good / m.n) * 100 : null };
  const value = (m.good / m.n) * 100;
  return { state: value + 1e-9 >= Number(o.target) ? "ok" as const : "breached" as const, value };
}

const KEEP_DAYS = 35;

@Injectable()
export class SlaService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService) {}

  async list(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const rows = (await this.db.query(
      `SELECT o.id, o.module_id, md.slug AS module_slug, o.name, o.metric, o.target::float8 AS target, o.threshold_seconds, o.window_minutes, o.min_samples, o.alert_emails,
              o.state, o.state_since, o.last_value::float8 AS last_value, o.last_samples, o.last_checked_at, o.created_at,
              (SELECT json_build_object(
                  'day', avg(CASE WHEN c.state = 'ok' THEN 100.0 ELSE 0 END) FILTER (WHERE c.state <> 'no_data' AND c.at > now() - interval '1 day'),
                  'week', avg(CASE WHEN c.state = 'ok' THEN 100.0 ELSE 0 END) FILTER (WHERE c.state <> 'no_data' AND c.at > now() - interval '7 days'),
                  'month', avg(CASE WHEN c.state = 'ok' THEN 100.0 ELSE 0 END) FILTER (WHERE c.state <> 'no_data'))
                 FROM sla_checks c WHERE c.objective_id = o.id AND c.at > now() - interval '30 days') AS compliance,
              (SELECT coalesce(json_agg(json_build_object('hour', h.hour, 'value', h.value, 'breached', h.breached) ORDER BY h.hour), '[]')
                 FROM (SELECT date_trunc('hour', c.at) AS hour, round(avg(c.value), 2)::float8 AS value, bool_or(c.state = 'breached') AS breached
                         FROM sla_checks c WHERE c.objective_id = o.id AND c.at > now() - interval '24 hours' GROUP BY 1) h) AS series,
              (SELECT coalesce(json_agg(json_build_object('started_at', i.started_at, 'ended_at', i.ended_at, 'worst', i.worst_value::float8) ORDER BY i.started_at DESC), '[]')
                 FROM (SELECT * FROM sla_incidents i WHERE i.objective_id = o.id ORDER BY i.started_at DESC LIMIT 10) i) AS incidents
         FROM sla_objectives o LEFT JOIN mail_modules md ON md.id = o.module_id
        WHERE o.org_id = $1 ORDER BY o.created_at`, [orgId])).rows;
    return { metrics: Object.entries(METRICS).map(([id, m]) => ({ id, ...m })), objectives: rows };
  }

  async create(user: AuthUser, orgId: string, b: { name: string; moduleId: string | null; metric: Metric; target: number; thresholdSeconds?: number | null; windowMinutes: number; minSamples: number; alertEmails: string[] }, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    if (b.moduleId) {
      await this.access.requireOn(user, orgId, CAN.manageModules, { type: "module", id: b.moduleId });
      if (!(await this.db.one("SELECT 1 FROM mail_modules WHERE id = $1 AND org_id = $2", [b.moduleId, orgId]))) throw new NotFoundException({ error: "not_found", message: "Sender not found in this organisation." });
    }
    if (METRICS[b.metric].needsThreshold && !b.thresholdSeconds) throw new BadRequestException({ error: "invalid_request", message: "Say within how many seconds.", fields: [{ field: "thresholdSeconds", problem: "Required for this objective." }] });
    if (b.thresholdSeconds && b.thresholdSeconds >= b.windowMinutes * 60) throw new BadRequestException({ error: "invalid_request", message: "The time limit must be shorter than the window it's measured over.", fields: [{ field: "thresholdSeconds", problem: "Shorter than the window." }] });
    const o = await this.db.one(
      `INSERT INTO sla_objectives (org_id, module_id, name, metric, target, threshold_seconds, window_minutes, min_samples, alert_emails, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [orgId, b.moduleId, b.name, b.metric, b.target, METRICS[b.metric].needsThreshold ? b.thresholdSeconds : null, b.windowMinutes, b.minSamples, b.alertEmails, user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "sla.created", target: b.name, detail: { metric: b.metric, target: b.target, thresholdSeconds: b.thresholdSeconds ?? null, windowMinutes: b.windowMinutes }, ip });
    return o;
  }

  async update(user: AuthUser, orgId: string, id: string, b: { target?: number; thresholdSeconds?: number | null; windowMinutes?: number; minSamples?: number; alertEmails?: string[]; name?: string }, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    const o = await this.db.one(
      `UPDATE sla_objectives SET name = coalesce($3, name), target = coalesce($4, target), threshold_seconds = CASE WHEN threshold_seconds IS NULL THEN NULL ELSE coalesce($5, threshold_seconds) END,
              window_minutes = coalesce($6, window_minutes), min_samples = coalesce($7, min_samples), alert_emails = coalesce($8, alert_emails)
        WHERE id = $1 AND org_id = $2 RETURNING id, name`, [id, orgId, b.name ?? null, b.target ?? null, b.thresholdSeconds ?? null, b.windowMinutes ?? null, b.minSamples ?? null, b.alertEmails ?? null]);
    if (!o) throw new NotFoundException({ error: "not_found", message: "Objective not found." });
    await this.audit.record({ orgId, actorId: user.id, action: "sla.changed", target: o.name, detail: b, ip });
    return o;
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    const o = await this.db.one("DELETE FROM sla_objectives WHERE id = $1 AND org_id = $2 RETURNING name", [id, orgId]);
    if (!o) throw new NotFoundException({ error: "not_found", message: "Objective not found." });
    await this.audit.record({ orgId, actorId: user.id, action: "sla.removed", target: o.name, ip });
    return { ok: true };
  }
}

/** Checks every objective once a minute, records the result, and opens or closes incidents with alerts. */
@Injectable()
export class SlaWorker implements OnModuleDestroy {
  private log = new Logger("SlaWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private db: Db, private mail: SystemMail, private audit: AuditService, @Inject(CONFIG) private config: Config) {}

  start(intervalMs = 60_000) { this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** Evaluates objectives not checked in the last `minAgeSeconds`. Safe on several API servers at once. */
  async tick(minAgeSeconds = 50): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    const alerts: { o: Objective; kind: "breach" | "recovery"; value: number | null; samples: number; incident: string }[] = [];
    try {
      const n = await this.db.tx(async (c) => {
        const due = (await c.query<Objective>(
          `SELECT * FROM sla_objectives WHERE last_checked_at IS NULL OR last_checked_at < now() - make_interval(secs => $1)
            ORDER BY last_checked_at NULLS FIRST LIMIT 200 FOR UPDATE SKIP LOCKED`, [minAgeSeconds])).rows;
        for (const o of due) {
          const m = await measure(c, o);
          const j = judge(o, m);
          // Too few samples while breached: stay breached until there's evidence it recovered.
          const state = j.state === "no_data" && o.state === "breached" ? "breached" : j.state;
          await c.query("INSERT INTO sla_checks (objective_id, value, samples, state) VALUES ($1,$2,$3,$4)", [o.id, j.value, m.n, j.state]);
          await c.query(`UPDATE sla_objectives SET last_value = $2, last_samples = $3, last_checked_at = now(), state = $4,
                           state_since = CASE WHEN state = $4 THEN state_since ELSE now() END WHERE id = $1`, [o.id, j.value, m.n, state]);
          if (state === "breached" && o.state !== "breached") {
            const i = (await c.query("INSERT INTO sla_incidents (objective_id, worst_value) VALUES ($1,$2) RETURNING id", [o.id, j.value])).rows[0];
            alerts.push({ o, kind: "breach", value: j.value, samples: m.n, incident: i.id });
          } else if (state === "breached" && j.value !== null) {
            await c.query("UPDATE sla_incidents SET worst_value = least(worst_value, $2) WHERE objective_id = $1 AND ended_at IS NULL", [o.id, j.value]);
          } else if (state === "ok" && o.state === "breached") {
            const i = (await c.query("UPDATE sla_incidents SET ended_at = now() WHERE objective_id = $1 AND ended_at IS NULL RETURNING id", [o.id])).rows[0];
            alerts.push({ o, kind: "recovery", value: j.value, samples: m.n, incident: i?.id ?? "" });
          }
        }
        await c.query(`DELETE FROM sla_checks WHERE at < now() - interval '${KEEP_DAYS} days'`);
        return due.length;
      });
      for (const a of alerts) await this.alert(a);
      return n;
    } finally {
      this.running = false;
    }
  }

  private async alert(a: { o: Objective; kind: "breach" | "recovery"; value: number | null; samples: number; incident: string }) {
    const { o } = a;
    const what = `${o.name}: ${a.value === null ? "no value" : `${a.value.toFixed(2)}%`} against a target of ${Number(o.target)}% over the last ${o.window_minutes} minutes (${a.samples} samples).`;
    await this.audit.record({ orgId: o.org_id, actorId: null, action: a.kind === "breach" ? "sla.breached" : "sla.recovered", target: o.name, detail: { value: a.value, target: Number(o.target), samples: a.samples }, ip: null });
    const sent: string[] = [];
    for (const to of o.alert_emails) {
      const body = layout({
        heading: a.kind === "breach" ? `SLA breached: ${o.name}` : `SLA recovered: ${o.name}`,
        paragraphs: [what, a.kind === "breach"
          ? "Open Developer Centre → SLA in SampMail to see which messages or webhook calls were late or failed, and trace them end to end."
          : "The objective is being met again. The incident is closed and kept in its history."],
        ...(this.config.webAppUrl ? { button: { label: "Open SLA monitoring", url: `${this.config.webAppUrl}/#developer` } } : {}),
        footer: "You get this because your address is on this objective's alert list.",
      });
      const r = await this.mail.send(to, a.kind === "breach" ? `SLA breached: ${o.name}` : `SLA recovered: ${o.name}`, body, `sla-${a.kind}-${a.incident}-${to}`);
      if (r.sent) sent.push(to);
      else this.log.warn(`SLA alert to ${to} not sent: ${r.reason}`);
    }
    if (sent.length && a.incident) await this.db.query("UPDATE sla_incidents SET alerted = alerted || $2::text[] WHERE id = $1", [a.incident, sent]);
  }
}
