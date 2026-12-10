import { Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, type Config } from "../config.js";
import type { AuthUser } from "../common/auth.js";
import { PlatformAccess } from "../platform/staff.js";
import { ServersService } from "../servers/servers.js";
import type { Check } from "../servers/validate.js";
import { layout, SystemMail } from "../system/system-mail.js";

/**
 * Self-healing for SampMail-managed mail servers, beyond DeliveryGuard's sending limits.
 *
 * After each health check of a server with auto_heal on, it plans fixes from what the check found and carries them
 * out over the server's SSH key: restart a service that is down (only the mail stack's own services), flush a Postfix
 * queue that has grown past 5,000, free disk below 10%, renew a Let's Encrypt certificate within 14 days of expiry.
 * A server SampMail can't reach is taken out of sending (its pool addresses paused and the relay marked down) and put
 * back when it answers again. Each fix has a limit (3 restarts of a service in 6 hours, a queue flush an hour, disk
 * clean-up every 6 hours, a renewal a day); past that it stops and asks a person, by audit log and email to the
 * platform admins. After acting it runs the health check again and records whether the problem went away.
 */

type Row = Record<string, any>;
export const RESTARTABLE = ["postfix", "dovecot", "rspamd", "redis-server", "clamav-daemon"] as const;
const H = 3_600_000;
export const LIMITS = { restart: { max: 3, windowMs: 6 * H }, flush: { windowMs: H }, disk: { windowMs: 6 * H }, cert: { windowMs: 24 * H }, escalate: { windowMs: 6 * H } };
export const QUEUE_FLUSH_AT = 5000;
export const DISK_FREE_MIN_PCT = 10;
export const CERT_RENEW_DAYS = 14;

export interface PastAction { action: string; outcome: string; at: Date }
export type Step =
  | { kind: "command"; problem: string; action: string; command: string }
  | { kind: "isolate"; problem: string; action: "isolate" }
  | { kind: "restore"; problem: string; action: "restore" }
  | { kind: "escalate"; problem: string; action: string };

/** What to do about one health check. Pure, so it's unit tested. */
export function planHealing(checks: Check[], history: PastAction[], now: Date, o: { isolated: boolean; tlsMode: "letsencrypt" | "selfsigned" }): Step[] {
  const since = (action: string, ms: number, outcomes?: string[]) =>
    history.filter((h) => h.action === action && now.getTime() - new Date(h.at).getTime() < ms && (!outcomes || outcomes.includes(h.outcome)));
  const svc = checks.find((c) => c.id === "services");
  const d = (svc?.data ?? {}) as { reached?: boolean; down?: string[]; queue?: number | null; diskFreePct?: number | null };
  const smtpDown = ["smtp25", "submission", "submissions", "imaps"].every((id) => checks.find((c) => c.id === id)?.status === "fail");
  const unreachable = !!svc && d.reached === false && smtpDown;
  const steps: Step[] = [];
  const escalate = (problem: string, action: string) => { if (!since(`escalate: ${action}`, LIMITS.escalate.windowMs).length) steps.push({ kind: "escalate", problem, action: `escalate: ${action}` }); };

  if (unreachable) {
    if (!o.isolated) steps.push({ kind: "isolate", problem: "Unreachable: no answer on SSH or any mail port.", action: "isolate" });
    else escalate("Still unreachable after being taken out of sending.", "unreachable");
    return steps;
  }
  if (o.isolated && d.reached) steps.push({ kind: "restore", problem: "Reachable again.", action: "restore" });

  for (const s of d.down ?? []) {
    if (!(RESTARTABLE as readonly string[]).includes(s)) continue;
    const action = `restart ${s}`;
    if (since(action, LIMITS.restart.windowMs).length >= LIMITS.restart.max) escalate(`${s} keeps stopping: restarted ${LIMITS.restart.max} times in 6 hours.`, action);
    else steps.push({ kind: "command", problem: `${s} is not running.`, action, command: `systemctl restart ${s}` });
  }
  if (d.queue != null && d.queue > QUEUE_FLUSH_AT) {
    if (!since("flush queue", LIMITS.flush.windowMs).length) steps.push({ kind: "command", problem: `${d.queue} messages in the Postfix queue.`, action: "flush queue", command: "postqueue -f" });
    else if (since("flush queue", LIMITS.flush.windowMs, ["failed"]).length) escalate(`The Postfix queue is still at ${d.queue} after a flush.`, "flush queue");
  }
  if (d.diskFreePct != null && d.diskFreePct < DISK_FREE_MIN_PCT) {
    if (!since("free disk", LIMITS.disk.windowMs).length)
      steps.push({ kind: "command", problem: `Only ${d.diskFreePct}% disk free.`, action: "free disk", command: "journalctl --vacuum-size=200M >/dev/null 2>&1; apt-get clean; find /var/lib/rspamd -name '*.tmp' -mmin +60 -delete 2>/dev/null; df --output=pcent /var/vmail | tail -1" });
    else escalate(`Only ${d.diskFreePct}% disk free after clean-up: the mailboxes need more space.`, "free disk");
  }
  const exp = checks.find((c) => c.id === "imaps")?.data?.certExpires as string | undefined;
  if (exp) {
    const days = (new Date(exp).getTime() - now.getTime()) / 86_400_000;
    if (days < CERT_RENEW_DAYS) {
      const left = days < 0 ? "has expired" : `expires in ${Math.max(0, Math.floor(days))} day${Math.floor(days) === 1 ? "" : "s"}`;
      if (o.tlsMode !== "letsencrypt") { /* self-signed test servers: nothing to renew */ }
      else if (!since("renew certificate", LIMITS.cert.windowMs).length)
        steps.push({ kind: "command", problem: `The TLS certificate ${left}.`, action: "renew certificate", command: "certbot renew --quiet && systemctl reload postfix dovecot" });
      else escalate(`The TLS certificate ${left} and renewal didn't fix it.`, "renew certificate");
    }
  }
  return steps;
}

