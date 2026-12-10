import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy } from "@nestjs/common";
import { CONFIG, type Config } from "../config.js";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { PlatformAccess } from "../platform/staff.js";
import { open, seal } from "../crypto/secretbox.js";
import type { AuthUser } from "../common/auth.js";
import { REMOTE, ServersService } from "../servers/servers.js";
import type { Remote } from "../servers/remote.js";
import type { WizardAnswers } from "../servers/recommend.js";
import { CloudError, cloudApi, PROVIDERS, userData, type Provider } from "./providers.js";

/**
 * Multi-cloud management: SampMail's cloud accounts (Hetzner, DigitalOcean, Vultr) and the machines it creates in
 * them. A new machine gets its own SSH key through cloud-init, reverse DNS set to its host name, and is registered
 * as a SampMail mail server, from where the usual checks and Ansible deploy take over (by a person, or by
 * auto-scaling once the machine's DNS is right). Removing a machine deletes it at the provider.
 */

const BOOT_MINUTES = 15;
type Row = Record<string, any>;

@Injectable()
export class CloudsService {
  constructor(private db: Db, private audit: AuditService, private platform: PlatformAccess, private servers: ServersService,
    @Inject(CONFIG) private config: Config, @Inject(REMOTE) private remote: Remote) {}

  api(a: Row) { return cloudApi(a.provider, open(this.config.secretKey, a.token_enc, `cloud:${a.id}`), a.api_url); }

  private async account(id: string) {
    const a = await this.db.one("SELECT * FROM cloud_accounts WHERE id = $1", [id]);
    if (!a) throw new NotFoundException({ error: "not_found", message: "Cloud account not found." });
    return a;
  }

