import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Headers, HttpCode, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Req, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import { isIPv4, isIPv6 } from "node:net";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { open, seal } from "../crypto/secretbox.js";
import { sha256 } from "../crypto/tokens.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { PlatformAccess } from "../platform/staff.js";
import { DNS_RESOLVER } from "../domains/domains.service.js";
import { namedSpfTerm, type DnsResolver } from "../domains/dns-checker.js";
import { recommend, type Recommendation, type WizardAnswers } from "./recommend.js";
import { fingerprint, OpenSshRemote, type Remote, type Target } from "./remote.js";
import { validateServer, type Check } from "./validate.js";
import { PoolsService } from "./pools.js";
import { AnsibleRunner } from "./provision.js";
import { imapsGreeting, smtpTls } from "./probes.js";
import { applyProvider, ProvidersService } from "./providers.js";

export const REMOTE = Symbol("REMOTE");

/** Who is acting: SampMail's platform team on its own servers (orgId null), or an organisation on its own servers. */
type Scope = { orgId: string | null };
type Row = Record<string, any>;
const VALIDATION_HOURS = 24;

const COLS = `id, org_id, name, kind, hosting, region, purpose, hostname::text AS hostname, host(ipv4) AS ipv4, host(ipv6) AS ipv6, ssh_port, ssh_user, ssh_public_key,
  ssh_host_key, relay_port, provider_id, provider_inputs, ARRAY(SELECT host(x) FROM unnest(extra_ipv4) x) AS extra_ipv4, ptr_host::text AS ptr_host, mx_host::text AS mx_host, sizing, domains, security, config, config_version, deployed_version, status, last_validation, validated_at, last_health, last_health_at, created_at, deployed_at`;

@Injectable()
export class ServersService implements OnModuleInit, OnModuleDestroy {
  private log = new Logger("Servers");
  private runner: AnsibleRunner | null;
  private timer: NodeJS.Timeout | null = null;
  private active = new Set<Promise<unknown>>();

  constructor(private db: Db, private audit: AuditService, private access: AccessService, private platform: PlatformAccess, private pools: PoolsService, private providers: ProvidersService,
    @Inject(CONFIG) private config: Config, @Inject(DNS_RESOLVER) private dns: DnsResolver, @Inject(REMOTE) private remote: Remote) {
    this.runner = config.provisioning ? new AnsibleRunner(config.provisioning, remote) : null;
  }

  async onModuleInit() {
    // Runs whose API server stopped (restart, crash) can't finish: close them honestly.
    const stale = (await this.db.query("UPDATE server_runs SET status = 'failed', finished_at = now(), log = log || $1 WHERE status = 'running' AND heartbeat_at < now() - interval '3 minutes' RETURNING server_id, kind",
      ["\n[SampMail] This run stopped because the API server running it went away. Nothing after this line happened.\n"])).rows;
    for (const r of stale) await this.db.query(`UPDATE mail_servers SET status = CASE WHEN $2 = 'validate' THEN 'draft' WHEN $2 IN ('deploy', 'rollback') THEN 'failed' ELSE status END WHERE id = $1 AND status IN ('validating', 'deploying')`, [r.server_id, r.kind]);
  }

  startHealthChecks() {
    const m = this.config.serverChecks?.healthMinutes ?? 0;
    if (m > 0) this.timer = setInterval(() => void this.healthAll().catch((e) => this.log.error(e)), m * 60_000);
  }
  async onModuleDestroy() { if (this.timer) clearInterval(this.timer); await Promise.allSettled([...this.active]); }

  /** Waits for background runs (tests). */
  async settle() { while (this.active.size) await Promise.allSettled([...this.active]); }

  private async guard(user: AuthUser, scope: Scope, id?: string) {
    if (scope.orgId === null) await this.platform.require(user, "platform.infrastructure");
    else if (id) await this.access.requireOn(user, scope.orgId, CAN.manageServers, { type: "server", id });
    else await this.access.require(user, scope.orgId, CAN.manageServers);
  }

  private async row(scope: Scope, id: string): Promise<Row> {
    const s = await this.db.one(`SELECT ${COLS}, ssh_private_enc FROM mail_servers WHERE id = $1 AND org_id IS NOT DISTINCT FROM $2`, [id, scope.orgId]);
    if (!s) throw new NotFoundException({ error: "not_found", message: "Server not found." });
    return s;
  }

