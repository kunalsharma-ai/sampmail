import { BadRequestException, Controller, Get, Injectable, Param, ParseUUIDPipe, Query } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { CurrentUser, type AuthUser } from "../common/auth.js";
import { AccessService, CAN, type Permission } from "../orgs/access.service.js";
import { AiModels } from "../ai/models.js";

export type TimelineKind = "communication" | "change" | "ai" | "workflow" | "approval" | "system";
export interface TimelineItem { at: string; kind: TimelineKind; title: string; detail: string | null; actor: string | null; route: string | null }
const KINDS: TimelineKind[] = ["communication", "change", "ai", "workflow", "approval", "system"];

/** Audit actions an AI or an approval stands behind, so the timeline files them under those headings. */
const kindOfAction = (a: string): TimelineKind =>
  /^(ai|employee|studio|knowledge|model)\./.test(a) ? "ai" : /(approve|reject|confirm|decid|hold\.)/.test(a) ? "approval" : /^(server|pool|relay|platform)\./.test(a) ? "system" : "change";
/** "mailbox.created" → "Mailbox created". */
const words = (a: string) => { const s = a.replace(/[._]/g, " ").trim(); return s.charAt(0).toUpperCase() + s.slice(1); };

/**
 * The Home screen's real numbers, the Setup Passport and the Universal Activity Timeline for one organisation.
 * Every part is limited to what the person's role lets them see.
 */
@Injectable()
export class HomeService {
  constructor(private db: Db, private access: AccessService, private models: AiModels) {}

  private async perms(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const m = await this.access.membership(user.id, orgId);
    const set = new Set<Permission>(m?.permissions ?? []);
    return (p: Permission) => set.has(p);
  }

