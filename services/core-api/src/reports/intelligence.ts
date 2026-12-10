import { Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe, Post, Req, type OnModuleDestroy } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db, type Queryable } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { segmentSql, type SegmentRules } from "../campaigns/segments.js";

/**
 * Delivery intelligence from SampMail's own records (no outside service, no model guessing):
 * - prediction: before a campaign is sent, the bounces and risks to expect from these recipients' history with you,
 *   your history with their mail providers, your sender's recent reputation and your domain's DNS;
 * - self-healing: a guard that holds a campaign whose bounces or complaints spike, pauses a failing automation, and
 *   slows down a receiving domain that's refusing mail, logging every action with its reason;
 * - warm-up: a rising daily cap for new senders' bulk mail, with insights on where each sender stands.
 */

/** Bulk emails (campaigns and automation) a sender may send on day N of warm-up (rolling 24 hours). After the list: no cap. */
export const WARMUP = [50, 100, 200, 400, 750, 1000, 1500, 2000, 3000, 4000, 5000, 7500, 10000, 15000, 20000, 30000, 40000, 50000];
const DAY = 86_400_000;
const BULK = "(x.campaign_id IS NOT NULL OR x.automation_id IS NOT NULL)";

/** Base chance an address bounces when nothing is known about it or its provider. */
const UNKNOWN_BOUNCE = 0.03, KNOWN_BOUNCE = 0.01, ENGAGED_BOUNCE = 0.002, BOUNCED_BEFORE = 0.9, PRIOR_WEIGHT = 30;
/** Self-healing thresholds. Google's guidance: complaints under 0.1%, never 0.3%. */
export const GUARD = { campaignBounce: 0.08, campaignMinHanded: 100, complaint: 0.003, complaintMinHanded: 200, domainFail: 0.25, domainMinAttempts: 20, domainHoldMinutes: 60, automationBounce: 0.1, automationMinHanded: 50 };
const ROLE = /^(info|admin|support|sales|contact|office|hello|team|noreply|no-reply|postmaster|abuse|webmaster|billing|hr|jobs|marketing)@/i;

/** Where a sender is on the warm-up schedule, and how much bulk mail it may still send in the next 24 hours. */
export async function warmupState(q: Queryable, moduleId: string) {
  const m = (await q.query(
    `SELECT mm.warmup, (SELECT min(x.created_at) FROM messages x WHERE x.module_id = mm.id AND ${BULK} AND x.status <> 'suppressed') AS first_bulk,
            (SELECT count(*)::int FROM messages x WHERE x.module_id = mm.id AND ${BULK} AND x.status <> 'suppressed' AND x.created_at > now() - interval '24 hours') AS last_24h
       FROM mail_modules mm WHERE mm.id = $1`, [moduleId])).rows[0];
  if (!m) return null;
  const day = m.first_bulk ? Math.floor((Date.now() - new Date(m.first_bulk).getTime()) / DAY) : 0;
  const cap = day < WARMUP.length ? WARMUP[day] : null;
  return { enabled: m.warmup as boolean, day: day + 1, cap, sentLast24h: m.last_24h as number, room: !m.warmup || cap === null ? Infinity : Math.max(0, cap - m.last_24h), done: cap === null };
}

/** The bulk mail a sender may still send now under warm-up (Infinity when warm-up is off or finished). */
export async function warmupRoom(q: Queryable, moduleId: string) { return (await warmupState(q, moduleId))?.room ?? Infinity; }

/** Receiving domains a sender is skipping for now. */
export const THROTTLED = (moduleParam: string, email: string) =>
  `split_part(${email}::text, '@', 2) NOT IN (SELECT domain::text FROM delivery_throttles WHERE module_id = ${moduleParam} AND until > now())`;

type Factor = { level: "good" | "info" | "warn" | "danger"; message: string; fix?: string };