  private view(s: Row) {
    const { ssh_private_enc: _, ...rest } = s;
    void _;
    return { ...rest, ssh_host_fingerprint: s.ssh_host_key ? fingerprint(s.ssh_host_key) : null, can_deploy: this.deployBlocker(s) === null, deploy_blocker: this.deployBlocker(s),
      setup: { authorizedKey: s.ssh_public_key, sudoLine: s.ssh_user === "root" ? null : `${s.ssh_user} ALL=(ALL) NOPASSWD:ALL` } };
  }

  private deployBlocker(s: Row): string | null {
    if (!this.runner) return "Deploying isn't set up on this SampMail server (MAIL_DB_PASSWORD and the other provisioning settings). The wizard can still plan and check servers.";
    if (s.status === "deploying") return "A deploy is running.";
    if (!s.validated_at || !["validated", "deployed", "failed", "degraded"].includes(s.status)) return "Run the checks first; a server can only be deployed when none of them failed.";
    if (Date.now() - new Date(s.validated_at).getTime() > VALIDATION_HOURS * 3600_000) return `The last successful checks are more than ${VALIDATION_HOURS} hours old. Run them again.`;
    return null;
  }

  /** Fills the server's region, addresses and names from the chosen hosting provider's inputs. */
  private async withProvider(a: WizardAnswers): Promise<WizardAnswers> {
    if (!a.providerId) {
      if (!a.hosting || a.hosting.length < 2) throw new BadRequestException({ error: "invalid_request", message: "Choose a hosting provider, or type its name.", fields: [{ field: "hosting", problem: "Choose or type a provider." }] });
      return { ...a, providerInputs: {}, extraIpv4: [], ptrHost: null, mxHost: null, provider: null };
    }
    const p = await this.providers.find(a.providerId);
    const r = applyProvider(p, a.providerInputs ?? {}, { ipv4: a.ipv4, hostname: a.hostname, allowPrivate: this.config.allowPrivateWebhooks });
    return { ...a, hosting: r.hosting, region: r.region, ipv6: r.ipv6, extraIpv4: r.extraIpv4, ptrHost: r.ptrHost, mxHost: r.mxHost, providerInputs: r.inputs,
      provider: { name: p.name, ptrHelp: p.ptrHelp, port25: p.port25, notes: p.notes } };
  }

  /** The sending server's name instead of its bare address, where a mail host has it. */
  private async spfInclude() {
    return (await namedSpfTerm(this.dns, this.config.mail.spfInclude, this.config.mail.mxHosts)) ?? this.config.mail.spfInclude;
  }

  /** The wizard's "Review recommended configuration" step: nothing is saved. */
  async plan(user: AuthUser, scope: Scope, given: WizardAnswers) {
    await this.guard(user, scope);
    const a = await this.withProvider(given);
    await this.checkDomains(scope, a.domains);
    return recommend(a, { spfInclude: await this.spfInclude() });
  }

  private async checkDomains(scope: Scope, domains: string[]) {
    if (scope.orgId === null || !domains.length) return;
    const found = (await this.db.query("SELECT name::text AS name FROM domains WHERE org_id = $1 AND name = ANY($2::citext[])", [scope.orgId, domains])).rows.map((r) => r.name.toLowerCase());
    const missing = domains.filter((d) => !found.includes(d.toLowerCase()));
    if (missing.length) throw new BadRequestException({ error: "unknown_domain", message: `Connect these domains under Domains first: ${missing.join(", ")}.`, fields: [{ field: "domains", problem: "Not connected to this organisation." }] });
  }

  async list(user: AuthUser, scope: Scope) {
    await this.guard(user, scope);
    const limit = scope.orgId ? await this.access.scopeOf(user, scope.orgId, "server") : null;
    const rows = (await this.db.query(`SELECT ${COLS} FROM mail_servers WHERE org_id IS NOT DISTINCT FROM $1 ORDER BY name`, [scope.orgId])).rows;
    return rows.filter((r) => !limit || limit.includes(r.id)).map((r) => this.view(r));
  }

