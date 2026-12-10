import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, type OnModuleDestroy } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { PlatformAccess } from "../platform/staff.js";
import type { AuthUser } from "../common/auth.js";
import { CloudsService } from "./clouds.js";

/**
 * Auto-scaling: keeps enough sending capacity for a lane (an IP pool, or all transactional or bulk sending).
 *
 * Every minute it measures, from SampMail's own records, the mail handed over in the last hour plus the backlog
 * (mail waiting longer than the policy allows), against the planned capacity of the lane's deployed servers (each
 * server's emails-per-day from the wizard, per hour). Above scale_up_pct it adds a server in the policy's cloud
 * account; below scale_down_pct, for a server it added itself, it drains that server (no new mail routed to it),
 * and deletes it once nothing has gone through it for 10 minutes. Servers being created count as capacity on the
 * way, so one spike doesn't order five machines. In "recommend" mode every decision waits for a person.
 */

type Row = Record<string, any>;
const DRAIN_QUIET_MINUTES = 10;

export interface Measure { servers: number; pending: number; draining: number; capacityPerHour: number; handedLastHour: number; backlog: number; utilisation: number | null }
export interface Decision { direction: "up" | "down" | null; reason: string }

/** The decision for one policy from its measurements. Pure, so it's unit tested. */
export function decide(p: { min_servers: number; max_servers: number; scale_up_pct: number; scale_down_pct: number }, m: Measure, opts: { cooledDown: boolean; removable: boolean; open: boolean }): Decision {
  const total = m.servers + m.pending;
  if (opts.open) return { direction: null, reason: "A scaling action is already under way or waiting for approval." };
  if (total < p.min_servers) return { direction: "up", reason: `${total} server${total === 1 ? "" : "s"}, below the minimum of ${p.min_servers}.` };
  if (m.utilisation === null) return { direction: null, reason: "No deployed servers in this lane yet, so there's no capacity to measure against." };
  const u = Math.round(m.utilisation);
  if (!opts.cooledDown) return { direction: null, reason: `At ${u}% of capacity; waiting for the cool-down after the last change.` };
  if (m.utilisation >= p.scale_up_pct) {
    if (total >= p.max_servers) return { direction: null, reason: `At ${u}% of capacity, but already at the maximum of ${p.max_servers} servers.` };
    if (m.pending > 0) return { direction: null, reason: `At ${u}% of capacity; a server is already being added.` };
    return { direction: "up", reason: `At ${u}% of capacity (${m.handedLastHour} handed over in the last hour, ${m.backlog} waiting), above ${p.scale_up_pct}%.` };
  }
  if (m.utilisation <= p.scale_down_pct && m.servers > p.min_servers && m.pending === 0 && m.draining === 0) {
    if (!opts.removable) return { direction: null, reason: `At ${u}% of capacity, but none of the servers was added by this policy, so it won't remove one.` };
    return { direction: "down", reason: `At ${u}% of capacity, below ${p.scale_down_pct}%; one server can go.` };
  }
  return { direction: null, reason: `At ${u}% of capacity: within ${p.scale_down_pct}–${p.scale_up_pct}%.` };
}

@Injectable()
export class AutoscaleService {
  private log = new Logger("Autoscale");
  constructor(private db: Db, private audit: AuditService, private platform: PlatformAccess, private clouds: CloudsService) {}

  async list(user: AuthUser) {
    await this.platform.require(user, "platform.infrastructure");
    const policies = (await this.db.query(
      `SELECT p.*, a.name AS account, pl.name AS pool FROM scaling_policies p JOIN cloud_accounts a ON a.id = p.account_id LEFT JOIN ip_pools pl ON pl.id = p.pool_id ORDER BY p.name`)).rows;
    const actions = (await this.db.query(
      `SELECT x.id, x.policy_id, x.direction, x.status, x.reason, x.metrics, x.detail, x.created_at, x.updated_at, m.hostname::text AS machine, s.hostname::text AS server
         FROM scaling_actions x LEFT JOIN cloud_machines m ON m.id = x.machine_id LEFT JOIN mail_servers s ON s.id = x.server_id ORDER BY x.created_at DESC LIMIT 50`)).rows;
    return { policies, actions };
  }

