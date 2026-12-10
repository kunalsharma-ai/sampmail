import { Controller, Get, Headers, Inject, Injectable, NotFoundException, Res, UnauthorizedException } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import client from "prom-client";
import { CONFIG, type Config } from "../config.js";
import { Db } from "../db/db.service.js";
import { Public } from "./auth.js";

/**
 * Prometheus metrics for the hosting team: request rates and latency per route, the mail queue, webhooks, relays,
 * IP pools, mail servers, delivery-guard actions, database connections and the background workers' heartbeats.
 * Served at GET /metrics only when METRICS_TOKEN is set, to callers presenting it as a bearer token.
 * Ready-made dashboards and alert rules: infrastructure/monitoring.
 */
let current: Metrics | null = null;
/** For background workers: record a finished round (or a failed one) without depending on the metrics service. */
export const heartbeat = (worker: string, ok = true) => { if (ok) current?.beat(worker); else current?.failed(worker); };

@Injectable()
export class Metrics {
  readonly registry = new client.Registry();
  private http = new client.Counter({ name: "sampmail_http_requests_total", help: "HTTP requests answered, by route and status.", labelNames: ["method", "route", "status"], registers: [this.registry] });
  private latency = new client.Histogram({
    name: "sampmail_http_request_duration_seconds", help: "Time to answer HTTP requests, by route.", labelNames: ["method", "route"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], registers: [this.registry],
  });
  private beats = new client.Gauge({ name: "sampmail_worker_last_run_timestamp_seconds", help: "When each background worker last finished a round (Unix time).", labelNames: ["worker"], registers: [this.registry] });
  private workerErrors = new client.Counter({ name: "sampmail_worker_errors_total", help: "Rounds of a background worker that ended in an error.", labelNames: ["worker"], registers: [this.registry] });
  private cache: { at: number; done: Promise<void> } | null = null;