  /**
   * Adds a server from the wizard's answers. `user` null: SampMail itself (a machine it created in a cloud account),
   * which brings the key pair the machine was created with.
   */
  async create(user: AuthUser | null, scope: Scope, given: WizardAnswers, ip: string | null, opts: { keys?: { publicKey: string; privateKey: string }; cloudMachineId?: string } = {}) {
    if (user) await this.guard(user, scope);
    const a = await this.withProvider(given);
    await this.checkDomains(scope, a.domains);
    const rec = recommend(a, { spfInclude: await this.spfInclude() });
    const keys = opts.keys ?? await this.remote.newKeyPair(`sampmail-${a.hostname}`);
    const config = { answers: a, recommendation: rec };
    try {
      const s = await this.db.tx(async (c) => {
        const row = (await c.query(
          `INSERT INTO mail_servers (org_id, name, kind, hosting, region, purpose, hostname, ipv4, ipv6, ssh_port, ssh_user, ssh_public_key, ssh_private_enc, sizing, domains, security, config, created_by, cloud_machine_id,
                                     provider_id, provider_inputs, extra_ipv4, ptr_host, mx_host)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending',$13,$14,$15,$16,$17,$18,$19,$20,$21::inet[],$22,$23) RETURNING id`,
          [scope.orgId, a.name, a.kind, a.hosting, a.region, a.purpose, a.hostname, a.ipv4, a.ipv6 ?? null, a.sshPort, a.sshUser, keys.publicKey,
            { users: a.users, emailsPerDay: a.emailsPerDay, storageGb: a.storageGb }, a.domains, a.security, config, user?.id ?? null, opts.cloudMachineId ?? null,
            a.providerId ?? null, a.providerInputs ?? {}, a.extraIpv4 ?? [], a.ptrHost ?? null, a.mxHost ?? null])).rows[0];
        await c.query("UPDATE mail_servers SET ssh_private_enc = $2 WHERE id = $1", [row.id, seal(this.config.secretKey, keys.privateKey, `server-ssh:${row.id}`)]);
        await c.query("INSERT INTO server_config_versions (server_id, version, config, note, created_by) VALUES ($1, 1, $2, $3, $4)", [row.id, config, opts.cloudMachineId ? "Created in a cloud account by SampMail" : "Created with the server wizard", user?.id ?? null]);
        await this.audit.record({ orgId: scope.orgId, actorId: user?.id ?? null, action: "server.created", target: a.hostname, detail: { kind: a.kind, purpose: a.purpose, ipv4: a.ipv4, cloudMachine: opts.cloudMachineId ?? null }, ip }, c);
        return row;
      });
      return this.view(await this.row(scope, s.id));
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "hostname_taken", message: `${a.hostname} is already a SampMail server.`, fields: [{ field: "hostname", problem: "Already added." }] });
      throw e;
    }
  }

  async get(user: AuthUser, scope: Scope, id: string) {
    await this.guard(user, scope, id);
    const s = await this.row(scope, id);
    const runs = (await this.db.query("SELECT id, kind, status, config_version, checks, started_at, finished_at, length(log) AS log_bytes FROM server_runs WHERE server_id = $1 ORDER BY started_at DESC LIMIT 20", [id])).rows;
    const versions = (await this.db.query("SELECT version, note, created_at FROM server_config_versions WHERE server_id = $1 ORDER BY version DESC", [id])).rows;
    return { ...this.view(s), runs, versions };
  }

  async run(user: AuthUser, scope: Scope, id: string, runId: string) {
    await this.guard(user, scope, id);
    await this.row(scope, id);
    const r = await this.db.one("SELECT id, kind, status, config_version, checks, log, started_at, finished_at FROM server_runs WHERE id = $1 AND server_id = $2", [runId, id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "Run not found." });
    return r;
  }

  /** Changes the plan (size, security, domains). Makes a new configuration version; deploy it to apply. */
  async update(user: AuthUser, scope: Scope, id: string, b: Partial<WizardAnswers>, ip: string | null) {
    await this.guard(user, scope, id);
    const s = await this.row(scope, id);
    if (b.domains) await this.checkDomains(scope, b.domains);
    const a: WizardAnswers = { ...s.config.answers, ...b, security: { ...s.config.answers.security, ...(b.security ?? {}) } };
    const config = { answers: a, recommendation: recommend(a, { spfInclude: await this.spfInclude() }) };
    const version = s.config_version + 1;
    await this.db.tx(async (c) => {
      await c.query(`UPDATE mail_servers SET name = $2, sizing = $3, domains = $4, security = $5, purpose = $6, config = $7, config_version = $8 WHERE id = $1`,
        [id, a.name, { users: a.users, emailsPerDay: a.emailsPerDay, storageGb: a.storageGb }, a.domains, a.security, a.purpose, config, version]);
      await c.query("INSERT INTO server_config_versions (server_id, version, config, note, created_by) VALUES ($1,$2,$3,$4,$5)", [id, version, config, "Changed in SampMail", user.id]);
      await this.audit.record({ orgId: scope.orgId, actorId: user.id, action: "server.config_changed", target: s.hostname, detail: { version, changed: Object.keys(b) }, ip }, c);
    });
    return this.get(user, scope, id);
  }

  async remove(user: AuthUser, scope: Scope, id: string, ip: string | null) {
    await this.guard(user, scope, id);
    const s = await this.row(scope, id);
    if (s.status === "deploying") throw new ConflictException({ error: "busy", message: "A deploy is running. Wait for it to finish." });
    await this.db.query("DELETE FROM mail_servers WHERE id = $1", [id]);
    await this.audit.record({ orgId: scope.orgId, actorId: user.id, action: "server.removed", target: s.hostname, ip });
    return { ok: true, notice: "SampMail no longer manages this server. Nothing on the machine was changed; remove SampMail's key from its authorized_keys." };
  }

  private target(s: Row, hostKey = s.ssh_host_key): Target {
    const port = this.config.serverChecks?.probePorts?.[s.ssh_port] ?? s.ssh_port;
    return { host: s.ipv4, port, user: s.ssh_user, privateKey: open(this.config.secretKey, s.ssh_private_enc, `server-ssh:${s.id}`), hostKey };
  }

  /** Starts a run in the background and returns it. Output is saved as it arrives, so the web app can follow it. */
  private async startRun(s: Row, kind: "validate" | "deploy" | "rollback" | "health", user: AuthUser | null, version: number | null, work: (out: (line: string) => void) => Promise<{ ok: boolean; checks: Check[] }>) {
    let run: Row;
    try {
      run = (await this.db.query("INSERT INTO server_runs (server_id, kind, config_version, started_by) VALUES ($1,$2,$3,$4) RETURNING id, kind, status, started_at", [s.id, kind, version, user?.id ?? null])).rows[0];
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "busy", message: "A deploy is already running on this server." });
      throw e;
    }
    let buf = "";
    const flush = async () => { if (!buf) { await this.db.query("UPDATE server_runs SET heartbeat_at = now() WHERE id = $1", [run.id]); return; } const b = buf; buf = ""; await this.db.query("UPDATE server_runs SET log = right(log || $2, 2000000), heartbeat_at = now() WHERE id = $1", [run.id, b]); };
    const tick = setInterval(() => void flush().catch(() => {}), 1000);
    const out = (line: string) => { buf += line.endsWith("\n") ? line : line + "\n"; };
    const p = (async () => {
      let result: { ok: boolean; checks: Check[] };
      try { result = await work(out); } catch (e) { out(`[SampMail] Stopped by an error: ${(e as Error).message}`); result = { ok: false, checks: [] }; }
      clearInterval(tick); await flush();
      await this.db.query("UPDATE server_runs SET status = $2, checks = $3, finished_at = now() WHERE id = $1", [run.id, result.ok ? "succeeded" : "failed", JSON.stringify(result.checks)]);
      await this.audit.record({ orgId: s.org_id, actorId: user?.id ?? null, action: `server.${kind}_${result.ok ? "succeeded" : "failed"}`, target: s.hostname, detail: { run: run.id, version } });
    })();
    this.active.add(p); void p.finally(() => this.active.delete(p));
    return run;
  }

  async validate(user: AuthUser | null, scope: Scope, id: string) {
    if (user) await this.guard(user, scope, id);
    const s = await this.row(scope, id);
    if (s.status === "deploying" || s.status === "validating") throw new ConflictException({ error: "busy", message: `The server is ${s.status === "deploying" ? "being deployed" : "being checked"} right now.` });
    await this.db.query("UPDATE mail_servers SET status = 'validating' WHERE id = $1", [id]);
    const rec: Recommendation = s.config.recommendation;
    const before = s.status;
    return this.startRun(s, "validate", user, s.config_version, async (out) => {
      out(`Checking ${s.hostname} (${s.ipv4}) before deploying.`);
      const { checks, hostKey } = await validateServer({ hostname: s.hostname, ipv4: s.ipv4, ipv6: s.ipv6, sshPort: s.ssh_port, sshUser: s.ssh_user, publicKey: s.ssh_public_key,
        privateKey: open(this.config.secretKey, s.ssh_private_enc, `server-ssh:${s.id}`), pinnedHostKey: s.ssh_host_key, minimum: rec.minimum, recommended: rec.recommended, extraIpv4: s.extra_ipv4 ?? [], ptrHost: s.ptr_host, mxHost: s.mx_host }, {
        dns: this.dns, remote: this.remote, apiUrl: this.config.provisioning?.apiUrl ?? this.config.publicApiUrl ?? null,
        port25Hosts: this.config.serverChecks?.port25Hosts ?? [], dnsbl: this.config.serverChecks?.dnsbl ?? [], probePort: (p) => this.config.serverChecks?.probePorts?.[p] ?? p,
      }, out);
      const ok = checks.length > 0 && !checks.some((c) => c.status === "fail");
      const next = ok ? (["deployed", "degraded", "failed"].includes(before) ? before : "validated") : (before === "deployed" || before === "degraded" ? before : "invalid");
      await this.db.query(`UPDATE mail_servers SET status = $2, last_validation = $3, validated_at = CASE WHEN $4 THEN now() ELSE validated_at END,
                           ssh_host_key = COALESCE(ssh_host_key, $5) WHERE id = $1`, [id, next, JSON.stringify(checks), ok, hostKey]);
      out(ok ? "All required checks passed. The server can be deployed." : "Some checks failed. Fix them and run the checks again.");
      return { ok, checks };
    });
  }

  async deploy(user: AuthUser | null, scope: Scope, id: string, rollbackTo?: number) {
    if (user) await this.guard(user, scope, id);
    const s = await this.row(scope, id);
    const blocker = this.deployBlocker(s);
    if (blocker) throw (this.runner ? new ConflictException({ error: "not_ready", message: blocker }) : new ServiceUnavailableException({ error: "provisioning_off", message: blocker }));
    let config = s.config, version = s.config_version;
    if (rollbackTo !== undefined) {
      const v = await this.db.one("SELECT config FROM server_config_versions WHERE server_id = $1 AND version = $2", [id, rollbackTo]);
      if (!v) throw new NotFoundException({ error: "not_found", message: `Configuration version ${rollbackTo} doesn't exist.` });
      config = v.config; version = rollbackTo;
    }
    const kind = rollbackTo !== undefined ? "rollback" : "deploy";
    const run = await this.startRun(s, kind, user, version, async (out) => {
      await this.db.query("UPDATE mail_servers SET status = 'deploying' WHERE id = $1", [id]);
      const p = this.config.provisioning!;
      out(`${kind === "rollback" ? "Rolling back" : "Deploying"} configuration version ${version} to ${s.hostname} with Ansible.`);
      const pools = await this.pools.poolsForServer(id);
      if (pools.length) out(`IP pools on this server: ${pools.map((x) => `${x.name} (${x.ip})`).join(", ")}.`);
      const code = await this.runner!.run({ target: this.target(s), hostname: s.hostname, onOutput: out, vars: this.ansibleVars(s, config, version, pools) });
      if (code !== 0) {
        await this.db.query("UPDATE mail_servers SET status = 'failed' WHERE id = $1", [id]);
        out(`\n[SampMail] The playbook failed (exit code ${code}). The server is NOT deployed. The log above says which step failed.`);
        return { ok: false, checks: [] };
      }
      out("\n[SampMail] Playbook finished. Checking the server from outside, as mail senders and mail apps will…");
      const checks = await this.verify(s, p.tlsMode === "selfsigned");
      for (const c of checks) out(`${c.status.toUpperCase().padEnd(4)} ${c.title}: ${c.message}`);
      const ok = !checks.some((c) => c.status === "fail");
      await this.db.query(`UPDATE mail_servers SET status = $2, deployed_version = CASE WHEN $3 THEN $4 ELSE deployed_version END, deployed_at = CASE WHEN $3 THEN now() ELSE deployed_at END,
                           last_health = $5, last_health_at = now() WHERE id = $1`, [id, ok ? "deployed" : "failed", ok, version, JSON.stringify(checks)]);
      if (ok) await this.pools.markDeployed(id, pools.map((x) => x.name));
      out(ok ? `\n[SampMail] ${s.hostname} is deployed and answering.` : "\n[SampMail] The playbook ran, but the server doesn't answer as it should. It is NOT marked deployed.");
      return { ok, checks };
    });
    return run;
  }

  private ansibleVars(s: Row, config: Row, version: number, pools: { name: string; ip: string; ehlo: string }[]) {
    const p = this.config.provisioning!;
    return {
      sampmail_hostname: s.hostname, sampmail_config_version: String(version), sampmail_db: p.db, sampmail_api_url: p.apiUrl,
      sampmail_relay_token: this.config.relayInboundToken, sampmail_bounce_domain: this.config.bounceDomain ?? "", sampmail_api_networks: p.apiNetworks,
      tls_mode: p.tlsMode, letsencrypt_email: p.letsencryptEmail ?? "", monitoring_networks: p.monitoringNetworks, ip_pools: pools, sampmail_relay_port: s.relay_port,
      ...config.recommendation.ansible,
    };
  }

  /** From outside: SMTP 25/587/465 with TLS, IMAPS 993, then the health script on the server. */
  private async verify(s: Row, trustAnyCert: boolean): Promise<Check[]> {
    const port = (n: number) => this.config.serverChecks?.probePorts?.[n] ?? n;
    const ck = (id: string, title: string, p: { ok: boolean; detail: string }): Check => ({ id, title, status: p.ok ? "pass" : "fail", message: p.detail });
    const checks: Check[] = [
      ck("smtp25", "Receives mail (25)", await smtpTls(s.ipv4, port(25), s.hostname, false, trustAnyCert)),
      ck("submission", "Mail apps send (587)", await smtpTls(s.ipv4, port(587), s.hostname, false, trustAnyCert)),
      ck("submissions", "Mail apps send (465)", await smtpTls(s.ipv4, port(465), s.hostname, true, trustAnyCert)),
    ];
    const imaps = await imapsGreeting(s.ipv4, port(993), s.hostname, trustAnyCert);
    checks.push({ ...ck("imaps", "Mail apps read (993)", imaps), ...(imaps.certExpires ? { data: { certExpires: new Date(imaps.certExpires).toISOString() } } : {}) });
    const cmd = this.config.serverChecks?.healthCommand ?? "/usr/local/bin/sampmail-health";
    const h = await this.remote.exec(this.target(s), `if [ "$(id -u)" = 0 ]; then ${cmd}; else sudo -n ${cmd}; fi`, 60_000);
    const down = h.stdout.split("\n").filter((l) => / down$/.test(l)).map((l) => l.split(" ")[0]);
    const num = (k: string) => { const m = new RegExp(`^${k} (\\d+)$`, "m").exec(h.stdout); return m ? Number(m[1]) : null; };
    // Read by self-healing (src/infra/healing.ts): which services are down, the Postfix queue and free disk.
    const data = { reached: h.code !== 255 && !/Connection refused|timed out|No route|Permission denied|Host key verification/i.test(h.stderr), down, queue: num("queue"), diskFreePct: num("disk_free_pct") };
    checks.push(h.code === 0 ? { id: "services", title: "Services", status: "pass", message: h.stdout.trim().split("\n").join(", "), data }
      : { id: "services", title: "Services", status: "fail", message: down.length ? `Not running: ${down.join(", ")}.` : `Health check failed: ${(h.stderr || h.stdout).trim().slice(0, 300)}`, data });
    return checks;
  }

  async health(user: AuthUser | null, scope: Scope, id: string) {
    if (user) await this.guard(user, scope, id);
    const s = await this.row(scope, id);
    if (!["deployed", "degraded"].includes(s.status)) throw new ConflictException({ error: "not_deployed", message: "Only deployed servers have a health check." });
    return this.startRun(s, "health", user, s.deployed_version, async (out) => {
      const checks = await this.verify(s, this.config.provisioning?.tlsMode === "selfsigned");
      for (const c of checks) out(`${c.status.toUpperCase().padEnd(4)} ${c.title}: ${c.message}`);
      const ok = !checks.some((c) => c.status === "fail");
      await this.db.query("UPDATE mail_servers SET status = CASE WHEN status IN ('deployed', 'degraded') THEN $2 ELSE status END, last_health = $3, last_health_at = now() WHERE id = $1", [id, ok ? "deployed" : "degraded", JSON.stringify(checks)]);
      return { ok, checks };
    });
  }

  private async healthAll() {
    const rows = (await this.db.query("SELECT id, org_id FROM mail_servers WHERE status IN ('deployed', 'degraded') AND (last_health_at IS NULL OR last_health_at < now() - make_interval(mins => $1))", [this.config.serverChecks?.healthMinutes ?? 10])).rows;
    for (const r of rows) await this.health(null, { orgId: r.org_id }, r.id).catch((e) => this.log.warn(`health ${r.id}: ${(e as Error).message}`));
  }

  /** Waits for a run to finish (self-healing re-checks a server after acting on it). */
  async waitFor(runId: string, timeoutMs = 180_000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.db.one("SELECT status, checks FROM server_runs WHERE id = $1", [runId]);
      if (!r || r.status !== "running" || Date.now() > until) return r as { status: string; checks: Check[] } | null;
      await new Promise((res) => setTimeout(res, 250));
    }
  }

  /** Runs a command as root on a managed server (sudo when SampMail signs in as another user). Self-healing only. */
  async runAsRoot(id: string, command: string, timeoutMs = 120_000) {
    const s = await this.db.one(`SELECT ${COLS}, ssh_private_enc FROM mail_servers WHERE id = $1`, [id]);
    if (!s?.ssh_host_key) return { code: 255, stdout: "", stderr: "SampMail hasn't reached this server yet (no pinned host key)." };
    const q = `'${command.replace(/'/g, "'\\''")}'`;
    return this.remote.exec(this.target(s), `if [ "$(id -u)" = 0 ]; then sh -c ${q}; else sudo -n sh -c ${q}; fi`, timeoutMs);
  }

  /** For mail servers' DKIM sync: the private keys of verified domains, to the relay token holder only. */
  async dkimKeys() {
    const rows = (await this.db.query("SELECT name::text AS name, dkim_selector, dkim_private_enc FROM domains WHERE verified_at IS NOT NULL ORDER BY name")).rows;
    return { keys: rows.map((d) => ({ domain: d.name, selector: d.dkim_selector, privateKey: open(this.config.secretKey, d.dkim_private_enc, `dkim:${d.name}`) })) };
  }
}

