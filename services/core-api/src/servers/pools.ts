/**
 * IP pools and relay failover.
 *
 * A pool is a named group of sending addresses on SampMail's mail servers (one address per server). The platform
 * team manages pools; organisations see the pools they may use and pick one per module. For each message the
 * delivery worker picks the pool (the module's, else the organisation's dedicated pool, else by kind: OTP,
 * transactional, marketing), then a deployed server that has a working address in it, marks the message with
 * X-SampMail-Pool so Postfix there sends from that address, and fails over to the next server when one doesn't
 * answer. Addresses found on a blocklist are taken out of use until they're clean again.
 */
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, Param, ParseUUIDPipe, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { isIPv4 } from "node:net";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { CONFIG, type Config } from "../config.js";
import { Db } from "../db/db.service.js";
import { DNS_RESOLVER } from "../domains/domains.service.js";
import type { DnsResolver } from "../domains/dns-checker.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { PlatformAccess } from "../platform/staff.js";
import { blocklisted } from "./validate.js";

export type Purpose = "otp" | "transactional" | "marketing" | "dedicated";
export interface RelayTarget { key: string; serverId: string | null; host: string; servername: string; port: number }
export interface Route { pool: string | null; targets: RelayTarget[] }

/** How long a relay that didn't answer is skipped. */
const DOWN_MS = 2 * 60_000;

@Injectable()
export class PoolsService implements OnModuleDestroy {
  private log = new Logger("Pools");
  private timer: NodeJS.Timeout | null = null;
  constructor(private db: Db, private audit: AuditService, private access: AccessService, private platform: PlatformAccess,
    @Inject(CONFIG) private config: Config, @Inject(DNS_RESOLVER) private dns: DnsResolver) {}

  /* ---------- platform team: pools and their addresses ---------- */

  async list(user: AuthUser) {
    await this.platform.require(user, "platform.infrastructure");
    return this.pools(null, true);
  }

  private async pools(orgId: string | null, all: boolean) {
    const pools = (await this.db.query(
      `SELECT p.id, p.org_id, o.name AS org_name, p.name, p.purpose, p.description, p.created_at,
              (SELECT count(*)::int FROM mail_modules m WHERE m.pool_id = p.id) AS modules
         FROM ip_pools p LEFT JOIN organisations o ON o.id = p.org_id
        WHERE $1 OR p.org_id IS NULL OR p.org_id = $2 ORDER BY p.org_id NULLS FIRST, p.name`, [all, orgId])).rows;
    const ips = (await this.db.query(
      `SELECT i.id, i.pool_id, i.server_id, s.name AS server_name, s.hostname::text AS server_hostname, s.status AS server_status, host(i.ip) AS ip, i.ehlo::text AS ehlo,
              i.status, i.listed_on, i.note, i.deployed_at, i.last_checked_at
         FROM pool_ips i JOIN mail_servers s ON s.id = i.server_id ORDER BY s.name`)).rows;
    return pools.map((p) => ({ ...p, ips: ips.filter((i) => i.pool_id === p.id).map((i) => ({ ...i, in_use: i.status === "active" && !!i.deployed_at && ["deployed", "degraded"].includes(i.server_status) })) }));
  }