@Injectable()
export class IntelligenceService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService) {}

  /** What to expect from sending a campaign, from the history SampMail has. */
  async predict(user: AuthUser, orgId: string, campaignId: string) {
    await this.access.require(user, orgId, CAN.view);
    const k = await this.db.one(
      `SELECT k.id, k.list_id, k.module_id, k.status, k.segment_id, k.segment_rules, m.hourly_limit, m.daily_limit, m.from_email, d.name AS domain, d.last_check, d.verified_at
         FROM campaigns k JOIN mail_modules m ON m.id = k.module_id JOIN domains d ON d.id = m.domain_id WHERE k.id = $1 AND k.org_id = $2`, [campaignId, orgId]);
    if (!k) throw new NotFoundException({ error: "not_found", message: "Campaign not found." });
    let seg: SegmentRules | null = k.segment_rules;
    if (k.status === "draft" && k.segment_id) seg = (await this.db.one("SELECT match, rules FROM segments WHERE id = $1", [k.segment_id])) as SegmentRules | null;
    const params: unknown[] = [k.list_id, orgId];
    const where = `m.list_id = $1 AND m.status = 'subscribed' AND ${seg ? segmentSql(seg, params) : "TRUE"}`;
    // One row per recipient: their history with this organisation (180 days) and whether they're suppressed.
    const people = (await this.db.query(
      `WITH aud AS (SELECT ct.id, ct.email, split_part(ct.email::text, '@', 2) AS dom FROM list_members m JOIN contacts ct ON ct.id = m.contact_id WHERE ${where})
       SELECT a.dom, a.email::text AS email, (s.email IS NOT NULL) AS suppressed,
              coalesce(bool_or(x.status = 'bounced'), false) AS bounced, coalesce(bool_or(x.status = 'complained'), false) AS complained,
              coalesce(bool_or(x.opened_at IS NOT NULL OR x.clicked_at IS NOT NULL), false) AS engaged,
              count(x.id) FILTER (WHERE x.status IN ('accepted', 'bounced', 'complained'))::int AS received
         FROM aud a LEFT JOIN suppressions s ON s.org_id = $2 AND s.email = a.email
         LEFT JOIN messages x ON x.contact_id = a.id AND x.org_id = $2 AND x.created_at > now() - interval '180 days'
        GROUP BY a.id, a.dom, a.email, s.email`, params)).rows as { dom: string; email: string; suppressed: boolean; bounced: boolean; complained: boolean; engaged: boolean; received: number }[];
    // This organisation's history with each receiving domain (90 days).
    const doms = new Map((await this.db.query(
      `SELECT split_part(x.to_email::text, '@', 2) AS dom, count(*) FILTER (WHERE x.status IN ('accepted','bounced','complained'))::int AS handed,
              count(*) FILTER (WHERE x.status = 'bounced')::int AS bounced
         FROM messages x WHERE x.org_id = $1 AND x.created_at > now() - interval '90 days' GROUP BY 1`, [orgId])).rows.map((r) => [r.dom, r]));
    const sender = (await this.db.one(
      `SELECT count(*) FILTER (WHERE x.status IN ('accepted','bounced','complained'))::int AS handed, count(*) FILTER (WHERE x.status = 'bounced')::int AS bounced,
              count(*) FILTER (WHERE x.status = 'complained')::int AS complained FROM messages x WHERE x.module_id = $1 AND x.created_at > now() - interval '30 days'`, [k.module_id]))!;

    const sendable = people.filter((p) => !p.suppressed);
    const domainRate = (d: string) => {
      const h = doms.get(d);
      return h && h.handed ? (h.bounced + UNKNOWN_BOUNCE * PRIOR_WEIGHT) / (h.handed + PRIOR_WEIGHT) : null;
    };
    let expectedBounces = 0;
    const groups = { engaged: 0, receivedBefore: 0, neverEmailed: 0, bouncedBefore: 0, complainedBefore: 0 };
    for (const p of sendable) {
      let pb: number;
      if (p.bounced) { pb = BOUNCED_BEFORE; groups.bouncedBefore++; }
      else if (p.engaged) { pb = ENGAGED_BOUNCE; groups.engaged++; }
      else if (p.received) { pb = Math.min(KNOWN_BOUNCE, domainRate(p.dom) ?? KNOWN_BOUNCE); groups.receivedBefore++; }
      else { pb = domainRate(p.dom) ?? UNKNOWN_BOUNCE; groups.neverEmailed++; }
      if (p.complained) groups.complainedBefore++;
      expectedBounces += pb;
    }
    const n = sendable.length;
    const bounceRate = n ? expectedBounces / n : 0;
    const senderComplaint = sender.handed >= 100 ? sender.complained / sender.handed : null;
    const unengaged = n ? (n - groups.engaged) / n : 0;
    // Complaints follow how many people don't remember you: your recent rate, scaled up for unengaged recipients.
    const complaintRisk = Math.min(0.05, (senderComplaint ?? 0.0008) * (1 + unengaged) + (n ? groups.complainedBefore / n : 0));

    const factors: Factor[] = [];
    const pct = (v: number) => `${(v * 100).toFixed(v < 0.01 ? 2 : 1)}%`;
    const checks = (Array.isArray(k.last_check) ? k.last_check : []) as { id: string; status: string; message: string; fix?: string }[];
    for (const id of ["spf", "dkim", "dmarc"]) {
      const c = checks.find((x) => x.id === id);
      if (!c) factors.push({ level: "warn", message: `${id.toUpperCase()} for ${k.domain} hasn't been checked yet.`, fix: "Run the DNS check under Domains." });
      else if (c.status === "fail") factors.push({ level: "danger", message: c.message, fix: c.fix });
      else if (c.status === "warn") factors.push({ level: "warn", message: c.message, fix: c.fix });
    }
    if (checks.length && checks.filter((c) => ["spf", "dkim", "dmarc"].includes(c.id)).every((c) => c.status === "pass")) factors.push({ level: "good", message: `${k.domain} passes SPF, DKIM and DMARC.` });
    if (groups.bouncedBefore) factors.push({ level: "danger", message: `${groups.bouncedBefore} recipient${groups.bouncedBefore === 1 ? " has" : "s have"} bounced before.`, fix: "Remove them, or add a segment rule “didn't bounce in the last 180 days”." });
    if (groups.complainedBefore) factors.push({ level: "danger", message: `${groups.complainedBefore} recipient${groups.complainedBefore === 1 ? "" : "s"} marked your email as spam before.`, fix: "Remove them from the list." });
    if (n >= 50 && groups.neverEmailed / n > 0.5) factors.push({ level: "warn", message: `${pct(groups.neverEmailed / n)} of recipients have never had an email from you, so their addresses are unproven.`, fix: "Send to engaged people first, or to a small part of the list, and watch bounces." });
    if (n >= 50 && groups.engaged / n >= 0.3) factors.push({ level: "good", message: `${pct(groups.engaged / n)} of recipients opened or clicked something from you in the last 6 months.` });
    if (sender.handed >= 100 && sender.bounced / sender.handed >= 0.02) factors.push({ level: sender.bounced / sender.handed >= 0.05 ? "danger" : "warn", message: `This sender's bounce rate over 30 days is ${pct(sender.bounced / sender.handed)}.`, fix: "Clean the lists it sends to." });
    if (senderComplaint !== null && senderComplaint >= 0.001) factors.push({ level: senderComplaint >= 0.003 ? "danger" : "warn", message: `This sender's spam complaints over 30 days are ${pct(senderComplaint)}. Gmail and Yahoo start rejecting at 0.3%.`, fix: "Send only to people who asked for it." });
    const roles = sendable.filter((p) => ROLE.test(p.email)).length;
    if (n >= 20 && roles >= 2 && roles / n >= 0.03) factors.push({ level: "warn", message: `${roles} recipients are role addresses (info@, sales@ …), which complain and bounce more.`, fix: "Leave them out with a segment rule “email doesn't start with info@”." });
    const warm = await warmupState(this.db.pool, k.module_id);
    if (warm?.enabled && warm.cap !== null && n > warm.room) factors.push({ level: "info", message: `Warm-up: this sender can send ${warm.room.toLocaleString("en")} more bulk emails in the next 24 hours (day ${warm.day}, cap ${warm.cap.toLocaleString("en")}). The rest will follow over the next days.` });
    if (!warm?.enabled && sender.handed < 500 && n >= 1000) factors.push({ level: "warn", message: `This sender has little history and the campaign goes to ${n.toLocaleString("en")} people. A sudden jump in volume looks like spam to mail providers.`, fix: "Switch on warm-up for this sender under Delivery." });
    const throttled = (await this.db.query("SELECT domain::text AS domain, until, reason FROM delivery_throttles WHERE module_id = $1 AND until > now()", [k.module_id])).rows;
    for (const t of throttled) factors.push({ level: "info", message: `Sending to ${t.domain} is slowed down until ${new Date(t.until).toISOString().slice(11, 16)} UTC: ${t.reason}` });

    const perHour = Math.min(k.hourly_limit, k.daily_limit / 24 > k.hourly_limit ? k.hourly_limit : k.daily_limit);
    const days = warm?.enabled && warm.cap !== null ? Math.ceil(n / Math.max(1, warm.cap)) : Math.ceil(n / k.daily_limit);
    const byDomain = new Map<string, number>();
    for (const p of sendable) byDomain.set(p.dom, (byDomain.get(p.dom) ?? 0) + 1);
    const topDomains = [...byDomain.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([domain, count]) => ({ domain, count, historicBounceRate: domainRate(domain), history: doms.get(domain)?.handed ?? 0 }));
    const danger = factors.some((f) => f.level === "danger");
    const risk = danger || bounceRate >= 0.05 || complaintRisk >= 0.003 ? "high" : bounceRate >= 0.02 || complaintRisk >= 0.001 || factors.some((f) => f.level === "warn") ? "medium" : "low";
    return {
      audience: people.length, sendable: n, suppressed: people.length - n,
      expected: { bounces: Math.round(expectedBounces), bounceRate, accepted: Math.round(n - expectedBounces), complaintRisk },
      risk, groups, factors, topDomains,
      pace: { perHour, days: Math.max(1, days), hours: Math.ceil(n / Math.max(1, perHour)) },
      basis: "Estimated from your own sending history: each recipient's past bounces, opens and clicks, your past results with their mail provider, this sender's last 30 days, and your domain's DNS checks.",
    };
  }

  /** Each sender's warm-up position and recent signals, active slow-downs, and what the guard did lately. */
  async health(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const mods = (await this.db.query("SELECT id, name, from_email, warmup, hourly_limit, daily_limit, paused_at FROM mail_modules WHERE org_id = $1 ORDER BY created_at", [orgId])).rows;
    const senders = await Promise.all(mods.map(async (m) => {
      const w = (await warmupState(this.db.pool, m.id))!;
      const daily = (await this.db.query(
        `SELECT to_char(date_trunc('day', x.created_at), 'YYYY-MM-DD') AS day, count(*)::int AS bulk,
                count(*) FILTER (WHERE x.status = 'bounced')::int AS bounced, count(*) FILTER (WHERE x.status = 'complained')::int AS complained
           FROM messages x WHERE x.module_id = $1 AND ${BULK} AND x.status <> 'suppressed' AND x.created_at > now() - interval '14 days' GROUP BY 1 ORDER BY 1`, [m.id])).rows;
      const s = (await this.db.one(
        `SELECT count(*) FILTER (WHERE x.status IN ('accepted','bounced','complained'))::int AS handed, count(*) FILTER (WHERE x.status = 'bounced')::int AS bounced,
                count(*) FILTER (WHERE x.status = 'complained')::int AS complained,
                (SELECT count(*)::int FROM message_events e JOIN messages y ON y.id = e.message_id WHERE y.module_id = $1 AND e.type = 'deferred' AND e.at > now() - interval '7 days') AS deferrals
           FROM messages x WHERE x.module_id = $1 AND x.created_at > now() - interval '7 days'`, [m.id]))!;
      const bounce = s.handed ? s.bounced / s.handed : null, complaint = s.handed ? s.complained / s.handed : null;
      const healthy = (bounce ?? 0) < 0.02 && (complaint ?? 0) < 0.001;
      const advice: string[] = [];
      if (w.enabled && w.cap !== null) advice.push(`Day ${w.day} of warm-up: up to ${w.cap.toLocaleString("en")} campaign and automation emails in 24 hours. ${w.room === 0 ? "Today's allowance is used; the rest waits." : `${w.room.toLocaleString("en")} left now.`}`);
      else if (w.enabled && w.done) advice.push("Warm-up finished: this sender has a full history. You can switch warm-up off.");
      else if (!w.enabled && w.day <= WARMUP.length && s.handed < 2000) advice.push("This sender is new. Switching on warm-up raises its volume gradually, which mail providers trust more.");
      if (!healthy) advice.push(`Recent results need attention (bounces ${bounce === null ? "–" : (bounce * 100).toFixed(1) + "%"}, complaints ${complaint === null ? "–" : (complaint * 100).toFixed(2) + "%"}). Keep volume steady until they improve.`);
      else if (s.handed >= 200) advice.push("Recent bounces and complaints are within mail providers' guidance.");
      return { id: m.id, name: m.name, fromEmail: m.from_email, paused: !!m.paused_at, warmup: { ...w, room: Number.isFinite(w.room) ? w.room : null, schedule: WARMUP }, last7Days: { ...s, bounceRate: bounce, complaintRate: complaint }, daily, healthy, advice };
    }));
    const throttles = (await this.db.query("SELECT t.module_id, m.name AS module_name, t.domain::text AS domain, t.until, t.reason FROM delivery_throttles t JOIN mail_modules m ON m.id = t.module_id WHERE t.org_id = $1 AND t.until > now() ORDER BY t.until", [orgId])).rows;
    const held = (await this.db.query("SELECT id, name, held_at, held_reason FROM campaigns WHERE org_id = $1 AND held_at IS NOT NULL AND status = 'sending'", [orgId])).rows;
    const actions = (await this.db.query("SELECT kind, detail, at, campaign_id, automation_id, module_id FROM delivery_actions WHERE org_id = $1 ORDER BY at DESC LIMIT 50", [orgId])).rows;
    return { senders, throttles, held, actions, thresholds: GUARD };
  }

  async setWarmup(user: AuthUser, orgId: string, moduleId: string, enabled: boolean, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageModules, { type: "module", id: moduleId });
    const m = await this.db.one("UPDATE mail_modules SET warmup = $3 WHERE id = $1 AND org_id = $2 RETURNING name", [moduleId, orgId, enabled]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Sender not found." });
    await this.audit.record({ orgId, actorId: user.id, action: enabled ? "module.warmup_on" : "module.warmup_off", target: m.name, ip });
    return this.health(user, orgId);
  }

  /** Lets a held campaign carry on (after the list has been cleaned, for example). */
  async resume(user: AuthUser, orgId: string, campaignId: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id: campaignId });
    const k = await this.db.tx(async (c) => {
      const r = (await c.query("UPDATE campaigns SET held_at = NULL, held_reason = NULL WHERE id = $1 AND org_id = $2 AND held_at IS NOT NULL RETURNING name", [campaignId, orgId])).rows[0];
      if (!r) throw new ConflictException({ error: "not_held", message: "This campaign isn't on hold." });
      await c.query("UPDATE messages SET next_attempt_at = now() WHERE campaign_id = $1 AND status IN ('queued', 'deferred') AND next_attempt_at > now() + interval '1 year'", [campaignId]);
      await c.query("INSERT INTO delivery_actions (org_id, campaign_id, kind, detail) VALUES ($1,$2,'resumed',$3)", [orgId, campaignId, `Resumed by ${user.email}.`]);
      return r;
    });
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.resumed", target: k.name, ip });
    return { ok: true };
  }

  async clearThrottle(user: AuthUser, orgId: string, moduleId: string, domain: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageModules, { type: "module", id: moduleId });
    const r = await this.db.one("DELETE FROM delivery_throttles WHERE module_id = $1 AND org_id = $2 AND domain = $3 RETURNING domain", [moduleId, orgId, domain]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That domain isn't slowed down." });
    await this.db.query("INSERT INTO delivery_actions (org_id, module_id, kind, detail) VALUES ($1,$2,'throttle_cleared',$3)", [orgId, moduleId, `${domain}: slow-down ended early by ${user.email}.`]);
    await this.audit.record({ orgId, actorId: user.id, action: "delivery.throttle_cleared", target: domain, ip });
    return { ok: true };
  }
}