const hostname = z.string().trim().toLowerCase().max(253).regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Enter the server's full host name, like mx1.yourcompany.com.");
const publicIp = (v: string) => !/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(v);
const Answers = z.object({
  name: z.string().trim().min(2).max(80),
  kind: z.enum(["shared", "dedicated", "customer_vps", "private", "on_premise", "hybrid", "module"]),
  hosting: z.string().trim().max(80).default(""),
  providerId: z.uuid("Choose a hosting provider.").nullish(),
  providerInputs: z.record(z.string(), z.unknown()).default({}),
  region: z.string().trim().max(80).default(""),
  purpose: z.enum(["mailboxes", "transactional", "marketing", "all"]),
  users: z.number().int().min(0).max(1_000_000),
  emailsPerDay: z.number().int().min(0).max(50_000_000),
  storageGb: z.number().int().min(1).max(200_000),
  domains: z.array(z.string().trim().toLowerCase().max(253)).max(500).default([]),
  security: z.object({
    clamav: z.boolean().default(true), pop3: z.boolean().default(false), mtaSts: z.enum(["none", "testing", "enforce"]).default("enforce"),
    dnsblChecks: z.boolean().default(true), backupKeepDays: z.number().int().min(1).max(365).default(14),
  }).default({ clamav: true, pop3: false, mtaSts: "enforce", dnsblChecks: true, backupKeepDays: 14 }),
  hostname,
  ipv4: z.string().trim().refine((v) => isIPv4(v), "Enter the server's IPv4 address."),
  ipv6: z.string().trim().refine((v) => isIPv6(v), "Enter a valid IPv6 address.").nullish(),
  sshPort: z.number().int().min(1).max(65535).default(22),
  sshUser: z.string().trim().regex(/^[a-z_][a-z0-9_-]{0,31}$/, "Enter a Linux user name.").default("root"),
});
/** Private addresses only where the operator allows them (tests, closed networks). */
const answers = (allowPrivate: boolean) => Answers.refine((a) => allowPrivate || publicIp(a.ipv4), { message: "Use the server's public address; mail can't be delivered to a private one.", path: ["ipv4"] });
const Update = Answers.pick({ name: true, purpose: true, users: true, emailsPerDay: true, storageGb: true, domains: true }).partial().extend({ security: Answers.shape.security.unwrap().partial().optional() });
const uuid = new ParseUUIDPipe();