  async create(user: AuthUser, b: { name: string; purpose: Purpose; description?: string; orgId?: string | null }, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    if ((b.purpose === "dedicated") !== !!b.orgId) throw new BadRequestException({ error: "invalid_request", message: "A dedicated pool belongs to one organisation; shared pools to none.", fields: [{ field: "orgId", problem: b.purpose === "dedicated" ? "Choose the organisation." : "Only dedicated pools have one." }] });
    if (b.orgId && !(await this.db.one("SELECT 1 FROM organisations WHERE id = $1", [b.orgId]))) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    try {
      const p = await this.db.one("INSERT INTO ip_pools (org_id, name, purpose, description) VALUES ($1,$2,$3,$4) RETURNING id", [b.orgId ?? null, b.name, b.purpose, b.description ?? ""]);
      await this.audit.record({ orgId: b.orgId ?? null, actorId: user.id, action: "pool.created", target: b.name, detail: { purpose: b.purpose }, ip });
      return (await this.pools(null, true)).find((x) => x.id === p.id);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "name_taken", message: `There's already a pool called ${b.name}.`, fields: [{ field: "name", problem: "Already used." }] });
      throw e;
    }
  }

  async remove(user: AuthUser, id: string, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const p = await this.db.one("DELETE FROM ip_pools WHERE id = $1 RETURNING name, org_id", [id]);
    if (!p) throw new NotFoundException({ error: "not_found", message: "Pool not found." });
    await this.audit.record({ orgId: p.org_id, actorId: user.id, action: "pool.removed", target: p.name, ip });
    return { ok: true, notice: "Modules that used it now use the default pool for their kind of mail. Deploy the servers that had its addresses to remove them there." };
  }

  async addIp(user: AuthUser, poolId: string, b: { serverId: string; ip: string; ehlo: string }, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const p = await this.db.one("SELECT id, name, org_id FROM ip_pools WHERE id = $1", [poolId]);
    if (!p) throw new NotFoundException({ error: "not_found", message: "Pool not found." });
    const s = await this.db.one("SELECT id, org_id, hostname::text AS hostname FROM mail_servers WHERE id = $1", [b.serverId]);
    if (!s) throw new NotFoundException({ error: "not_found", message: "Server not found." });
    if (s.org_id && s.org_id !== p.org_id) throw new BadRequestException({ error: "invalid_request", message: "That server belongs to another organisation.", fields: [{ field: "serverId", problem: "Not usable for this pool." }] });
    try {
      await this.db.query("INSERT INTO pool_ips (pool_id, server_id, ip, ehlo) VALUES ($1,$2,$3,$4)", [poolId, b.serverId, b.ip, b.ehlo]);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "taken", message: "That address is already in a pool, or this server already has an address in this pool." });
      throw e;
    }
    await this.audit.record({ orgId: p.org_id, actorId: user.id, action: "pool.ip_added", target: p.name, detail: { ip: b.ip, server: s.hostname }, ip });
    return { pools: await this.pools(null, true), notice: `Deploy ${s.hostname} to start sending from ${b.ip}. Until then the address isn't used.` };
  }

  async setIp(user: AuthUser, ipId: string, b: { status: "active" | "paused"; note?: string | null }, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const r = await this.db.one("UPDATE pool_ips SET status = $2, note = $3 WHERE id = $1 AND (status <> 'listed' OR $2 = 'paused') RETURNING host(ip) AS ip", [ipId, b.status, b.note ?? null]);
    if (!r) throw new ConflictException({ error: "listed", message: "This address is on a blocklist. SampMail turns it back on by itself once it's clean; you can only pause it." });
    await this.audit.record({ actorId: user.id, action: b.status === "paused" ? "pool.ip_paused" : "pool.ip_resumed", target: r.ip, detail: { note: b.note ?? null }, ip });
    return this.pools(null, true);
  }

  async removeIp(user: AuthUser, ipId: string, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const r = await this.db.one("DELETE FROM pool_ips WHERE id = $1 RETURNING host(ip) AS ip", [ipId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "Address not found." });
    await this.audit.record({ actorId: user.id, action: "pool.ip_removed", target: r.ip, ip });
    return this.pools(null, true);
  }

  /* ---------- organisations: which pools they can use, per module ---------- */

  async orgPools(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.pools(orgId, false)).map((p) => ({ id: p.id, name: p.name, purpose: p.purpose, description: p.description, dedicated: p.org_id === orgId,
      addresses: p.ips.filter((i: { in_use: boolean }) => i.in_use).length }));
  }

  async setModulePool(user: AuthUser, orgId: string, moduleId: string, poolId: string | null, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageModules, { type: "module", id: moduleId });
    if (poolId && !(await this.db.one("SELECT 1 FROM ip_pools WHERE id = $1 AND (org_id IS NULL OR org_id = $2)", [poolId, orgId]))) {
      throw new BadRequestException({ error: "invalid_request", message: "That pool isn't available to this organisation.", fields: [{ field: "poolId", problem: "Not available." }] });
    }
    const m = await this.db.one("UPDATE mail_modules SET pool_id = $3 WHERE id = $1 AND org_id = $2 RETURNING slug", [moduleId, orgId, poolId]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Module not found." });
    await this.audit.record({ orgId, actorId: user.id, action: "module.pool_changed", target: m.slug, detail: { poolId }, ip });
    return { moduleId, poolId };
  }

  /* ---------- servers: what to deploy, and what was deployed ---------- */

  async poolsForServer(serverId: string) {
    return (await this.db.query("SELECT p.name, host(i.ip) AS ip, i.ehlo::text AS ehlo FROM pool_ips i JOIN ip_pools p ON p.id = i.pool_id WHERE i.server_id = $1 ORDER BY p.name", [serverId])).rows;
  }

  /** After a deploy succeeded: the addresses it set up are now in use. */
  async markDeployed(serverId: string, names: string[]) {
    await this.db.query("UPDATE pool_ips i SET deployed_at = now() FROM ip_pools p WHERE p.id = i.pool_id AND i.server_id = $1 AND p.name = ANY($2)", [serverId, names]);
  }

  /* ---------- the delivery worker's choice ---------- */

  /** The pool for a message and the relays to try, best first. */
  async route(m: { id: string; org_id: string; module_id: string | null; campaign_id: string | null; automation_id: string | null; expires_at: Date | null }): Promise<Route> {
    const otp = !!m.expires_at || !!(await this.db.one(
      "SELECT 1 FROM messages x JOIN mail_templates t ON t.module_id = x.module_id AND t.slug = x.template_slug WHERE x.id = $1 AND t.kind = 'otp'", [m.id]));
    const want: Purpose = m.campaign_id || m.automation_id ? "marketing" : otp ? "otp" : "transactional";
    let pool: string | null = (await this.db.one(
      `SELECT p.name FROM ip_pools p
        WHERE p.id = (SELECT pool_id FROM mail_modules WHERE id = $2)
           OR (p.org_id = $1 AND p.purpose = 'dedicated')
           OR (p.org_id IS NULL AND p.purpose = ANY($3))
        ORDER BY p.id = (SELECT pool_id FROM mail_modules WHERE id = $2) DESC NULLS LAST, (p.purpose = 'dedicated') DESC, array_position($3, p.purpose), p.name
        LIMIT 1`, [m.org_id, m.module_id, want === "otp" ? ["otp", "transactional"] : [want]]))?.name ?? null;

    const sending = (withPool: string | null) => this.db.query(
      `SELECT DISTINCT s.id, host(s.ipv4) AS ip, s.hostname::text AS hostname, s.relay_port
         FROM mail_servers s
         ${withPool ? "JOIN pool_ips i ON i.server_id = s.id AND i.status = 'active' AND i.deployed_at IS NOT NULL JOIN ip_pools p ON p.id = i.pool_id AND p.name = $2" : ""}
        WHERE s.status IN ('deployed', 'degraded') AND s.purpose <> 'mailboxes' AND s.draining_since IS NULL AND (s.org_id IS NULL OR s.org_id = $1)`,
      withPool ? [m.org_id, withPool] : [m.org_id]).then((r) => r.rows);
    let servers = await sending(pool);
    // No server can send from that pool right now (not deployed yet, paused, blocklisted): send without one.
    if (pool && !servers.length) { pool = null; servers = await sending(null); }
    const down = new Set((await this.db.query("SELECT target FROM relay_health WHERE down_until > now()")).rows.map((r) => r.target));
    // Spread messages over the servers (stable per message), healthy ones first.
    const h = parseInt(m.id.replace(/-/g, "").slice(0, 8), 16);
    const ordered = servers.map((s, i) => ({ s, k: (i + h) % Math.max(servers.length, 1) })).sort((a, b) => a.k - b.k).map((x) => x.s);
    const targets: RelayTarget[] = ordered.map((s) => ({ key: s.id, serverId: s.id, host: s.ip, servername: s.hostname, port: s.relay_port }));
    const r = this.config.relay;
    if (r) targets.push({ key: "env", serverId: null, host: r.host, servername: r.host, port: r.port });
    // Relays that just failed are skipped while any other can take the mail; if all failed, all are tried again.
    const healthy = targets.filter((t) => !down.has(t.key));
    return { pool, targets: healthy.length ? healthy : targets };
  }

  async relayFailed(key: string, error: string) {
    await this.db.query(
      `INSERT INTO relay_health (target, down_until, failures, last_error, updated_at) VALUES ($1, now() + make_interval(secs => $2), 1, $3, now())
       ON CONFLICT (target) DO UPDATE SET down_until = EXCLUDED.down_until, failures = relay_health.failures + 1, last_error = $3, updated_at = now()`, [key, DOWN_MS / 1000, error.slice(0, 500)]);
  }
  async relayWorked(key: string) {
    await this.db.query("UPDATE relay_health SET down_until = NULL, failures = 0, updated_at = now() WHERE target = $1 AND (down_until IS NOT NULL OR failures > 0)", [key]);
  }

  /* ---------- blocklists ---------- */

  startBlocklistChecks(minutes = this.config.serverChecks?.blocklistMinutes ?? 60) {
    if (minutes > 0) this.timer = setInterval(() => void this.checkBlocklists().catch((e) => this.log.error(e)), minutes * 60_000);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** Takes listed addresses out of use and puts them back once clean. Returns what changed. */
  async checkBlocklists() {
    const zones = this.config.serverChecks?.dnsbl ?? [];
    const changed: { ip: string; status: string; listedOn: string[] }[] = [];
    if (!zones.length || !this.dns.resolve4) return changed;
    for (const i of (await this.db.query("SELECT i.id, host(i.ip) AS ip, i.status, p.name AS pool, p.org_id FROM pool_ips i JOIN ip_pools p ON p.id = i.pool_id WHERE i.status <> 'paused'")).rows) {
      if (!isIPv4(i.ip)) continue;
      const { listed } = await blocklisted(this.dns, i.ip, zones);
      const next = listed.length ? "listed" : "active";
      await this.db.query("UPDATE pool_ips SET status = $2, listed_on = $3, last_checked_at = now() WHERE id = $1", [i.id, next, listed]);
      if (next !== i.status) {
        changed.push({ ip: i.ip, status: next, listedOn: listed });
        await this.audit.record({ orgId: i.org_id, actorId: null, action: next === "listed" ? "pool.ip_listed" : "pool.ip_delisted", target: i.ip, detail: { pool: i.pool, listedOn: listed } });
        this.log.warn(next === "listed" ? `${i.ip} (${i.pool}) is listed on ${listed.join(", ")}: taken out of use.` : `${i.ip} (${i.pool}) is clean again: back in use.`);
      }
    }
    return changed;
  }
}