/**
 * The self-healing guard. Every minute it looks at recent results and acts on clear problems:
 * holds a campaign whose bounces or complaints spike (and parks its waiting emails), pauses an automation that keeps
 * bouncing, and slows down a receiving domain that refuses a sender's bulk mail. Each action is logged with its reason.
 */
@Injectable()
export class DeliveryGuard implements OnModuleDestroy {
  private log = new Logger("DeliveryGuard");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private db: Db, private audit: AuditService) {}

  start(intervalMs = 60_000) { this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  private async act(orgId: string, kind: string, detail: string, ids: { module?: string; campaign?: string; automation?: string } = {}) {
    await this.db.query("INSERT INTO delivery_actions (org_id, module_id, campaign_id, automation_id, kind, detail) VALUES ($1,$2,$3,$4,$5,$6)",
      [orgId, ids.module ?? null, ids.campaign ?? null, ids.automation ?? null, kind, detail]);
    await this.audit.record({ orgId, actorId: null, action: `delivery.${kind}`, target: detail.slice(0, 200), ip: null });
  }

  async tick() {
    if (this.running) return { held: 0, paused: 0, throttled: 0 };
    this.running = true;
    const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
    try {
      let held = 0, paused = 0, throttled = 0;
      // 1. Campaigns: bounce or complaint spikes.
      const ks = (await this.db.query(
        `SELECT k.id, k.org_id, k.name, count(*) FILTER (WHERE x.status IN ('accepted','bounced','complained'))::int AS handed,
                count(*) FILTER (WHERE x.status = 'bounced')::int AS bounced, count(*) FILTER (WHERE x.status = 'complained')::int AS complained
           FROM campaigns k JOIN messages x ON x.campaign_id = k.id
          WHERE k.held_at IS NULL AND (k.status = 'sending' OR (k.status = 'sent' AND EXISTS (SELECT 1 FROM messages y WHERE y.campaign_id = k.id AND y.status IN ('queued','deferred'))))
          GROUP BY k.id`)).rows;
      for (const k of ks) {
        const b = k.handed ? k.bounced / k.handed : 0, c = k.handed ? k.complained / k.handed : 0;
        const reason = k.handed >= GUARD.campaignMinHanded && b >= GUARD.campaignBounce ? `${pct(b)} of the first ${k.handed} emails bounced (the guard holds at ${pct(GUARD.campaignBounce)}). The list probably has old or bought addresses.`
          : k.handed >= GUARD.complaintMinHanded && c >= GUARD.complaint ? `${pct(c)} of ${k.handed} people marked it as spam (mail providers start rejecting at 0.3%).` : null;
        if (!reason) continue;
        const ok = await this.db.tx(async (q) => {
          const r = (await q.query("UPDATE campaigns SET held_at = now(), held_reason = $2, status = CASE WHEN status = 'sent' THEN 'sending' ELSE status END WHERE id = $1 AND held_at IS NULL RETURNING id", [k.id, reason])).rowCount;
          // Emails already queued wait too, so the hold takes effect at once; resuming releases them.
          if (r) await q.query("UPDATE messages SET next_attempt_at = now() + interval '100 years' WHERE campaign_id = $1 AND status IN ('queued', 'deferred')", [k.id]);
          return r;
        });
        if (ok) { held++; await this.act(k.org_id, "campaign_held", `Held “${k.name}”: ${reason}`, { campaign: k.id }); }
      }
      // 2. Automations that keep bouncing (last 24 hours).
      const as = (await this.db.query(
        `SELECT a.id, a.org_id, a.name, count(*) FILTER (WHERE x.status IN ('accepted','bounced','complained'))::int AS handed, count(*) FILTER (WHERE x.status = 'bounced')::int AS bounced,
                count(*) FILTER (WHERE x.status = 'complained')::int AS complained
           FROM automations a JOIN messages x ON x.automation_id = a.id AND x.created_at > now() - interval '24 hours' WHERE a.status = 'active' GROUP BY a.id`)).rows;
      for (const a of as) {
        const b = a.handed ? a.bounced / a.handed : 0, c = a.handed ? a.complained / a.handed : 0;
        const reason = a.handed >= GUARD.automationMinHanded && b >= GUARD.automationBounce ? `${pct(b)} of its last ${a.handed} emails bounced.`
          : a.handed >= GUARD.complaintMinHanded && c >= GUARD.complaint ? `${pct(c)} of its last ${a.handed} emails were marked as spam.` : null;
        if (!reason) continue;
        if ((await this.db.query("UPDATE automations SET status = 'paused', updated_at = now() WHERE id = $1 AND status = 'active'", [a.id])).rowCount) {
          paused++; await this.act(a.org_id, "automation_paused", `Paused “${a.name}”: ${reason} Check where its contacts come from, then switch it back on.`, { automation: a.id });
        }
      }
      // 3. Receiving domains refusing a sender's bulk mail in the last hour: bounces, complaints and relay deferrals.
      const ds = (await this.db.query(
        `SELECT x.module_id, x.org_id, split_part(x.to_email::text, '@', 2) AS domain,
                count(*) FILTER (WHERE x.status IN ('accepted','bounced','complained'))::int AS handed,
                count(*) FILTER (WHERE x.status IN ('bounced','complained'))::int AS failed,
                count(DISTINCT x.id) FILTER (WHERE EXISTS (SELECT 1 FROM message_events e WHERE e.message_id = x.id AND e.type = 'deferred' AND e.at > now() - interval '1 hour'))::int AS deferred
           FROM messages x WHERE ${BULK} AND x.created_at > now() - interval '1 hour'
          GROUP BY 1, 2, 3 HAVING count(*) >= $1`, [GUARD.domainMinAttempts])).rows;
      for (const d of ds) {
        const attempts = Math.max(d.handed + d.deferred, 1);
        const rate = (d.failed + d.deferred) / attempts;
        if (attempts < GUARD.domainMinAttempts || rate < GUARD.domainFail) continue;
        const reason = `${pct(rate)} of the last hour's emails to ${d.domain} bounced, were refused for now or marked as spam.`;
        const r = await this.db.query(
          `INSERT INTO delivery_throttles (module_id, org_id, domain, until, reason) VALUES ($1,$2,$3, now() + make_interval(mins => $4), $5)
           ON CONFLICT (module_id, domain) DO UPDATE SET until = EXCLUDED.until, reason = EXCLUDED.reason WHERE delivery_throttles.until < now() RETURNING 1`,
          [d.module_id, d.org_id, d.domain, GUARD.domainHoldMinutes, reason]);
        if (r.rowCount) { throttled++; await this.act(d.org_id, "domain_slowed", `Paused campaign and automation mail to ${d.domain} for ${GUARD.domainHoldMinutes} minutes: ${reason}`, { module: d.module_id }); }
      }
      return { held, paused, throttled };
    } finally { this.running = false; }
  }
}

const uuid = new ParseUUIDPipe();
const WarmupBody = z.object({ enabled: z.boolean() });

@Controller("orgs/:orgId")
export class IntelligenceController {
  constructor(private s: IntelligenceService) {}
  @Get("campaigns/:id/prediction") predict(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.s.predict(u, o, id); }
  @Post("campaigns/:id/resume") @HttpCode(200) resume(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.resume(u, o, id, clientIp(r)); }
  @Get("reports/health") health(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.s.health(u, o); }
  @Post("modules/:id/warmup") @HttpCode(200) warmup(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(WarmupBody)) b: z.infer<typeof WarmupBody>, @Req() r: Request) { return this.s.setWarmup(u, o, id, b.enabled, clientIp(r)); }
  @Delete("modules/:id/throttles/:domain") clear(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("domain") d: string, @Req() r: Request) { return this.s.clearThrottle(u, o, id, d.toLowerCase(), clientIp(r)); }
}