function routes(scope: (req: Request) => Scope) {
  class C {
    constructor(public s: ServersService, public cfg: Config) {}
    @Post("plan") @HttpCode(200) plan(@CurrentUser() u: AuthUser, @Body() b: unknown, @Req() r: Request) { return this.s.plan(u, scope(r), new Zod(answers(this.cfg.allowPrivateWebhooks)).transform(b) as WizardAnswers); }
    @Get() list(@CurrentUser() u: AuthUser, @Req() r: Request) { return this.s.list(u, scope(r)); }
    @Post() create(@CurrentUser() u: AuthUser, @Body() b: unknown, @Req() r: Request) { return this.s.create(u, scope(r), new Zod(answers(this.cfg.allowPrivateWebhooks)).transform(b) as WizardAnswers, clientIp(r)); }
    @Get(":id") get(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.get(u, scope(r), id); }
    @Put(":id") update(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(Update)) b: z.infer<typeof Update>, @Req() r: Request) { return this.s.update(u, scope(r), id, b as Partial<WizardAnswers>, clientIp(r)); }
    @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.remove(u, scope(r), id, clientIp(r)); }
    @Post(":id/validate") @HttpCode(202) validate(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.validate(u, scope(r), id); }
    @Post(":id/deploy") @HttpCode(202) deploy(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.deploy(u, scope(r), id); }
    @Post(":id/rollback/:version") @HttpCode(202) rollback(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Param("version", ParseIntPipe) v: number, @Req() r: Request) { return this.s.deploy(u, scope(r), id, v); }
    @Post(":id/health") @HttpCode(202) health(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.health(u, scope(r), id); }
    @Get(":id/runs/:runId") run(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Param("runId", uuid) rid: string, @Req() r: Request) { return this.s.run(u, scope(r), id, rid); }
  }
  return C;
}