/** Whether a step's problem is gone in a later health check. */
export function resolved(step: Step, checks: Check[]): boolean {
  const d = (checks.find((c) => c.id === "services")?.data ?? {}) as { down?: string[]; queue?: number | null; diskFreePct?: number | null };
  if (step.action.startsWith("restart ")) return !(d.down ?? []).includes(step.action.slice(8));
  if (step.action === "flush queue") return d.queue == null || d.queue <= QUEUE_FLUSH_AT;
  if (step.action === "free disk") return d.diskFreePct == null || d.diskFreePct >= DISK_FREE_MIN_PCT;
  if (step.action === "renew certificate") {
    const exp = checks.find((c) => c.id === "imaps")?.data?.certExpires as string | undefined;
    return !exp || new Date(exp).getTime() - Date.now() >= CERT_RENEW_DAYS * 86_400_000;
  }
  return true;
}

@Injectable()
export class HealingService {
  private log = new Logger("Healing");
  constructor(private db: Db, private servers: ServersService, private audit: AuditService, private platform: PlatformAccess, private mail: SystemMail, @Inject(CONFIG) private config: Config) {}

  async list(user: AuthUser) {
    await this.platform.require(user, "platform.infrastructure");
    const servers = (await this.db.query(
      `SELECT s.id, s.name, s.hostname::text AS hostname, s.org_id, o.name AS org, s.status, s.auto_heal, s.last_health_at,
              EXISTS (SELECT 1 FROM pool_ips i WHERE i.server_id = s.id AND i.paused_by_healing) AS isolated,
              (SELECT count(*)::int FROM healing_actions h WHERE h.server_id = s.id AND h.at > now() - interval '7 days') AS actions_7d
         FROM mail_servers s LEFT JOIN organisations o ON o.id = s.org_id WHERE s.status IN ('deployed', 'degraded') ORDER BY s.org_id NULLS FIRST, s.hostname`)).rows;
    const actions = (await this.db.query(
      `SELECT h.id, h.server_id, s.hostname::text AS hostname, h.problem, h.action, h.outcome, h.output, h.at
         FROM healing_actions h JOIN mail_servers s ON s.id = h.server_id ORDER BY h.at DESC LIMIT 100`)).rows;
    return { servers, actions, limits: { restartsPer6h: LIMITS.restart.max, queueFlushAt: QUEUE_FLUSH_AT, diskFreeMinPct: DISK_FREE_MIN_PCT, certRenewDays: CERT_RENEW_DAYS, services: RESTARTABLE } };
  }

