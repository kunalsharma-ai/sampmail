import { Injectable } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import type { AuthUser } from "../common/auth.js";
import { PlatformAccess } from "../platform/staff.js";

/**
 * Infrastructure digital twin: a model of the platform's sending servers built from SampMail's own records (servers,
 * their pool addresses, planned capacity, health, and the mail each pool really carried in the last 7 days), and a
 * simulator that answers "what if": a server fails, traffic grows, an address gets blocklisted, a server is added.
 *
 * Lanes are the platform's IP pools plus "shared" (mail with no pool, which every sending server can carry). Each
 * server's planned capacity per hour (the wizard's emails per day / 24) is split evenly over the lanes it serves.
 * Demand is the busiest hour of the last 7 days for each lane. A pool that loses all its servers falls back to shared
 * sending, as the router does. Nothing here touches a server: it is arithmetic on a copy.
 */

export interface TwinServer { id: string; hostname: string; status: string; capacityPerHour: number; ips: { ip: string; pool: string; status: string }[]; draining: boolean; healthy: boolean; isolated?: boolean }
export interface TwinModel { lanes: { name: string; peakPerHour: number; lastHour: number }[]; servers: TwinServer[] }
export interface Scenario { serversDown?: string[]; trafficFactor?: number; ipsListed?: string[]; addServers?: { pool: string | null; emailsPerDay: number }[] }
export interface LaneResult { name: string; servers: number; capacityPerHour: number; demandPerHour: number; utilisation: number | null; status: "ok" | "tight" | "over" | "fallback" | "idle"; note: string }
export interface TwinResult { lanes: LaneResult[]; recommendations: string[] }

export const SHARED = "shared";
const TIGHT = 75;

/** Runs a scenario against the model. Pure, so it's unit tested. */
export function simulate(model: TwinModel, sc: Scenario = {}): TwinResult {
  const factor = sc.trafficFactor ?? 1;
  const down = new Set(sc.serversDown ?? []);
  const listed = new Set(sc.ipsListed ?? []);
  // Servers self-healing took out of sending carry nothing until they're back.
  const servers = model.servers.filter((s) => !down.has(s.id) && !s.draining && !s.isolated).map((s) => ({
    hostname: s.hostname, capacity: s.capacityPerHour,
    pools: [...new Set(s.ips.filter((i) => i.status === "active" && !listed.has(i.ip)).map((i) => i.pool))],
  }));
  for (const [n, a] of (sc.addServers ?? []).entries()) servers.push({ hostname: `new server ${n + 1}`, capacity: a.emailsPerDay / 24, pools: a.pool ? [a.pool] : [] });

  const names = [...new Set([...model.lanes.map((l) => l.name), ...servers.flatMap((s) => s.pools), SHARED])];
  const cap = new Map(names.map((n) => [n, 0]));
  const count = new Map(names.map((n) => [n, 0]));
  for (const s of servers) {
    const lanes = [...s.pools, SHARED];
    for (const l of lanes) { cap.set(l, cap.get(l)! + s.capacity / lanes.length); count.set(l, count.get(l)! + 1); }
  }
  const demand = new Map(names.map((n) => [n, (model.lanes.find((l) => l.name === n)?.peakPerHour ?? 0) * factor]));
  const fallback = new Set<string>();
  for (const n of names) if (n !== SHARED && count.get(n) === 0 && demand.get(n)! > 0) { fallback.add(n); demand.set(SHARED, demand.get(SHARED)! + demand.get(n)!); }

  const lanes: LaneResult[] = names.map((n) => {
    const c = cap.get(n)!, d = demand.get(n)!;
    if (fallback.has(n)) return { name: n, servers: 0, capacityPerHour: 0, demandPerHour: Math.round(d), utilisation: null, status: "fallback", note: `No server can send from ${n}: its ${Math.round(d)}/hour go out as shared sending, without the pool's addresses.` };
    const u = c > 0 ? (d / c) * 100 : d > 0 ? Infinity : null;
    const status: LaneResult["status"] = u === null ? "idle" : u > 100 ? "over" : u >= TIGHT ? "tight" : "ok";
    const note = u === null ? "No servers and no mail." : u === Infinity ? `${Math.round(d)}/hour and no server.` : `${Math.round(u)}% of planned capacity at the busiest hour.`;
    return { name: n, servers: count.get(n)!, capacityPerHour: Math.round(c), demandPerHour: Math.round(d), utilisation: u === null || u === Infinity ? null : Math.round(u), status, note };
  });

  const rec: string[] = [];
  // A typical server's capacity: the ones left, else the ones the model started with.
  const pool = servers.length ? servers.map((s) => s.capacity) : model.servers.map((s) => s.capacityPerHour);
  const perServer = pool.length ? pool.reduce((a, c) => a + c, 0) / pool.length : 1000;
  for (const l of lanes) {
    if (l.status === "over") {
      const short = l.demandPerHour - l.capacityPerHour;
      // A pool server also carries shared mail, so it gives the pool about half its capacity.
      const per = l.name === SHARED && l.servers === 0 ? perServer : perServer / 2;
      const n = Math.max(1, Math.ceil(short / Math.max(per, 1)));
      rec.push(`${l.name}: ${short}/hour over planned capacity at the busiest hour. Add ${n} server${n === 1 ? "" : "s"} to it, or move some senders to another pool.`);
    } else if (l.status === "tight") rec.push(`${l.name}: ${l.utilisation}% of capacity at the busiest hour; little room for growth or a failure.`);
    else if (l.status === "fallback") rec.push(`${l.name}: give it a server again (or unlist its address) so its senders keep their own reputation.`);
  }
  return { lanes, recommendations: rec };
}