  async home(user: AuthUser, orgId: string) {
    const can = await this.perms(user, orgId);
    const one = async (sql: string) => (await this.db.one(sql, [orgId]))!;
    const c = await one(`SELECT
        (SELECT name FROM organisations WHERE id = $1) AS org_name,
        (SELECT count(*)::int FROM mailboxes WHERE org_id = $1 AND status = 'active') AS mailboxes,
        (SELECT count(*)::int FROM mailboxes WHERE org_id = $1 AND status = 'suspended') AS mailboxes_suspended,
        (SELECT count(*)::int FROM domains WHERE org_id = $1) AS domains,
        (SELECT count(*)::int FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL) AS domains_verified,
        (SELECT count(*)::int FROM memberships WHERE org_id = $1) AS members,
        (SELECT count(*)::int FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND NOT u.totp_enabled AND NOT EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = u.id)) AS members_without_mfa,
        (SELECT count(*)::int FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.role IN ('owner', 'admin') AND NOT u.totp_enabled AND NOT EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id = u.id)) AS admins_without_mfa,
        (SELECT count(*)::int FROM mail_modules WHERE org_id = $1) AS modules,
        (SELECT count(*)::int FROM mail_modules WHERE org_id = $1 AND paused_at IS NOT NULL) AS modules_paused,
        (SELECT count(*)::int FROM api_keys WHERE org_id = $1 AND revoked_at IS NULL) AS keys,
        (SELECT count(*)::int FROM api_keys WHERE org_id = $1 AND revoked_at IS NULL AND last_used_at IS NOT NULL) AS keys_used,
        (SELECT count(*)::int FROM api_keys WHERE org_id = $1 AND revoked_at IS NULL AND coalesce(last_used_at, created_at) < now() - interval '90 days') AS keys_stale,
        (SELECT count(*)::int FROM mail_modules WHERE org_id = $1 AND product IS NOT NULL) AS products,
        (SELECT count(*)::int FROM messages WHERE org_id = $1 AND created_at > now() - interval '24 hours') AS sent_24h,
        (SELECT count(*)::int FROM messages WHERE org_id = $1 AND created_at > now() - interval '24 hours' AND status = 'accepted') AS accepted_24h,
        (SELECT count(*)::int FROM messages WHERE org_id = $1 AND created_at > now() - interval '24 hours' AND status IN ('failed', 'bounced', 'expired', 'complained')) AS failed_24h,
        (SELECT count(*)::int FROM messages WHERE org_id = $1 AND status IN ('queued', 'sending', 'deferred')) AS waiting,
        (SELECT count(*)::int FROM messages WHERE org_id = $1 AND status = 'accepted') AS accepted_ever,
        (SELECT count(*)::int FROM campaigns WHERE org_id = $1 AND status IN ('scheduled', 'sending')) AS campaigns_active,
        (SELECT count(*)::int FROM campaigns WHERE org_id = $1 AND held_at IS NOT NULL AND status IN ('scheduled', 'sending')) AS campaigns_held,
        (SELECT count(*)::int FROM automations WHERE org_id = $1 AND status = 'active') AS automations_active,
        (SELECT count(*)::int FROM ai_employee_jobs WHERE org_id = $1 AND status = 'drafted') AS approvals,
        (SELECT ai_enabled FROM organisations WHERE id = $1) AS ai_enabled,
        (SELECT count(*)::int FROM ai_requests WHERE org_id = $1 AND created_at > now() - interval '30 days') AS ai_30d,
        (SELECT count(*)::int FROM ai_employees WHERE org_id = $1) AS ai_employees,
        (SELECT count(*)::int FROM shared_inboxes WHERE org_id = $1) AS shared_inboxes,
        (SELECT count(*)::int FROM conversations WHERE org_id = $1 AND status = 'open') AS open_conversations,
        (SELECT max(created_at) FROM org_exports WHERE org_id = $1) AS last_export,
        (SELECT rules::text <> '[]' FROM retention_policies WHERE org_id = $1) AS retention`);
    const servers = can(CAN.manageServers) ? (await this.db.query(
      `SELECT id, name, hostname, status, last_health, last_health_at FROM mail_servers WHERE org_id = $1 ORDER BY name LIMIT 6`, [orgId])).rows.map((s) => ({
      id: s.id, name: s.name, hostname: s.hostname, status: s.status, checkedAt: s.last_health_at,
      problems: Array.isArray(s.last_health?.checks) ? s.last_health.checks.filter((x: { status?: string }) => x.status && x.status !== "pass").length : null,
    })) : null;
    const aiReady = !!c.ai_enabled && !!(await this.models.resolve("chat"));
    const ok = (n: number) => n > 0;
    const passport = [
      { id: "organisation", label: "Organisation", done: true, detail: `${c.org_name}, ${c.members} ${c.members === 1 ? "member" : "members"}`, route: "settings" },
      { id: "domain", label: "Domain", done: ok(c.domains_verified), detail: c.domains_verified ? `${c.domains_verified} verified` : c.domains ? "Added, but ownership isn't proved yet" : "No domain yet", route: "domains" },
      { id: "accounts", label: "Email accounts", done: ok(c.mailboxes), detail: c.mailboxes ? `${c.mailboxes} active mailbox${c.mailboxes === 1 ? "" : "es"}` : "No mailboxes yet", route: "accounts" },
      { id: "security", label: "Security", done: c.admins_without_mfa === 0, detail: c.admins_without_mfa ? `${c.admins_without_mfa} owner or admin without two-step sign-in` : "Every owner and admin uses two-step sign-in", route: "settings" },
      { id: "transactional", label: "Transactional email", done: ok(c.modules) && ok(c.accepted_ever), detail: !c.modules ? "No sending module yet" : c.accepted_ever ? `${c.modules} module${c.modules === 1 ? "" : "s"}, mail delivered` : "Module made, nothing delivered yet", route: "transactional" },
      { id: "applications", label: "Applications", done: ok(c.keys_used) || ok(c.products), detail: c.keys_used ? `${c.keys_used} API key${c.keys_used === 1 ? "" : "s"} in use` : c.keys ? "API key made, not used yet" : "No application connected", route: "developer" },
      { id: "ai", label: "AI", done: aiReady, detail: !c.ai_enabled ? "Turned off for this organisation" : aiReady ? (c.ai_30d ? `${c.ai_30d} AI actions in 30 days` : "Ready on your own AI server") : "No AI model connected yet", route: "ai" },
      { id: "backup", label: "Backup", done: !!c.last_export && Date.now() - new Date(c.last_export).getTime() < 30 * 864e5, detail: c.last_export ? `Last full export ${new Date(c.last_export).toISOString().slice(0, 10)}` : "No export of your data yet", route: "settings" },
    ];
    // Plain rules, each pointing to where to act. Nothing runs until the person chooses it.
    const recs: { text: string; route: string; tone: "warn" | "info" }[] = [];
    if (c.admins_without_mfa) recs.push({ text: `${c.admins_without_mfa} owner or admin can sign in with only a password. Ask them to turn on two-step sign-in.`, route: "settings", tone: "warn" });
    if (c.domains > c.domains_verified) recs.push({ text: `${c.domains - c.domains_verified} domain${c.domains - c.domains_verified === 1 ? " is" : "s are"} waiting for DNS records. Add them and check again.`, route: "domains", tone: "warn" });
    if (c.failed_24h && c.sent_24h && c.failed_24h / c.sent_24h > 0.05) recs.push({ text: `${c.failed_24h} of ${c.sent_24h} emails in the last day weren't delivered. See why in Delivery.`, route: "delivery", tone: "warn" });
    if (c.campaigns_held) recs.push({ text: `${c.campaigns_held} campaign${c.campaigns_held === 1 ? " is" : "s are"} on hold to protect your sending reputation.`, route: "delivery", tone: "warn" });
    if (c.modules_paused) recs.push({ text: `${c.modules_paused} sending module${c.modules_paused === 1 ? " is" : "s are"} paused.`, route: "transactional", tone: "info" });
    if (c.keys_stale) recs.push({ text: `${c.keys_stale} API key${c.keys_stale === 1 ? " hasn't" : "s haven't"} been used for 90 days. Revoke keys you no longer need.`, route: "developer", tone: "info" });
    if (c.approvals) recs.push({ text: `${c.approvals} AI-drafted repl${c.approvals === 1 ? "y is" : "ies are"} waiting for approval.`, route: "ai", tone: "info" });
    if (c.mailboxes_suspended) recs.push({ text: `${c.mailboxes_suspended} suspended mailbox${c.mailboxes_suspended === 1 ? "" : "es"}: delete those you no longer need.`, route: "accounts", tone: "info" });
    if (!passport[7].done) recs.push({ text: "Download a full copy of your organisation's data so you have a backup.", route: "settings", tone: "info" });
    if (!c.retention && can(CAN.manageCompliance)) recs.push({ text: "No retention rules yet: decide how long Trash and Junk are kept.", route: "security", tone: "info" });
    return {
      org: c.org_name,
      counts: {
        mailboxes: c.mailboxes, domains: c.domains, domainsVerified: c.domains_verified, members: c.members, membersWithoutMfa: c.members_without_mfa,
        modules: c.modules, sent24h: c.sent_24h, accepted24h: c.accepted_24h, failed24h: c.failed_24h, waiting: c.waiting,
        acceptedRate24h: c.sent_24h ? Math.round((c.accepted_24h / c.sent_24h) * 1000) / 10 : null,
        campaignsActive: c.campaigns_active, automationsActive: c.automations_active, approvals: c.approvals, sharedInboxes: c.shared_inboxes, openConversations: c.open_conversations, aiEmployees: c.ai_employees,
      },
      passport: { done: passport.filter((p) => p.done).length, total: passport.length, steps: passport },
      recommendations: recs.slice(0, 6),
      servers,
      recent: (await this.timeline(user, orgId, { limit: 8 })).items,
    };
  }