  async setAutoHeal(user: AuthUser, id: string, on: boolean, ip: string | null) {
    await this.platform.require(user, "platform.infrastructure");
    const r = await this.db.one("UPDATE mail_servers SET auto_heal = $2 WHERE id = $1 RETURNING hostname::text AS hostname", [id, on]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "Server not found." });
    await this.audit.record({ actorId: user.id, action: on ? "healing.enabled" : "healing.disabled", target: r.hostname, ip });
    return { ok: true };
  }

  /** Every server whose latest health check hasn't been looked at yet. */
  async tick() {
    const due = (await this.db.query(
      `SELECT id FROM mail_servers WHERE auto_heal AND status IN ('deployed', 'degraded') AND last_health_at IS NOT NULL
          AND (healed_through IS NULL OR last_health_at > healed_through)`)).rows;
    for (const s of due) await this.healServer(s.id).catch((e) => this.log.warn(`server ${s.id}: ${(e as Error).message}`));
  }

  async healServer(id: string) {
    const s = await this.db.one("SELECT id, org_id, hostname::text AS hostname, last_health, last_health_at FROM mail_servers WHERE id = $1", [id]);
    if (!s) return [];
    await this.db.query("UPDATE mail_servers SET healed_through = $2 WHERE id = $1", [id, s.last_health_at]);
    const checks = (s.last_health ?? []) as Check[];
    const history = (await this.db.query("SELECT action, outcome, at FROM healing_actions WHERE server_id = $1 AND at > now() - interval '1 day'", [id])).rows as PastAction[];
    const last = await this.db.one("SELECT action FROM healing_actions WHERE server_id = $1 AND action IN ('isolate', 'restore') ORDER BY at DESC, id DESC LIMIT 1", [id]);
    const isolated = last?.action === "isolate";
    const steps = planHealing(checks, history, new Date(), { isolated, tlsMode: this.config.provisioning?.tlsMode ?? "letsencrypt" });
    if (!steps.length) return [];

    const done: Row[] = [];
    const commands = steps.filter((x): x is Extract<Step, { kind: "command" }> => x.kind === "command");
    const outputs = new Map<Step, string>();
    for (const st of commands) {
      const r = await this.servers.runAsRoot(id, st.command, 300_000);
      outputs.set(st, `$ ${st.command}\n${(r.stdout + r.stderr).trim().slice(-2000)}${r.code ? `\n(exit ${r.code})` : ""}`);
    }
    // Check again once, after all the fixes, and judge each by it.
    let after: Check[] | null = null;
    if (commands.length) {
      const run = await this.servers.health(null, { orgId: s.org_id }, id).catch(() => null);
      const r = run ? await this.servers.waitFor(run.id) : null;
      after = r?.checks ?? null;
      if (after) await this.db.query("UPDATE mail_servers SET healed_through = greatest(healed_through, last_health_at) WHERE id = $1", [id]);
    }
    for (const st of steps) {
      let outcome: string; let output = "";
      if (st.kind === "command") { output = outputs.get(st) ?? ""; outcome = after && resolved(st, after) ? "done" : "failed"; }
      else if (st.kind === "isolate") { output = await this.isolate(id); outcome = "isolated"; }
      else if (st.kind === "restore") { output = await this.restore(id); outcome = "restored"; }
      else { outcome = "escalated"; await this.escalate(s, st.problem); }
      await this.db.query("INSERT INTO healing_actions (server_id, problem, action, outcome, output) VALUES ($1,$2,$3,$4,$5)", [id, st.problem, st.action, outcome, output]);
      await this.audit.record({ orgId: s.org_id, actorId: null, action: `healing.${outcome}`, target: s.hostname, detail: { problem: st.problem, action: st.action } });
      done.push({ action: st.action, outcome });
    }
    return done;
  }

  private async isolate(id: string) {
    const ips = (await this.db.query("UPDATE pool_ips SET status = 'paused', paused_by_healing = true WHERE server_id = $1 AND status = 'active' RETURNING host(ip) AS ip", [id])).rows;
    await this.db.query(
      `INSERT INTO relay_health (target, down_until, failures, last_error, updated_at) VALUES ($1, now() + interval '30 minutes', 1, 'Unreachable: taken out of sending by self-healing', now())
       ON CONFLICT (target) DO UPDATE SET down_until = EXCLUDED.down_until, last_error = EXCLUDED.last_error, updated_at = now()`, [id]);
    return ips.length ? `Paused ${ips.map((r) => r.ip).join(", ")} in their pools; mail goes through the other servers.` : "Marked down for relaying; mail goes through the other servers.";
  }

  private async restore(id: string) {
    const ips = (await this.db.query("UPDATE pool_ips SET status = 'active', paused_by_healing = false WHERE server_id = $1 AND paused_by_healing RETURNING host(ip) AS ip", [id])).rows;
    await this.db.query("UPDATE relay_health SET down_until = NULL, failures = 0, updated_at = now() WHERE target = $1", [id]);
    return ips.length ? `Put ${ips.map((r) => r.ip).join(", ")} back into their pools.` : "Back in use for relaying.";
  }

  private async escalate(s: Row, problem: string) {
    const to = this.config.platformAdmins ?? [];
    for (const addr of to) {
      const body = layout({
        heading: `A mail server needs a person: ${s.hostname}`,
        paragraphs: [problem, "SampMail's self-healing has done what it is allowed to and stopped. Open Super Admin → Servers → Self-healing to see what it tried and its output."],
        ...(this.config.webAppUrl ? { button: { label: "Open self-healing", url: `${this.config.webAppUrl}/#servers` } } : {}),
        footer: "You get this because you are a SampMail platform admin.",
      });
      const r = await this.mail.send(addr, `Mail server needs attention: ${s.hostname}`, body, `heal-${s.id}-${Math.floor(Date.now() / LIMITS.escalate.windowMs)}-${addr}`);
      if (!r.sent) this.log.warn(`escalation to ${addr} not sent: ${r.reason}`);
    }
  }
}

@Injectable()
export class HealingWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private log = new Logger("HealingWorker");
  constructor(private healing: HealingService) {}
  onModuleInit() {}
  start(ms = 60_000) { this.timer ??= setInterval(() => { if (!this.running) this.running = this.healing.tick().catch((e) => this.log.error(e)).finally(() => { this.running = undefined; }); }, ms); }
  async onModuleDestroy() { if (this.timer) clearInterval(this.timer); await this.running; }
}