  async create(user: AuthUser, b: Row, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    if (!(await this.db.one("SELECT 1 FROM cloud_accounts WHERE id = $1", [b.accountId]))) throw new BadRequestException({ error: "invalid_request", message: "Choose a cloud account.", fields: [{ field: "accountId", problem: "Unknown account." }] });
    if (b.poolId && !(await this.db.one("SELECT 1 FROM ip_pools WHERE id = $1 AND org_id IS NULL", [b.poolId]))) throw new BadRequestException({ error: "invalid_request", message: "Choose one of the platform's IP pools.", fields: [{ field: "poolId", problem: "Unknown pool." }] });
    try {
      const r = await this.db.one(
        `INSERT INTO scaling_policies (name, purpose, pool_id, account_id, region, size, hostname_pattern, emails_per_day, min_servers, max_servers, scale_up_pct, scale_down_pct, backlog_minutes, cooldown_minutes, mode, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [b.name, b.purpose, b.poolId ?? null, b.accountId, b.region || null, b.size || null, b.hostnamePattern, b.emailsPerDay, b.minServers, b.maxServers, b.scaleUpPct, b.scaleDownPct, b.backlogMinutes, b.cooldownMinutes, b.mode, user.id]);
      await this.audit.record({ actorId: user.id, action: "scaling.policy_created", target: b.name, detail: { mode: b.mode, min: b.minServers, max: b.maxServers }, ip });
      return r;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "23505") throw new ConflictException({ error: "name_taken", message: `There's already a policy called “${b.name}”.` });
      if (code === "23514") throw new BadRequestException({ error: "invalid_request", message: "Check the numbers: the maximum must be at least the minimum, scale-down below scale-up, and the host name pattern must contain {n}." });
      throw e;
    }
  }

  async update(user: AuthUser, id: string, b: { enabled?: boolean; mode?: "recommend" | "automatic"; minServers?: number; maxServers?: number; scaleUpPct?: number; scaleDownPct?: number }, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    try {
      const r = await this.db.one(
        `UPDATE scaling_policies SET enabled = coalesce($2, enabled), mode = coalesce($3, mode), min_servers = coalesce($4, min_servers), max_servers = coalesce($5, max_servers),
                scale_up_pct = coalesce($6, scale_up_pct), scale_down_pct = coalesce($7, scale_down_pct) WHERE id = $1 RETURNING name`,
        [id, b.enabled ?? null, b.mode ?? null, b.minServers ?? null, b.maxServers ?? null, b.scaleUpPct ?? null, b.scaleDownPct ?? null]);
      if (!r) throw new NotFoundException({ error: "not_found", message: "Policy not found." });
      await this.audit.record({ actorId: user.id, action: "scaling.policy_changed", target: r.name, detail: b, ip });
      return { ok: true };
    } catch (e) {
      if ((e as { code?: string }).code === "23514") throw new BadRequestException({ error: "invalid_request", message: "The maximum must be at least the minimum, and scale-down below scale-up." });
      throw e;
    }
  }

  async remove(user: AuthUser, id: string, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const r = await this.db.one("DELETE FROM scaling_policies WHERE id = $1 RETURNING name", [id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "Policy not found." });
    await this.audit.record({ actorId: user.id, action: "scaling.policy_removed", target: r.name, ip });
    return { ok: true, notice: "Servers it added stay; remove them under Cloud machines if they're no longer needed." };
  }

  /** The lane's servers, capacity and load right now. */
  async measure(p: Row): Promise<Measure> {
    const lane = p.pool_id
      ? "EXISTS (SELECT 1 FROM pool_ips i WHERE i.server_id = s.id AND i.pool_id = $1 AND i.status = 'active' AND i.deployed_at IS NOT NULL) AND $2::text IS NOT NULL"
      : "(s.purpose = $2 OR s.purpose = 'all' OR $2 = 'all') AND s.purpose <> 'mailboxes' AND $1::uuid IS NULL";
    const srv = (await this.db.query(
      `SELECT count(*) FILTER (WHERE s.draining_since IS NULL)::int AS n, count(*) FILTER (WHERE s.draining_since IS NOT NULL)::int AS draining,
              coalesce(sum((s.sizing->>'emailsPerDay')::numeric) FILTER (WHERE s.draining_since IS NULL), 0)::float8 / 24 AS cap
         FROM mail_servers s WHERE s.org_id IS NULL AND s.status IN ('deployed', 'degraded') AND ${lane}
          AND NOT EXISTS (SELECT 1 FROM relay_health h WHERE h.target = s.id::text AND h.down_until > now())`, [p.pool_id, p.purpose])).rows[0];
    const pending = (await this.db.one(
      `SELECT count(*)::int AS n FROM cloud_machines m LEFT JOIN mail_servers s ON s.id = m.server_id
        WHERE m.policy_id = $1 AND (m.status IN ('creating', 'booting') OR (m.status = 'registered' AND coalesce(s.status, 'draft') NOT IN ('deployed', 'degraded')))`, [p.id])).n;
    const mail = p.pool_id ? "x.pool = (SELECT name FROM ip_pools WHERE id = $1) AND $2::text IS NOT NULL"
      : "($2 = 'all' OR ($2 = 'marketing') = (x.campaign_id IS NOT NULL OR x.automation_id IS NOT NULL)) AND $1::uuid IS NULL";
    const load = (await this.db.query(
      `SELECT count(*) FILTER (WHERE x.status NOT IN ('queued', 'deferred', 'sending') AND x.relayed_via IS NOT NULL AND x.created_at > now() - interval '1 hour')::int AS handed,
              count(*) FILTER (WHERE x.status IN ('queued', 'deferred', 'sending') AND x.created_at < now() - make_interval(mins => $3) AND x.created_at > now() - interval '1 day')::int AS backlog
         FROM messages x WHERE x.created_at > now() - interval '1 day' AND ${mail}`,
      [p.pool_id, p.purpose, p.backlog_minutes])).rows[0];
    const cap = srv.cap as number;
    return { servers: srv.n, pending, draining: srv.draining, capacityPerHour: Math.round(cap), handedLastHour: load.handed, backlog: load.backlog,
      utilisation: cap > 0 ? ((load.handed + load.backlog) / cap) * 100 : null };
  }

  /** Measures and decides every enabled policy; acts in automatic mode, proposes in recommend mode. */
  async evaluateAll() {
    const ps = (await this.db.query("SELECT * FROM scaling_policies WHERE enabled")).rows;
    for (const p of ps) await this.evaluate(p).catch((e) => this.log.warn(`policy ${p.name}: ${(e as Error).message}`));
    await this.finishDrains();
    await this.trackRunning();
  }

  async evaluateNow(user: AuthUser, id: string) {
    await this.platform.require(user, "platform.infrastructure");
    const p = await this.db.one("SELECT * FROM scaling_policies WHERE id = $1", [id]);
    if (!p) throw new NotFoundException({ error: "not_found", message: "Policy not found." });
    return this.evaluate(p);
  }

  private async evaluate(p: Row) {
    const m = await this.measure(p);
    const last = await this.db.one("SELECT max(updated_at) AS at FROM scaling_actions WHERE policy_id = $1 AND status IN ('running', 'done')", [p.id]);
    const cooledDown = !last?.at || Date.now() - new Date(last.at).getTime() > p.cooldown_minutes * 60_000;
    const open = !!(await this.db.one("SELECT 1 FROM scaling_actions WHERE policy_id = $1 AND status IN ('proposed', 'running')", [p.id]));
    const removable = !!(await this.removableServer(p.id));
    const d = decide(p as Parameters<typeof decide>[0], m, { cooledDown, removable, open });
    await this.db.query("UPDATE scaling_policies SET last_eval = $2, last_eval_at = now() WHERE id = $1", [p.id, JSON.stringify({ ...m, decision: d })]);
    if (!d.direction) return { ...m, decision: d };
    const a = await this.db.one("INSERT INTO scaling_actions (policy_id, direction, status, reason, metrics) VALUES ($1,$2,$3,$4,$5) RETURNING id",
      [p.id, d.direction, p.mode === "automatic" ? "running" : "proposed", d.reason, JSON.stringify(m)]);
    await this.audit.record({ actorId: null, action: `scaling.${p.mode === "automatic" ? "started" : "proposed"}_${d.direction}`, target: p.name, detail: { reason: d.reason } });
    if (p.mode === "automatic") await this.execute(p, a.id, d.direction);
    return { ...m, decision: d, action: a.id };
  }

  private removableServer(policyId: string) {
    return this.db.one(
      `SELECT s.id, m.id AS machine_id FROM cloud_machines m JOIN mail_servers s ON s.id = m.server_id
        WHERE m.policy_id = $1 AND m.status = 'registered' AND s.status IN ('deployed', 'degraded') AND s.draining_since IS NULL ORDER BY m.created_at DESC LIMIT 1`, [policyId]);
  }

  private async execute(p: Row, actionId: string, direction: "up" | "down") {
    try {
      if (direction === "up") {
        const n = (await this.db.one("SELECT count(*)::int + 1 AS n FROM cloud_machines WHERE policy_id = $1", [p.id])).n;
        let host = p.hostname_pattern.replace("{n}", String(n));
        for (let k = n; await this.db.one("SELECT 1 FROM mail_servers WHERE hostname = $1 UNION SELECT 1 FROM cloud_machines WHERE hostname = $1 AND status <> 'removed'", [host]); k++) host = p.hostname_pattern.replace("{n}", String(k + 1));
        const r = await this.clouds.createMachine(null, { accountId: p.account_id, name: `${p.name} ${host.split(".")[0]}`, hostname: host, region: p.region ?? undefined, size: p.size ?? undefined,
          purpose: p.purpose === "all" ? "all" : p.purpose, emailsPerDay: p.emails_per_day, poolId: p.pool_id, autoDeploy: true, policyId: p.id }, null);
        await this.db.query("UPDATE scaling_actions SET machine_id = $2, detail = $3, updated_at = now() WHERE id = $1", [actionId, r.id, `Creating ${host}; it is checked and deployed once its DNS points at it.`]);
      } else {
        const s = await this.removableServer(p.id);
        if (!s) throw new Error("No server added by this policy can be removed now.");
        await this.db.query("UPDATE mail_servers SET draining_since = now() WHERE id = $1", [s.id]);
        await this.db.query("UPDATE scaling_actions SET server_id = $2, machine_id = $3, detail = 'Draining: no new mail goes to it; it is deleted once quiet.', updated_at = now() WHERE id = $1", [actionId, s.id, s.machine_id]);
      }
    } catch (e) {
      await this.db.query("UPDATE scaling_actions SET status = 'failed', detail = $2, updated_at = now() WHERE id = $1", [actionId, (e as Error).message ?? String(e)]);
    }
  }

  /** A person approves or dismisses a proposed action. */
  async decideAction(user: AuthUser, id: string, approve: boolean, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const a = await this.db.one("UPDATE scaling_actions SET status = $2, decided_by = $3, updated_at = now() WHERE id = $1 AND status = 'proposed' RETURNING policy_id, direction", [id, approve ? "running" : "dismissed", user.id]);
    if (!a) throw new ConflictException({ error: "not_proposed", message: "This action isn't waiting for a decision any more." });
    const p = await this.db.one("SELECT * FROM scaling_policies WHERE id = $1", [a.policy_id]);
    await this.audit.record({ actorId: user.id, action: approve ? "scaling.approved" : "scaling.dismissed", target: p.name, detail: { direction: a.direction }, ip });
    if (approve) await this.execute(p, id, a.direction);
    return this.db.one("SELECT id, status, detail FROM scaling_actions WHERE id = $1", [id]);
  }

  /** Draining servers with nothing in flight for a while: delete their machines. */
  private async finishDrains() {
    const rows = (await this.db.query(
      `SELECT x.id AS action, s.id AS server, m.id AS machine FROM scaling_actions x JOIN mail_servers s ON s.id = x.server_id JOIN cloud_machines m ON m.server_id = s.id
        WHERE x.status = 'running' AND x.direction = 'down' AND s.draining_since < now() - make_interval(mins => $1)
          AND NOT EXISTS (SELECT 1 FROM messages y WHERE y.relayed_via = s.id AND y.created_at > now() - make_interval(mins => $1))`, [DRAIN_QUIET_MINUTES])).rows;
    for (const r of rows) {
      try {
        await this.clouds.removeMachine(null, r.machine, null);
        await this.db.query("UPDATE scaling_actions SET status = 'done', detail = 'Drained and deleted at the provider.', updated_at = now() WHERE id = $1", [r.action]);
      } catch (e) {
        await this.db.query("UPDATE scaling_actions SET detail = $2, updated_at = now() WHERE id = $1", [r.action, `Couldn't delete yet: ${(e as Error).message}`]);
      }
    }
  }

  /** Scale-ups finish when their server is deployed (or fail with the machine). */
  private async trackRunning() {
    await this.db.query(
      `UPDATE scaling_actions x SET status = CASE WHEN m.status = 'failed' THEN 'failed' ELSE 'done' END,
              detail = CASE WHEN m.status = 'failed' THEN 'The machine failed: ' || coalesce(m.error, '') ELSE 'Server deployed and taking mail.' END, updated_at = now()
         FROM cloud_machines m LEFT JOIN mail_servers s ON s.id = m.server_id
        WHERE x.machine_id = m.id AND x.status = 'running' AND x.direction = 'up' AND (m.status = 'failed' OR s.status = 'deployed')`);
  }
}

@Injectable()
export class AutoscaleWorker implements OnModuleDestroy {
  private log = new Logger("Autoscale");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private s: AutoscaleService) {}
  start(intervalMs = 60_000) { this.timer = setInterval(() => void this.tick(), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.running) return;
    this.running = true;
    try { await this.s.evaluateAll(); } catch (e) { this.log.error(e); } finally { this.running = false; }
  }
}