/** Which single server failure would push a lane over capacity or out of its pool. */
export function weakPoints(model: TwinModel): { server: string; hostname: string; effect: string }[] {
  const out: { server: string; hostname: string; effect: string }[] = [];
  for (const s of model.servers.filter((x) => !x.draining && !x.isolated)) {
    const r = simulate(model, { serversDown: [s.id] });
    const bad = r.lanes.filter((l) => l.status === "over" || l.status === "fallback");
    if (bad.length) out.push({ server: s.id, hostname: s.hostname, effect: bad.map((l) => l.status === "fallback" || l.servers === 0 ? `${l.name} loses its last server` : `${l.name} goes to ${l.utilisation}%`).join("; ") });
  }
  return out;
}

@Injectable()
export class TwinService {
  constructor(private db: Db, private platform: PlatformAccess) {}

  async model(): Promise<TwinModel> {
    const servers = (await this.db.query(
      `SELECT s.id, s.hostname::text AS hostname, s.status, coalesce((s.sizing->>'emailsPerDay')::numeric, 0)::float8 / 24 AS cap, s.draining_since IS NOT NULL AS draining, EXISTS (SELECT 1 FROM pool_ips i WHERE i.server_id = s.id AND i.paused_by_healing) AS isolated,
              coalesce((SELECT json_agg(json_build_object('ip', host(i.ip), 'pool', p.name, 'status', i.status)) FROM pool_ips i JOIN ip_pools p ON p.id = i.pool_id
                         WHERE i.server_id = s.id AND p.org_id IS NULL AND i.deployed_at IS NOT NULL), '[]') AS ips
         FROM mail_servers s WHERE s.org_id IS NULL AND s.status IN ('deployed', 'degraded') AND s.purpose <> 'mailboxes' ORDER BY s.hostname`)).rows;
    const lanes = (await this.db.query(
      `WITH h AS (SELECT coalesce(x.pool, $1) AS lane, date_trunc('hour', x.created_at) AS hr, count(*) AS n
                    FROM messages x WHERE x.created_at > now() - interval '7 days' AND x.relayed_via IS NOT NULL GROUP BY 1, 2)
       SELECT lane AS name, max(n)::int AS peak, coalesce(max(n) FILTER (WHERE hr >= date_trunc('hour', now() - interval '1 hour')), 0)::int AS last
         FROM h GROUP BY lane
       UNION ALL SELECT name, 0, 0 FROM ip_pools p WHERE p.org_id IS NULL AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.pool = p.name AND x.created_at > now() - interval '7 days' AND x.relayed_via IS NOT NULL)
       ORDER BY 1`, [SHARED])).rows;
    return {
      lanes: lanes.map((l) => ({ name: l.name, peakPerHour: l.peak, lastHour: l.last })),
      servers: servers.map((s) => ({ id: s.id, hostname: s.hostname, status: s.status, capacityPerHour: Math.round(s.cap), ips: s.ips, draining: s.draining, isolated: s.isolated, healthy: s.status === "deployed" })),
    };
  }

  async get(user: AuthUser) {
    await this.platform.require(user, "platform.infrastructure");
    const model = await this.model();
    return { model, now: simulate(model), weakPoints: weakPoints(model) };
  }

  async run(user: AuthUser, sc: Scenario) {
    await this.platform.require(user, "platform.infrastructure");
    const model = await this.model();
    return { before: simulate(model), after: simulate(model, sc), scenario: sc };
  }
}