@Controller("platform/servers")
export class PlatformServersController extends routes(() => ({ orgId: null })) {
  constructor(s: ServersService, @Inject(CONFIG) cfg: Config) { super(s, cfg); }
}

@Controller("orgs/:orgId/servers")
export class OrgServersController extends routes((r) => {
  const id = String(r.params.orgId ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id ?? "")) throw new BadRequestException({ error: "invalid_request", message: "Bad organisation id." });
  return { orgId: id };
}) {
  constructor(s: ServersService, @Inject(CONFIG) cfg: Config) { super(s, cfg); }
}

/** For mail servers: their own outgoing address (IP ownership check), and DKIM keys for Rspamd (relay token). */
@Controller()
export class ServerRelayController {
  private tokenHash: Buffer | null;
  constructor(private s: ServersService, @Inject(CONFIG) config: Config) { this.tokenHash = config.relayInboundToken ? sha256(config.relayInboundToken) : null; }
  @Public() @Get("servers/whoami") whoami(@Req() r: Request) { return { ip: clientIp(r) }; }
  @Public() @Get("relay/dkim-keys")
  keys(@Headers("authorization") auth: string | undefined) {
    const given = /^Bearer (\S+)$/.exec(auth ?? "")?.[1];
    if (!this.tokenHash || !given || !timingSafeEqual(sha256(given), this.tokenHash)) throw new UnauthorizedException({ error: "unauthenticated", message: "Relay token missing or wrong." });
    return this.s.dkimKeys();
  }
}

export function defaultRemote(): Remote { return new OpenSshRemote(); }