const name = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,30}$/, "Use 2-31 lowercase letters, digits or dashes.");
const CreateBody = z.object({ name, purpose: z.enum(["otp", "transactional", "marketing", "dedicated"]), description: z.string().trim().max(300).optional(), orgId: z.uuid().nullish() });
const IpBody = z.object({ serverId: z.uuid("Choose a server."), ip: z.string().trim().refine((v) => isIPv4(v), "Enter an IPv4 address."), ehlo: z.string().trim().toLowerCase().regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Enter the host name this address introduces itself with (its reverse DNS).") });
const IpState = z.object({ status: z.enum(["active", "paused"]), note: z.string().trim().max(300).nullish() });
const ModulePool = z.object({ poolId: z.uuid().nullable() });
const uuid = new ParseUUIDPipe();

@Controller("platform/pools")
export class PlatformPoolsController {
  constructor(private p: PoolsService) {}
  @Get() list(@CurrentUser() u: AuthUser) { return this.p.list(u); }
  @Post() create(@CurrentUser() u: AuthUser, @Body(new Zod(CreateBody)) b: z.infer<typeof CreateBody>, @Req() r: Request) { return this.p.create(u, b, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.p.remove(u, id, clientIp(r)); }
  @Post(":id/ips") addIp(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(IpBody)) b: z.infer<typeof IpBody>, @Req() r: Request) { return this.p.addIp(u, id, b, clientIp(r)); }
  @Put("ips/:ipId") setIp(@CurrentUser() u: AuthUser, @Param("ipId", uuid) id: string, @Body(new Zod(IpState)) b: z.infer<typeof IpState>, @Req() r: Request) { return this.p.setIp(u, id, b, clientIp(r)); }
  @Delete("ips/:ipId") removeIp(@CurrentUser() u: AuthUser, @Param("ipId", uuid) id: string, @Req() r: Request) { return this.p.removeIp(u, id, clientIp(r)); }
}

@Controller("orgs/:orgId")
export class OrgPoolsController {
  constructor(private p: PoolsService) {}
  @Get("pools") list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.p.orgPools(u, o); }
  @Put("modules/:moduleId/pool") set(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("moduleId", uuid) m: string, @Body(new Zod(ModulePool)) b: z.infer<typeof ModulePool>, @Req() r: Request) { return this.p.setModulePool(u, o, m, b.poolId, clientIp(r)); }
}