  constructor(private db: Db) {
    current = this;
    client.collectDefaultMetrics({ register: this.registry, prefix: "sampmail_" });
    const g = (name: string, help: string, labelNames: string[] = []) => new client.Gauge({ name, help, labelNames, registers: [this.registry] });
    const gauges = {
      messages: g("sampmail_messages_last_hour", "Messages created in the last hour, by current status.", ["status"]),
      due: g("sampmail_mail_queue_due", "Messages waiting to be sent now (queued or deferred and due)."),
      lag: g("sampmail_mail_queue_lag_seconds", "How long the most overdue message has been waiting to be sent."),
      sending: g("sampmail_mail_sending", "Messages a worker is handing to a relay right now."),
      hooksPending: g("sampmail_webhooks_pending", "Webhook deliveries waiting to be sent or retried."),
      hooksFailed: g("sampmail_webhooks_failed_last_hour", "Webhook deliveries that gave up in the last hour."),
      campaigns: g("sampmail_campaigns_sending", "Campaigns sending right now."),
      runs: g("sampmail_automation_runs_active", "Automation runs in progress."),
      relaysDown: g("sampmail_relays_down", "Relays (mail servers or SMTP_RELAY_HOST) skipped because they recently failed."),
      poolIps: g("sampmail_pool_ips", "Sending addresses in IP pools, by state.", ["status"]),
      servers: g("sampmail_mail_servers", "Mail servers, by state.", ["status"]),
      guard: g("sampmail_delivery_guard_actions_last_hour", "Automatic protections (holds, pauses, throttles) in the last hour, by kind.", ["kind"]),
      db: g("sampmail_db_pool_connections", "This process's database connections.", ["state"]),
    };
    // Database figures are read when Prometheus scrapes, at most every 10 seconds per process.
    const refresh = async () => {
      const q = async (sql: string) => (await this.db.query(sql)).rows;
      const [msgs, queue, hooks, other, ips, servers, guard] = await Promise.all([
        q("SELECT status, count(*)::int AS n FROM messages WHERE created_at > now() - interval '1 hour' GROUP BY status"),
        q(`SELECT count(*) FILTER (WHERE status IN ('queued', 'deferred') AND next_attempt_at <= now())::int AS due,
                  coalesce(extract(epoch FROM now() - min(next_attempt_at) FILTER (WHERE status IN ('queued', 'deferred') AND next_attempt_at <= now())), 0)::float AS lag,
                  count(*) FILTER (WHERE status = 'sending')::int AS sending
             FROM messages WHERE status IN ('queued', 'deferred', 'sending')`),
        q(`SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
                  count(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '1 hour')::int AS failed
             FROM webhook_deliveries WHERE status = 'pending' OR (status = 'failed' AND created_at > now() - interval '1 hour')`),
        q(`SELECT (SELECT count(*) FROM campaigns WHERE status = 'sending')::int AS campaigns,
                  (SELECT count(*) FROM automation_runs WHERE status = 'active')::int AS runs,
                  (SELECT count(*) FROM relay_health WHERE down_until > now())::int AS relays_down`),
        q("SELECT status, count(*)::int AS n FROM pool_ips GROUP BY status"),
        q("SELECT status, count(*)::int AS n FROM mail_servers GROUP BY status"),
        q("SELECT kind, count(*)::int AS n FROM delivery_actions WHERE at > now() - interval '1 hour' GROUP BY kind"),
      ]);
      const set = (gauge: client.Gauge, rows: { n: number }[], key: string, known: string[]) => {
        gauge.reset();
        for (const k of known) gauge.set({ [key]: k }, 0);
        for (const r of rows as unknown as Record<string, string | number>[]) gauge.set({ [key]: String(r[key]) }, Number(r.n));
      };
      set(gauges.messages, msgs, "status", ["queued", "sending", "accepted", "deferred", "failed", "expired", "suppressed", "bounced", "complained"]);
      gauges.due.set(queue[0].due); gauges.lag.set(queue[0].lag); gauges.sending.set(queue[0].sending);
      gauges.hooksPending.set(hooks[0].pending); gauges.hooksFailed.set(hooks[0].failed);
      gauges.campaigns.set(other[0].campaigns); gauges.runs.set(other[0].runs); gauges.relaysDown.set(other[0].relays_down);
      set(gauges.poolIps, ips, "status", ["active", "paused", "listed"]);
      set(gauges.servers, servers, "status", ["deployed", "degraded", "failed"]);
      set(gauges.guard, guard, "kind", []);
      const p = this.db.pool;
      gauges.db.set({ state: "total" }, p.totalCount); gauges.db.set({ state: "idle" }, p.idleCount); gauges.db.set({ state: "waiting" }, p.waitingCount);
    };
    this.refresh = () => {
      if (!this.cache || Date.now() - this.cache.at > 10_000) this.cache = { at: Date.now(), done: refresh().catch((e) => { this.cache = null; throw e; }) };
      return this.cache.done;
    };
  }

  private refresh: () => Promise<void>;

  /** Express middleware: counts every answered request under its route pattern (never the raw path, which holds ids). */
  middleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      const end = this.latency.startTimer();
      res.on("finish", () => {
        const route = req.route?.path ? `${req.baseUrl ?? ""}${req.route.path}` : req.path.startsWith("/dav") || req.path.startsWith("/.well-known/c") ? "/dav" : "unmatched";
        const labels = { method: req.method, route };
        end(labels);
        this.http.inc({ ...labels, status: String(res.statusCode) });
      });
      next();
    };
  }

  /** Background workers call this after each round, so a stuck worker shows up as a stale heartbeat. */
  beat(worker: string) { this.beats.set({ worker }, Date.now() / 1000); }
  failed(worker: string) { this.workerErrors.inc({ worker }); }

  async render() { await this.refresh(); return this.registry.metrics(); }
}

@Controller("metrics")
export class MetricsController {
  private token: Buffer | null;
  constructor(private metrics: Metrics, @Inject(CONFIG) config: Config) {
    this.token = config.metricsToken ? createHash("sha256").update(config.metricsToken).digest() : null;
  }

  @Public() @Get()
  async scrape(@Headers("authorization") auth: string | undefined, @Res() res: Response) {
    if (!this.token) throw new NotFoundException({ error: "not_found", message: "Metrics are off. Set METRICS_TOKEN to turn them on." });
    const given = /^Bearer (\S+)$/.exec(auth ?? "")?.[1];
    if (!given || !timingSafeEqual(createHash("sha256").update(given).digest(), this.token)) {
      throw new UnauthorizedException({ error: "unauthenticated", message: "Send METRICS_TOKEN as a bearer token." });
    }
    res.setHeader("content-type", this.metrics.registry.contentType);
    res.send(await this.metrics.render());
  }
}