  providers() {
    return Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name, defaults: { region: p.region, size: p.size, image: p.image }, port25: p.port25, reverseDns: p.rdns }));
  }

  async list(user: AuthUser) {
    await this.platform.require(user, "platform.infrastructure");
    const accounts = (await this.db.query(
      `SELECT a.id, a.name, a.provider, a.api_url, a.default_region, a.default_size, a.image, a.port25_open, a.last_ok_at, a.last_error, a.created_at,
              (SELECT count(*)::int FROM cloud_machines m WHERE m.account_id = a.id AND m.status NOT IN ('removed', 'failed')) AS machines
         FROM cloud_accounts a ORDER BY a.name`)).rows;
    return { providers: this.providers(), accounts: accounts.map((a) => ({ ...a, providerName: PROVIDERS[a.provider as Provider].name, port25Note: a.port25_open ? null : PROVIDERS[a.provider as Provider].port25 })) };
  }

  /** Adds an account after checking the token really works (lists the provider's regions). */
  async add(user: AuthUser, b: { name: string; provider: Provider; token: string; apiUrl?: string | null; region?: string; size?: string; image?: string; port25Open?: boolean }, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    if (b.apiUrl && !this.config.allowPrivateWebhooks) throw new BadRequestException({ error: "invalid_request", message: "A custom API address is only allowed on test servers.", fields: [{ field: "apiUrl", problem: "Leave empty." }] });
    const p = PROVIDERS[b.provider];
    let regions: string[];
    try { regions = (await cloudApi(b.provider, b.token, b.apiUrl).check()).regions; }
    catch (e) { throw new BadRequestException({ error: "cloud_refused", message: `${p.name}: ${(e as Error).message}.`, fields: [{ field: "token", problem: "Check the token and its permissions (read and write)." }] }); }
    const region = b.region || p.region;
    if (regions.length && !regions.includes(region)) throw new BadRequestException({ error: "invalid_request", message: `${p.name} has no region “${region}”. Choose one of: ${regions.slice(0, 20).join(", ")}.`, fields: [{ field: "region", problem: "Unknown region." }] });
    try {
      const a = await this.db.tx(async (c) => {
        const row = (await c.query(
          `INSERT INTO cloud_accounts (name, provider, token_enc, api_url, default_region, default_size, image, port25_open, last_ok_at, created_by)
           VALUES ($1,$2,'pending',$3,$4,$5,$6,$7, now(), $8) RETURNING id`, [b.name, b.provider, b.apiUrl ?? null, region, b.size || p.size, b.image || p.image, !!b.port25Open, user.id])).rows[0];
        await c.query("UPDATE cloud_accounts SET token_enc = $2 WHERE id = $1", [row.id, seal(this.config.secretKey, b.token, `cloud:${row.id}`)]);
        return row;
      });
      await this.audit.record({ actorId: user.id, action: "cloud.account_added", target: b.name, detail: { provider: b.provider, region }, ip });
      return { id: a.id, regions };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "name_taken", message: `There's already a cloud account called “${b.name}”.` });
      throw e;
    }
  }

  async update(user: AuthUser, id: string, b: { port25Open?: boolean; region?: string; size?: string }, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const a = await this.account(id);
    await this.db.query("UPDATE cloud_accounts SET port25_open = coalesce($2, port25_open), default_region = coalesce($3, default_region), default_size = coalesce($4, default_size) WHERE id = $1", [id, b.port25Open ?? null, b.region ?? null, b.size ?? null]);
    await this.audit.record({ actorId: user.id, action: "cloud.account_changed", target: a.name, detail: b, ip });
    return { ok: true };
  }

  async remove(user: AuthUser, id: string, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const a = await this.account(id);
    const busy = await this.db.one("SELECT count(*)::int AS n FROM cloud_machines WHERE account_id = $1 AND status NOT IN ('removed', 'failed')", [id]);
    if (busy.n) throw new ConflictException({ error: "in_use", message: `${busy.n} machine${busy.n === 1 ? " is" : "s are"} still running in this account. Remove ${busy.n === 1 ? "it" : "them"} first.` });
    if (await this.db.one("SELECT 1 FROM scaling_policies WHERE account_id = $1", [id])) throw new ConflictException({ error: "in_use", message: "An auto-scaling policy uses this account. Remove the policy first." });
    await this.db.query("DELETE FROM cloud_machines WHERE account_id = $1", [id]);
    await this.db.query("DELETE FROM cloud_accounts WHERE id = $1", [id]);
    await this.audit.record({ actorId: user.id, action: "cloud.account_removed", target: a.name, ip });
    return { ok: true };
  }

  async machines(user: AuthUser) {
    await this.platform.require(user, "platform.infrastructure");
    return (await this.db.query(
      `SELECT m.id, m.account_id, a.name AS account, a.provider, m.provider_id, m.name, m.hostname::text AS hostname, m.region, m.size, m.purpose, m.emails_per_day, m.status,
              host(m.ipv4) AS ipv4, host(m.ipv6) AS ipv6, m.server_id, s.status AS server_status, m.policy_id, m.auto_deploy, m.log, m.error, m.created_at, m.updated_at
         FROM cloud_machines m JOIN cloud_accounts a ON a.id = m.account_id LEFT JOIN mail_servers s ON s.id = m.server_id
        WHERE m.status <> 'removed' OR m.updated_at > now() - interval '7 days' ORDER BY m.created_at DESC`)).rows;
  }

  /** Creates a machine at the provider. `user` null: auto-scaling. Registration happens when it has an address (CloudWorker). */
  async createMachine(user: AuthUser | null, b: { accountId: string; name: string; hostname: string; region?: string; size?: string; purpose: WizardAnswers["purpose"]; emailsPerDay: number; poolId?: string | null; autoDeploy?: boolean; policyId?: string | null }, ip: string | null) {
    if (user) await this.platform.require(user, "platform.infrastructure");
    const a = await this.account(b.accountId);
    if (await this.db.one("SELECT 1 FROM mail_servers WHERE hostname = $1 UNION SELECT 1 FROM cloud_machines WHERE hostname = $1 AND status NOT IN ('removed', 'failed')", [b.hostname]))
      throw new ConflictException({ error: "hostname_taken", message: `${b.hostname} is already used by a SampMail server.`, fields: [{ field: "hostname", problem: "Already used." }] });
    if (b.poolId && !(await this.db.one("SELECT 1 FROM ip_pools WHERE id = $1 AND org_id IS NULL", [b.poolId]))) throw new BadRequestException({ error: "invalid_request", message: "Choose one of the platform's IP pools.", fields: [{ field: "poolId", problem: "Unknown pool." }] });
    const keys = await this.remote.newKeyPair(`sampmail-${b.hostname}`);
    const region = b.region || a.default_region, size = b.size || a.default_size;
    const m = await this.db.tx(async (c) => {
      const row = (await c.query(
        `INSERT INTO cloud_machines (account_id, name, hostname, region, size, purpose, emails_per_day, pool_id, ssh_public_key, ssh_private_enc, auto_deploy, policy_id, created_by, log)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11,$12,$13) RETURNING id`,
        [a.id, b.name, b.hostname, region, size, b.purpose, b.emailsPerDay, b.poolId ?? null, keys.publicKey, !!b.autoDeploy, b.policyId ?? null, user?.id ?? null,
          `${new Date().toISOString()} Asking ${PROVIDERS[a.provider as Provider].name} for a ${size} machine in ${region}.\n`])).rows[0];
      await c.query("UPDATE cloud_machines SET ssh_private_enc = $2 WHERE id = $1", [row.id, seal(this.config.secretKey, keys.privateKey, `cloud-machine:${row.id}`)]);
      return row;
    });
    try {
      const made = await this.api(a).create({ name: b.name, hostname: b.hostname, region, size, image: a.image, userData: userData(keys.publicKey, b.hostname) });
      await this.db.query("UPDATE cloud_machines SET provider_id = $2, status = 'booting', ipv4 = $3, ipv6 = $4, updated_at = now(), log = log || $5 WHERE id = $1",
        [m.id, made.id, made.ipv4, made.ipv6, `${new Date().toISOString()} Created (provider id ${made.id}). Waiting for it to boot.\n`]);
      await this.db.query("UPDATE cloud_accounts SET last_ok_at = now(), last_error = NULL WHERE id = $1", [a.id]);
    } catch (e) {
      const msg = e instanceof CloudError ? e.message : (e as Error).message;
      await this.db.query("UPDATE cloud_machines SET status = 'failed', error = $2, updated_at = now(), log = log || $3 WHERE id = $1", [m.id, msg, `${new Date().toISOString()} Not created: ${msg}\n`]);
      await this.db.query("UPDATE cloud_accounts SET last_error = $2 WHERE id = $1", [a.id, msg]);
      await this.audit.record({ actorId: user?.id ?? null, action: "cloud.machine_failed", target: b.hostname, detail: { error: msg }, ip });
      throw new BadRequestException({ error: "cloud_refused", message: `${PROVIDERS[a.provider as Provider].name} didn't create the machine: ${msg}.` });
    }
    await this.audit.record({ actorId: user?.id ?? null, action: "cloud.machine_created", target: b.hostname, detail: { account: a.name, region, size, policy: b.policyId ?? null }, ip });
    return { id: m.id, notice: `${b.hostname} is being created. SampMail registers it as a mail server when it has an address, and sets its reverse DNS. Point ${b.hostname}'s A record at that address.` };
  }

  /** Deletes the machine at the provider and stops managing it. `user` null: auto-scaling. */
  async removeMachine(user: AuthUser | null, id: string, ip: string | null) {
    if (user) await this.platform.require(user, "platform.infrastructure");
    const m = await this.db.one("SELECT m.*, m.hostname::text AS host FROM cloud_machines m WHERE m.id = $1", [id]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Machine not found." });
    if (m.status === "removed") return { ok: true };
    const s = m.server_id ? await this.db.one("SELECT status FROM mail_servers WHERE id = $1", [m.server_id]) : null;
    if (s?.status === "deploying") throw new ConflictException({ error: "busy", message: "A deploy is running on it. Wait for it to finish." });
    await this.db.query("UPDATE cloud_machines SET status = 'removing', updated_at = now() WHERE id = $1", [id]);
    const a = await this.account(m.account_id);
    if (m.provider_id) {
      try { await this.api(a).remove(m.provider_id); }
      catch (e) {
        if (!(e instanceof CloudError && e.status === 404)) {
          await this.db.query("UPDATE cloud_machines SET status = $2, error = $3, updated_at = now() WHERE id = $1", [id, m.status, (e as Error).message]);
          throw new BadRequestException({ error: "cloud_refused", message: `The provider didn't delete it: ${(e as Error).message}. Nothing changed in SampMail.` });
        }
      }
    }
    if (m.server_id) await this.db.query("DELETE FROM mail_servers WHERE id = $1", [m.server_id]);
    await this.db.query("UPDATE cloud_machines SET status = 'removed', server_id = NULL, updated_at = now(), log = log || $2 WHERE id = $1", [id, `${new Date().toISOString()} Deleted at the provider and removed from SampMail.\n`]);
    await this.audit.record({ actorId: user?.id ?? null, action: "cloud.machine_removed", target: m.host, detail: { policy: m.policy_id }, ip });
    return { ok: true };
  }

  /** Moves machines along: booting → registered (reverse DNS set), and for auto-deploy, checks then deploy. */
  async advance(log = new Logger("Clouds")) {
    const rows = (await this.db.query("SELECT m.*, m.hostname::text AS host, host(m.ipv4) AS ip4, host(m.ipv6) AS ip6 FROM cloud_machines m WHERE m.status IN ('booting', 'registered')")).rows;
    for (const m of rows) {
      try { await (m.status === "booting" ? this.register(m) : this.autoDeploy(m)); }
      catch (e) { log.warn(`machine ${m.host}: ${(e as Error).message}`); }
    }
  }

  private note(id: string, line: string) {
    return this.db.query("UPDATE cloud_machines SET log = right(log || $2, 100000), updated_at = now() WHERE id = $1", [id, `${new Date().toISOString()} ${line}\n`]);
  }

  private async register(m: Row) {
    const a = await this.account(m.account_id);
    const api = this.api(a);
    const got = await api.get(m.provider_id);
    if (!got) {
      await this.db.query("UPDATE cloud_machines SET status = 'failed', error = 'The provider no longer has this machine.', updated_at = now() WHERE id = $1", [m.id]);
      return;
    }
    if (got.status !== "running" || !got.ipv4) {
      if (Date.now() - new Date(m.created_at).getTime() > BOOT_MINUTES * 60_000) {
        await this.db.query("UPDATE cloud_machines SET status = 'failed', error = $2, updated_at = now() WHERE id = $1", [m.id, `Still not running after ${BOOT_MINUTES} minutes.`]);
        await this.note(m.id, `Gave up: still not running after ${BOOT_MINUTES} minutes. Remove it to delete it at the provider.`);
      }
      return;
    }
    const rdns = await api.setReverseDns(m.provider_id, got.ipv4, m.host);
    if (got.ipv6 && rdns === "set") await api.setReverseDns(m.provider_id, got.ipv6, m.host).catch(() => undefined);
    await this.note(m.id, `Running at ${got.ipv4}${got.ipv6 ? ` and ${got.ipv6}` : ""}. Reverse DNS ${rdns === "set" ? "set" : "set automatically by the provider"} to ${m.host}.`);
    const answers: WizardAnswers = {
      name: m.name, kind: "dedicated", hosting: PROVIDERS[a.provider as Provider].name, region: m.region, purpose: m.purpose, users: 0, emailsPerDay: m.emails_per_day, storageGb: 20, domains: [],
      security: { clamav: true, pop3: false, mtaSts: "enforce", dnsblChecks: true, backupKeepDays: 14 }, hostname: m.host, ipv4: got.ipv4, ipv6: got.ipv6, sshPort: 22, sshUser: "root",
    };
    const keys = { publicKey: m.ssh_public_key, privateKey: open(this.config.secretKey, m.ssh_private_enc, `cloud-machine:${m.id}`) };
    const s = (await this.servers.create(null, { orgId: null }, answers, null, { keys, cloudMachineId: m.id })) as Row;
    if (m.pool_id) await this.db.query("INSERT INTO pool_ips (pool_id, server_id, ip, ehlo) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [m.pool_id, s.id, got.ipv4, m.host]);
    await this.db.query("UPDATE cloud_machines SET status = 'registered', server_id = $2, ipv4 = $3, ipv6 = $4, updated_at = now() WHERE id = $1", [m.id, s.id, got.ipv4, got.ipv6]);
    await this.note(m.id, `Registered as SampMail mail server ${m.host}.${m.auto_deploy ? " It will be checked and deployed once its DNS points at it." : ` Publish an A record ${m.host} → ${got.ipv4}, then run the checks and deploy.`}`);
  }

  /** Auto-scaled machines: run the checks when due; once they pass, deploy. Never deploys past a failed check. */
  private async autoDeploy(m: Row) {
    if (!m.auto_deploy || !m.server_id) return;
    const s = await this.db.one("SELECT status, validated_at, (SELECT max(started_at) FROM server_runs r WHERE r.server_id = s.id) AS last_run FROM mail_servers s WHERE id = $1", [m.server_id]);
    if (!s || ["validating", "deploying", "deployed", "degraded"].includes(s.status)) return;
    const since = s.last_run ? Date.now() - new Date(s.last_run).getTime() : Infinity;
    if (s.status === "validated") {
      await this.note(m.id, "Checks passed. Deploying with Ansible.");
      await this.servers.deploy(null, { orgId: null }, m.server_id);
    } else if ((s.status === "draft" && since > 60_000) || (s.status === "invalid" && since > 10 * 60_000) || (s.status === "failed" && since > 30 * 60_000)) {
      if (Date.now() - new Date(m.created_at).getTime() > 6 * 3600_000) {
        if (!/needs a person/.test(m.log)) await this.note(m.id, "Checks still not passing after 6 hours; it needs a person. Open the server to see which check fails (usually its DNS A record).");
        return;
      }
      await this.note(m.id, s.status === "draft" ? "Running the checks." : "Running the checks again.");
      await this.servers.validate(null, { orgId: null }, m.server_id);
    }
  }
}

@Injectable()
export class CloudWorker implements OnModuleDestroy {
  private log = new Logger("Clouds");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private clouds: CloudsService) {}
  start(intervalMs = 20_000) { this.timer = setInterval(() => void this.tick(), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.running) return;
    this.running = true;
    try { await this.clouds.advance(this.log); } catch (e) { this.log.error(e); } finally { this.running = false; }
  }
}