  /** Mail, changes, AI actions, workflow events and approvals, newest first, for what the person may see. */
  async timeline(user: AuthUser, orgId: string, q: { before?: string; kinds?: TimelineKind[]; limit?: number }) {
    const can = await this.perms(user, orgId);
    const before = q.before ? new Date(q.before) : new Date(Date.now() + 60_000);
    if (Number.isNaN(before.getTime())) throw new BadRequestException({ error: "invalid", message: "before is a date and time." });
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 100);
    const want = new Set(q.kinds?.length ? q.kinds : KINDS);
    const args = [orgId, before, limit];
    const jobs: Promise<TimelineItem[]>[] = [];
    const rows = async (sql: string, map: (r: any) => TimelineItem, extra: unknown[] = []) => (await this.db.query(sql, [...args, ...extra])).rows.map(map);
    const iso = (d: Date) => new Date(d).toISOString();

    // Changes: everything in the audit log for those who may read it, otherwise the person's own actions.
    if (want.has("change") || want.has("ai") || want.has("approval") || want.has("system")) {
      const all = can(CAN.readAudit);
      jobs.push(rows(
        `SELECT a.at, a.action, a.target, a.detail, coalesce(u.name, u.email) AS actor FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id
          WHERE a.org_id = $1 AND a.at < $2 AND ($4 OR a.actor_id = $5) ORDER BY a.at DESC LIMIT $3`,
        (r) => ({ at: iso(r.at), kind: kindOfAction(r.action), title: words(r.action), detail: r.target ?? null, actor: r.actor ?? "SampMail", route: all ? "security" : null }), [all, user.id]));
    }
    // Communication: application and campaign mail, an hour per line per module so busy senders don't flood it.
    if (want.has("communication") && can(CAN.manageModules)) {
      jobs.push(rows(
        `SELECT date_trunc('hour', m.created_at) AS at, mm.name, count(*)::int AS n, count(*) FILTER (WHERE m.status = 'accepted')::int AS ok,
                count(*) FILTER (WHERE m.status IN ('failed', 'bounced', 'expired', 'complained'))::int AS bad
           FROM messages m JOIN mail_modules mm ON mm.id = m.module_id WHERE m.org_id = $1 AND m.created_at < $2
          GROUP BY 1, mm.name ORDER BY 1 DESC LIMIT $3`,
        (r) => ({ at: iso(r.at), kind: "communication", title: `${r.name}: ${r.n} email${r.n === 1 ? "" : "s"} sent`, detail: `${r.ok} delivered${r.bad ? `, ${r.bad} not delivered` : ""}`, actor: null, route: "delivery" })));
    }
    if (want.has("communication") && can(CAN.manageCampaigns)) {
      jobs.push(rows(
        `SELECT at, name, ev FROM (SELECT started_at AS at, name, 'started' AS ev FROM campaigns WHERE org_id = $1 AND started_at IS NOT NULL
           UNION ALL SELECT finished_at, name, 'finished' FROM campaigns WHERE org_id = $1 AND finished_at IS NOT NULL) x WHERE at < $2 ORDER BY at DESC LIMIT $3`,
        (r) => ({ at: iso(r.at), kind: "communication", title: `Campaign “${r.name}” ${r.ev === "started" ? "started sending" : "finished sending"}`, detail: null, actor: null, route: "campaigns" })));
    }
    if (want.has("workflow") && can(CAN.manageAutomation)) {
      jobs.push(rows(
        `SELECT date_trunc('hour', r.created_at) AS at, a.name, count(*)::int AS n FROM automation_runs r JOIN automations a ON a.id = r.automation_id
          WHERE r.org_id = $1 AND r.created_at < $2 GROUP BY 1, a.name ORDER BY 1 DESC LIMIT $3`,
        (r) => ({ at: iso(r.at), kind: "workflow", title: `Automation “${r.name}”: ${r.n} ${r.n === 1 ? "person" : "people"} started`, detail: null, actor: null, route: "automation" })));
    }
    if ((want.has("workflow") || want.has("system")) && (can(CAN.manageModules) || can(CAN.manageCampaigns))) {
      jobs.push(rows(
        `SELECT at, kind, detail FROM delivery_actions WHERE org_id = $1 AND at < $2 ORDER BY at DESC LIMIT $3`,
        (r) => ({ at: iso(r.at), kind: "system", title: `Delivery protection: ${words(r.kind).toLowerCase()}`, detail: r.detail, actor: "SampMail", route: "delivery" })));
    }
    if (want.has("ai") && can(CAN.manageAi)) {
      jobs.push(rows(
        `SELECT date_trunc('hour', created_at) AS at, task, count(*)::int AS n, count(*) FILTER (WHERE NOT ok)::int AS bad FROM ai_requests
          WHERE org_id = $1 AND created_at < $2 GROUP BY 1, task ORDER BY 1 DESC LIMIT $3`,
        (r) => ({ at: iso(r.at), kind: "ai", title: `AI ${words(r.task).toLowerCase()}: ${r.n} request${r.n === 1 ? "" : "s"}`, detail: r.bad ? `${r.bad} failed` : null, actor: "SampMail AI", route: "ai" })));
    }
    if ((want.has("approval") || want.has("ai")) && (can(CAN.manageAi) || can(CAN.workInbox))) {
      jobs.push(rows(
        `SELECT j.decided_at AS at, j.status, e.name, coalesce(u.name, u.email) AS actor, j.summary FROM ai_employee_jobs j JOIN ai_employees e ON e.id = j.employee_id
           LEFT JOIN users u ON u.id = j.decided_by WHERE j.org_id = $1 AND j.decided_at IS NOT NULL AND j.decided_at < $2 ORDER BY j.decided_at DESC LIMIT $3`,
        (r) => ({ at: iso(r.at), kind: "approval", title: `${r.status === "approved" || r.status === "sent" ? "Approved" : "Discarded"} a reply drafted by ${r.name}`, detail: r.summary ?? null, actor: r.actor, route: "ai" })));
    }
    if (want.has("system") && can(CAN.manageServers)) {
      jobs.push(rows(
        `SELECT r.started_at AS at, r.kind, r.status, s.name, coalesce(u.name, u.email) AS actor FROM server_runs r JOIN mail_servers s ON s.id = r.server_id
           LEFT JOIN users u ON u.id = r.started_by WHERE s.org_id = $1 AND r.started_at < $2 ORDER BY r.started_at DESC LIMIT $3`,
        (r) => ({ at: iso(r.at), kind: "system", title: `Server ${r.name}: ${r.kind} ${r.status === "running" ? "running" : r.status}`, detail: null, actor: r.actor ?? "SampMail", route: "servers" })));
    }
    const items = (await Promise.all(jobs)).flat().filter((i) => want.has(i.kind)).sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
    return { items, next: items.length === limit ? items[items.length - 1].at : null };
  }
}

@Controller("orgs/:orgId")
export class HomeController {
  constructor(private home: HomeService) {}
  @Get("home") get(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string) { return this.home.home(u, o); }
  @Get("timeline") timeline(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Query("before") before?: string, @Query("kinds") kinds?: string, @Query("limit") limit?: string) {
    const k = kinds ? kinds.split(",").filter((x): x is TimelineKind => (KINDS as string[]).includes(x)) : undefined;
    return this.home.timeline(u, o, { before, kinds: k, limit: limit ? Number(limit) || 50 : 50 });
  }
}
