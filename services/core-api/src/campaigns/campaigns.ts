import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe,
  Patch, Post, Req, Res, ServiceUnavailableException, type OnModuleDestroy,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { Db, type Queryable } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { PlanService } from "../billing/plans.js";
import { SendService } from "../mailer/send.service.js";
import { cleanSubject, fill, htmlToText, variablesIn } from "../mailer/render.js";
import { audience, knownTimezones, segmentSql, SegmentRules } from "./segments.js";
import { addTracking } from "./tracking.js";
import { THROTTLED, warmupRoom } from "../reports/intelligence.js";
import { heartbeat } from "../common/metrics.js";

/** Placeholders a campaign may use. Contact fields are {{field.country}} and the like. */
export const CAMPAIGN_VARS = ["name", "first_name", "email", "unsubscribe_url"];
const FIELD_VAR = /^field_[a-z][a-z0-9_]{0,39}$/;
const BATCH = 500;
export const VERSIONS = ["A", "B", "C", "D"] as const;
/** Smallest A/B test group per version; fewer people than this can't show a difference. */
const MIN_PER_VERSION = 5;

/** Which version a contact gets in an A/B test: fixed by their id, so re-running a batch gives the same answer. */
export function versionFor(contactId: string, campaignId: string, n: number) {
  return createHmac("sha256", campaignId).update(contactId).digest().readUInt32BE(0) % n;
}

type Content = { subject: string; html: string; text_body: string };
/** Version A is the campaign's own subject and content; B, C and D come from its variants. */
const versionsOf = (k: Content & { variants: Content[] | null }): Content[] => [{ subject: k.subject, html: k.html, text_body: k.text_body }, ...(k.variants ?? [])];

/**
 * Picks the A/B winner: the highest open (or click) rate among emails the relay accepted. Ties go to the earlier version.
 */
export function pickWinner(rows: { variant: string; handed_over: number; opened: number; clicked: number }[], metric: "opens" | "clicks", n: number) {
  const result = VERSIONS.slice(0, n).map((v) => {
    const r = rows.find((x) => x.variant === v) ?? { handed_over: 0, opened: 0, clicked: 0 };
    const hits = metric === "opens" ? r.opened : r.clicked;
    return { variant: v, handedOver: r.handed_over, opened: r.opened, clicked: r.clicked, rate: r.handed_over ? hits / r.handed_over : 0 };
  });
  const best = result.reduce((a, b) => (b.rate > a.rate ? b : a));
  return { winner: best.variant, metric, versions: result };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Unsubscribe links: the message id plus an HMAC, so they can't be guessed or altered. */
export function unsubscribeToken(secret: Buffer, messageId: string) {
  return `${messageId}.${createHmac("sha256", secret).update(`unsubscribe:${messageId}`).digest("base64url").slice(0, 22)}`;
}
function checkToken(secret: Buffer, token: string): string | null {
  const m = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{22})$/.exec(token);
  if (!m) return null;
  const want = Buffer.from(unsubscribeToken(secret, m[1]).split(".")[1]), got = Buffer.from(m[2]);
  return want.length === got.length && timingSafeEqual(want, got) ? m[1] : null;
}

/** The email one contact gets. A campaign without its own unsubscribe link gets a footer with one. */
export function personalise(c: { subject: string; html: string; text_body: string; list_name?: string | null; org_name: string }, p: { email: string; name: string; attributes?: Record<string, string> | null }, unsubscribeUrl: string | null,
  opts: { vars?: Record<string, string>; reason?: string } = {}) {
  const fields = Object.fromEntries(Object.entries(p.attributes ?? {}).map(([k, v]) => [`field_${k}`, String(v)]));
  const vars = { ...fields, ...opts.vars, name: p.name, first_name: p.name.split(/\s+/)[0] ?? "", email: p.email, unsubscribe_url: unsubscribeUrl ?? "" };
  const reason = opts.reason ?? `you're on ${c.org_name}'s “${c.list_name ?? ""}” list`;
  // No unsubscribe link (staff notifications): no footer either.
  const own = !unsubscribeUrl || variablesIn(c.html).includes("unsubscribe_url");
  const html = fill(c.html, vars, true) + (own ? "" :
    `<p style="font-size:12px;line-height:1.5;color:#6b7280;margin-top:32px">You're getting this because ${esc(reason)}. <a href="${esc(unsubscribeUrl!)}" style="color:#6b7280">Unsubscribe</a></p>`);
  const text = fill(c.text_body, vars, false) + (!unsubscribeUrl || variablesIn(c.text_body).includes("unsubscribe_url") ? "" : `\n\n--\nYou're getting this because ${reason.replace(/[“”]/g, '"')}. Unsubscribe: ${unsubscribeUrl}`);
  return { subject: cleanSubject(fill(c.subject, vars, false)), html, text };
}

const COLS = `k.id, k.name, k.module_id, k.list_id, k.subject, k.html, k.text_body, k.status, k.scheduled_at, k.started_at, k.finished_at, k.created_at, k.updated_at,
  k.segment_id, k.segment_rules, k.track, to_char(k.local_send_at, 'YYYY-MM-DD"T"HH24:MI') AS local_send_at, k.fallback_timezone, k.variants, k.ab_test_percent, k.ab_metric,
  k.ab_wait_minutes, k.ab_test_size, k.ab_decide_at, k.winner, k.ab_result, k.held_at, k.held_reason`;

@Injectable()
export class CampaignsService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private sender: SendService, @Inject(CONFIG) private config: Config, private plans: PlanService) {}

  private async get(orgId: string, id: string) {
    const k = await this.db.one(`SELECT ${COLS}, l.name AS list_name, m.name AS module_name, m.from_email, m.from_name, o.name AS org_name
      , s.name AS segment_name
      FROM campaigns k JOIN mail_modules m ON m.id = k.module_id JOIN organisations o ON o.id = k.org_id LEFT JOIN contact_lists l ON l.id = k.list_id
      LEFT JOIN segments s ON s.id = k.segment_id
      WHERE k.id = $1 AND k.org_id = $2`, [id, orgId]);
    if (!k) throw new NotFoundException({ error: "not_found", message: "Campaign not found." });
    return k;
  }

  private async stats(k: { id: string; list_id: string | null; segment_id: string | null; segment_rules: SegmentRules | null; status: string; variants: unknown[] | null }) {
    const id = k.id;
    const by = Object.fromEntries((await this.db.query("SELECT status, count(*)::int AS n FROM messages WHERE campaign_id = $1 GROUP BY status", [id])).rows.map((r) => [r.status, r.n]));
    const unsub = (await this.db.one("SELECT count(*)::int AS n FROM message_events e JOIN messages x ON x.id = e.message_id WHERE x.campaign_id = $1 AND e.type = 'unsubscribed'", [id]))!.n;
    const eng = (await this.db.one("SELECT count(opened_at)::int AS opened, count(clicked_at)::int AS clicked FROM messages WHERE campaign_id = $1", [id]))!;
    // Drafts show who'd get it today; scheduled and sent campaigns use the rules they were scheduled with.
    let seg: SegmentRules | null = k.segment_rules;
    if (k.status === "draft" && k.segment_id) seg = (await this.db.one("SELECT match, rules FROM segments WHERE id = $1", [k.segment_id])) as SegmentRules | null;
    const people = k.list_id ? (await audience(this.db.pool, k.list_id, seg)).count : 0;
    const total = Object.values(by).reduce((a: number, b) => a + (b as number), 0);
    const accepted = by.accepted ?? 0, bounced = by.bounced ?? 0, complained = by.complained ?? 0;
    const handedOver = accepted + bounced + complained;
    const versions = k.variants?.length ? (await this.db.query(
      `SELECT variant, count(*)::int AS made, count(*) FILTER (WHERE status IN ('accepted','bounced','complained'))::int AS handed_over,
              count(opened_at)::int AS opened, count(clicked_at)::int AS clicked FROM messages WHERE campaign_id = $1 AND variant IS NOT NULL GROUP BY variant ORDER BY variant`, [id])).rows : null;
    return {
      audience: people, queued: total,
      waiting: (by.queued ?? 0) + (by.sending ?? 0) + (by.deferred ?? 0), accepted, bounced, complained,
      failed: (by.failed ?? 0) + (by.expired ?? 0), suppressed: by.suppressed ?? 0, cancelled: by.cancelled ?? 0, unsubscribed: unsub,
      opened: eng.opened, clicked: eng.clicked,
      openRate: handedOver ? eng.opened / handedOver : null, clickRate: handedOver ? eng.clicked / handedOver : null, versions,
    };
  }

  async all(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const rows = (await this.db.query(`SELECT k.id, k.name, k.subject, k.status, k.scheduled_at, k.started_at, k.finished_at, k.created_at, k.list_id, l.name AS list_name, m.name AS module_name,
      k.segment_id, k.segment_rules, s.name AS segment_name, k.variants, k.winner, k.held_at, k.held_reason, k.ab_decide_at, to_char(k.local_send_at, 'YYYY-MM-DD"T"HH24:MI') AS local_send_at, k.fallback_timezone
      FROM campaigns k JOIN mail_modules m ON m.id = k.module_id LEFT JOIN contact_lists l ON l.id = k.list_id LEFT JOIN segments s ON s.id = k.segment_id WHERE k.org_id = $1 ORDER BY k.created_at DESC`, [orgId])).rows;
    return Promise.all(rows.map(async (r) => ({ ...r, stats: await this.stats(r) })));
  }

  async one(user: AuthUser, orgId: string, id: string) {
    await this.access.require(user, orgId, CAN.view);
    const k = await this.get(orgId, id);
    return { ...k, stats: await this.stats(k) };
  }

  private async check(orgId: string, b: CampaignInput) {
    const m = await this.db.one("SELECT id FROM mail_modules WHERE id = $1 AND org_id = $2", [b.moduleId, orgId]);
    if (!m) throw new BadRequestException({ error: "invalid_request", message: "Choose who it's sent from.", fields: [{ field: "moduleId", problem: "Not a sender in this organisation." }] });
    const l = await this.db.one("SELECT id FROM contact_lists WHERE id = $1 AND org_id = $2", [b.listId, orgId]);
    if (!l) throw new BadRequestException({ error: "invalid_request", message: "Choose a list.", fields: [{ field: "listId", problem: "Not a list in this organisation." }] });
    if (b.segmentId && !(await this.db.one("SELECT 1 FROM segments WHERE id = $1 AND org_id = $2", [b.segmentId, orgId])))
      throw new BadRequestException({ error: "invalid_request", message: "Choose a segment.", fields: [{ field: "segmentId", problem: "Not a segment in this organisation." }] });
    const all = [b, ...(b.variants ?? [])];
    const unknown = variablesIn(...all.flatMap((c) => [c.subject, c.html, c.text ?? ""])).filter((v) => !CAMPAIGN_VARS.includes(v) && !FIELD_VAR.test(v));
    if (unknown.length) throw new BadRequestException({ error: "unknown_variables", message: `Campaigns can use {{${CAMPAIGN_VARS.join("}}, {{")}}} and contact fields like {{field_country}}. Not known: ${unknown.map((v) => `{{${v}}}`).join(", ")}.` });
  }

  private values(b: CampaignInput) {
    const ab = b.variants?.length ? { percent: b.abTest?.percent ?? 20, metric: b.abTest?.metric ?? "clicks", wait: Math.round((b.abTest?.waitHours ?? 4) * 60) } : null;
    return [b.name, b.moduleId, b.listId, cleanSubject(b.subject), b.html, b.text || htmlToText(b.html), b.segmentId ?? null, b.track,
      b.variants?.length ? JSON.stringify(b.variants.map((v) => ({ subject: cleanSubject(v.subject), html: v.html, text_body: v.text || htmlToText(v.html) }))) : null,
      ab?.percent ?? null, ab?.metric ?? null, ab?.wait ?? null];
  }

  async create(user: AuthUser, orgId: string, b: CampaignInput, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCampaigns);
    await this.plans.requireFeature(orgId, "campaigns");
    await this.check(orgId, b);
    const k = await this.db.one(
      `INSERT INTO campaigns (org_id, created_by, name, module_id, list_id, subject, html, text_body, segment_id, track, variants, ab_test_percent, ab_metric, ab_wait_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`, [orgId, user.id, ...this.values(b)]);
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.created", target: b.name, ip });
    return this.one(user, orgId, k!.id);
  }

  async update(user: AuthUser, orgId: string, id: string, b: CampaignInput, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    if (k.status !== "draft") throw new ConflictException({ error: "not_draft", message: "Only drafts can be changed. Unschedule it first, or duplicate it." });
    await this.check(orgId, b);
    await this.db.query(`UPDATE campaigns SET name = $2, module_id = $3, list_id = $4, subject = $5, html = $6, text_body = $7, segment_id = $8, track = $9, variants = $10,
      ab_test_percent = $11, ab_metric = $12, ab_wait_minutes = $13, updated_at = now() WHERE id = $1`, [id, ...this.values(b)]);
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.updated", target: b.name, ip });
    return this.one(user, orgId, id);
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    if (k.status !== "draft") throw new ConflictException({ error: "not_draft", message: "Only drafts can be deleted. Sent campaigns stay for their report." });
    await this.db.query("DELETE FROM campaigns WHERE id = $1", [id]);
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.deleted", target: k.name, ip });
    return { ok: true };
  }

  async duplicate(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    const n = await this.db.one(
      `INSERT INTO campaigns (org_id, name, module_id, list_id, subject, html, text_body, created_by, segment_id, track, variants, ab_test_percent, ab_metric, ab_wait_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [orgId, `${k.name} (copy)`.slice(0, 120), k.module_id, k.list_id, k.subject, k.html, k.text_body, user.id, k.segment_id, k.track, k.variants ? JSON.stringify(k.variants) : null,
        k.ab_test_percent, k.ab_metric, k.ab_wait_minutes]);
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.created", target: `${k.name} (copy)`, ip });
    return this.one(user, orgId, n!.id);
  }

  /** One real email to one address, through the sender's normal checks. The unsubscribe link in a test does nothing. */
  async test(user: AuthUser, orgId: string, id: string, to: string, version: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    const content = versionsOf(k)[VERSIONS.indexOf(version as typeof VERSIONS[number])];
    if (!content) throw new BadRequestException({ error: "invalid_request", message: `This campaign has no version ${version}.` });
    const p = personalise({ ...k, ...content, list_name: k.list_name ?? "(no list)" }, { email: to, name: user.name }, `${this.config.webAppUrl ?? "https://example.invalid"}/#test-unsubscribe`);
    const m = await this.db.one("SELECT slug FROM mail_modules WHERE id = $1", [k.module_id]);
    const res = await this.sender.send({ keyId: "", orgId, moduleId: k.module_id, moduleSlug: m!.slug }, { to, content: { subject: `[Test${k.variants?.length ? ` ${version}` : ""}] ${p.subject}`, html: p.html, text: p.text }, vars: {}, idempotencyKey: `campaign-test-${randomUUID()}` });
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.test_sent", target: k.name, detail: { to, message: res.id }, ip });
    return res;
  }

  async schedule(user: AuthUser, orgId: string, id: string, b: z.infer<typeof ScheduleBody>, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    if (!this.config.publicApiUrl) throw new ServiceUnavailableException({ error: "campaigns_unavailable", message: "Campaigns can't be sent until the server's public address (PUBLIC_API_URL) is set, because every email needs a working unsubscribe link." });
    const k = await this.get(orgId, id);
    if (k.status !== "draft") throw new ConflictException({ error: "not_draft", message: "This campaign has already been scheduled or sent." });
    await this.plans.requireFeature(orgId, "campaigns");
    if (!k.list_id) throw new BadRequestException({ error: "no_list", message: "Choose a list first." });
    const ab = !!k.variants?.length;
    let when = b.at ? new Date(b.at) : new Date();
    let local: string | null = null, fallback: string | null = null;
    if (b.localTime) {
      // The same wall-clock time everywhere: sending starts when it's that time in the first time zone (UTC+14)
      // and ends when it's that time in the last (UTC−12).
      if (ab) throw new BadRequestException({ error: "invalid_request", message: "A/B tests send everyone's test email at the same moment, so they can't also send by time zone. Choose one." });
      fallback = b.fallbackTimezone ?? "UTC";
      if (!(await knownTimezones(this.db.pool)).has(fallback)) throw new BadRequestException({ error: "invalid_request", message: "Unknown time zone.", fields: [{ field: "fallbackTimezone", problem: "Unknown time zone." }] });
      const t = (await this.db.one(`SELECT $1::timestamp AT TIME ZONE 'Etc/GMT-14' AS first, $1::timestamp AT TIME ZONE 'Etc/GMT+12' AS last`, [b.localTime]))!;
      if (t.last.getTime() <= Date.now()) throw new BadRequestException({ error: "invalid_request", message: "That time has already passed in every time zone.", fields: [{ field: "localTime", problem: "In the past." }] });
      when = t.first; local = b.localTime;
    }
    if (when.getTime() > Date.now() + 366 * 86_400_000) throw new BadRequestException({ error: "invalid_request", message: "Schedule it within a year.", fields: [{ field: "at", problem: "Too far ahead." }] });
    const mod = await this.db.one("SELECT paused_at FROM mail_modules WHERE id = $1", [k.module_id]);
    if (mod!.paused_at) throw new ConflictException({ error: "module_paused", message: `Sending from ${k.module_name} is paused. Resume it under Transactional Emails first.` });
    const seg = k.segment_id ? (await this.db.one("SELECT match, rules FROM segments WHERE id = $1", [k.segment_id])) as SegmentRules : null;
    const people = (await audience(this.db.pool, k.list_id, seg)).count;
    if (!people) throw new BadRequestException({ error: "empty_list", message: seg ? `Nobody subscribed to “${k.list_name}” matches the segment “${k.segment_name}”.` : `Nobody on “${k.list_name}” is subscribed.` });
    let testSize: number | null = null;
    if (ab) {
      const n = k.variants!.length + 1;
      testSize = Math.ceil((people * k.ab_test_percent) / 100);
      if (testSize < MIN_PER_VERSION * n) throw new BadRequestException({ error: "audience_too_small", message: `An A/B test of ${n} versions on ${k.ab_test_percent}% of the list needs at least ${MIN_PER_VERSION * n} people in the test group; this list gives ${testSize}. Test on a bigger share, or send one version.` });
    }
    await this.db.query(`UPDATE campaigns SET status = 'scheduled', scheduled_at = $2, segment_rules = $3, local_send_at = $4::timestamp, fallback_timezone = $5, ab_test_size = $6,
      ab_decide_at = NULL, winner = NULL, ab_result = NULL, updated_at = now() WHERE id = $1 AND status = 'draft'`, [id, when, seg ? JSON.stringify(seg) : null, local, fallback, testSize]);
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.scheduled", target: k.name, detail: { at: when.toISOString(), localTime: local, audience: people, abTestSize: testSize }, ip });
    return this.one(user, orgId, id);
  }

  async unschedule(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    const r = await this.db.one("UPDATE campaigns SET status = 'draft', scheduled_at = NULL, local_send_at = NULL, fallback_timezone = NULL, segment_rules = NULL, ab_test_size = NULL, updated_at = now() WHERE id = $1 AND status = 'scheduled' RETURNING id", [id]);
    if (!r) throw new ConflictException({ error: "not_scheduled", message: k.status === "sending" ? "It has started sending. Cancel it instead." : "It isn't scheduled." });
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.unscheduled", target: k.name, ip });
    return this.one(user, orgId, id);
  }

  /** Ends an A/B test early with the version a person chose; everyone else gets that version. */
  async chooseWinner(user: AuthUser, orgId: string, id: string, version: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCampaigns);
    const k = await this.get(orgId, id);
    if (!k.variants?.length) throw new BadRequestException({ error: "not_ab", message: "This campaign isn't an A/B test." });
    if (VERSIONS.indexOf(version as typeof VERSIONS[number]) > k.variants.length) throw new BadRequestException({ error: "invalid_request", message: `This campaign has no version ${version}.` });
    const result = pickWinner(await versionStats(this.db.pool, id), k.ab_metric, k.variants.length + 1);
    const r = await this.db.one(`UPDATE campaigns SET winner = $2, ab_result = $3, ab_decide_at = coalesce(ab_decide_at, now()), updated_at = now()
      WHERE id = $1 AND winner IS NULL AND status IN ('scheduled', 'sending') RETURNING id`, [id, version, JSON.stringify({ ...result, winner: version, chosenBy: user.email })]);
    if (!r) throw new ConflictException({ error: "already_decided", message: k.winner ? `Version ${k.winner} has already won.` : "The campaign isn't running." });
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.winner_chosen", target: k.name, detail: { version }, ip });
    return this.one(user, orgId, id);
  }

  /** Stops a campaign: nothing more is queued, and emails still waiting are not sent. Emails already handed to the relay can't be recalled. */
  async cancel(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    const stopped = await this.db.tx(async (c) => {
      // A campaign that has queued everyone can still be cancelled while some of its emails are waiting.
      const r = (await c.query(
        `UPDATE campaigns k SET status = 'cancelled', finished_at = now(), updated_at = now() WHERE k.id = $1
           AND (k.status IN ('scheduled', 'sending') OR (k.status = 'sent' AND EXISTS (SELECT 1 FROM messages x WHERE x.campaign_id = k.id AND x.status IN ('queued', 'deferred'))))
         RETURNING id`, [id])).rows[0];
      if (!r) throw new ConflictException({ error: "not_running", message: "Nothing left to stop: every email has already been handed over." });
      const ids = (await c.query("UPDATE messages SET status = 'cancelled', claimed_until = NULL WHERE campaign_id = $1 AND status IN ('queued', 'deferred') RETURNING id", [id])).rows.map((x) => x.id);
      if (ids.length) await c.query("INSERT INTO message_events (message_id, type, detail) SELECT unnest($1::uuid[]), 'cancelled', 'Not sent: the campaign was cancelled.'", [ids]);
      return ids.length;
    });
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.cancelled", target: k.name, detail: { stopped }, ip });
    return { ...(await this.one(user, orgId, id)), stopped };
  }
}

/**
 * Turns sending campaigns into messages, a batch at a time, within the sender's hourly and daily limits.
 * The delivery worker then sends them like any other message (DKIM, retries, bounces).
 */
@Injectable()
export class CampaignWorker implements OnModuleDestroy {
  private log = new Logger("CampaignWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private plans: PlanService) {}

  start(intervalMs = 5000) {
    if (!this.config.publicApiUrl) { this.log.warn("PUBLIC_API_URL is not set: campaigns can't be sent."); return; }
    this.timer = setInterval(() => void this.tick().then(() => heartbeat("campaigns"), (e) => { heartbeat("campaigns", false); this.log.error(e); }), intervalMs);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async tick(): Promise<number> {
    if (this.running || !this.config.publicApiUrl) return 0;
    this.running = true;
    try {
      await this.db.query("UPDATE campaigns SET status = 'sending', started_at = now() WHERE status = 'scheduled' AND scheduled_at <= now()");
      const ids = (await this.db.query("SELECT id FROM campaigns WHERE status = 'sending' AND held_at IS NULL ORDER BY started_at LIMIT 20")).rows.map((r) => r.id);
      let n = 0;
      for (const id of ids) n += await this.step(id);
      return n;
    } finally { this.running = false; }
  }

  private step(id: string): Promise<number> {
    return this.db.tx(async (c) => {
      const k = (await c.query(
        `SELECT k.*, to_char(k.local_send_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS local_text, l.name AS list_name, o.name AS org_name
           FROM campaigns k JOIN organisations o ON o.id = k.org_id LEFT JOIN contact_lists l ON l.id = k.list_id
          WHERE k.id = $1 AND k.status = 'sending' AND k.held_at IS NULL FOR UPDATE OF k SKIP LOCKED`, [id])).rows[0];
      if (!k) return 0;
      const versions = versionsOf(k);
      const ab = versions.length > 1;
      // A/B test: once the test group has had its time, the version with the best rate wins and the rest of the list gets it.
      if (ab && !k.winner) {
        if (k.ab_decide_at && new Date(k.ab_decide_at).getTime() <= Date.now()) {
          const result = pickWinner(await versionStats(c, id), k.ab_metric, versions.length);
          await c.query("UPDATE campaigns SET winner = $2, ab_result = $3 WHERE id = $1", [id, result.winner, JSON.stringify(result)]);
          k.winner = result.winner;
        } else if (k.ab_decide_at) return 0;
      }
      const testing = ab && !k.winner;
      // Same lock and counting as API sends, so campaigns and transactional mail share the sender's limits.
      const mod = (await c.query("SELECT paused_at, hourly_limit, daily_limit FROM mail_modules WHERE id = $1 FOR UPDATE", [k.module_id])).rows[0];
      if (mod.paused_at) return 0;
      const used = (await c.query(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour, count(*)::int AS day
           FROM messages WHERE module_id = $1 AND created_at > now() - interval '1 day' AND status <> 'suppressed'`, [k.module_id])).rows[0];
      // Cloud: also within the plan's monthly allowance (locks the organisation's subscription while counting).
      // Warm-up: a new sender's bulk mail rises gradually, day by day.
      const room = Math.min(mod.hourly_limit - used.hour, mod.daily_limit - used.day, BATCH, await this.plans.sendRoom(c, k.org_id, "campaigns"), await warmupRoom(c, k.module_id));
      if (room <= 0) return 0;
      let limit = room, inTest = 0;
      if (testing) {
        inTest = (await c.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1", [id])).rows[0].n;
        limit = Math.min(room, k.ab_test_size - inTest);
      }
      // Everyone subscribed who matches the segment and hasn't had this campaign yet (and, by time zone, whose local time has come).
      const params: unknown[] = [k.list_id, id];
      let where = `m.list_id = $1 AND m.status = 'subscribed' AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.campaign_id = $2 AND x.contact_id = ct.id)`;
      if (k.segment_rules) where += ` AND ${segmentSql(k.segment_rules, params)}`;
      const notYet = where;
      // Receiving domains the delivery guard has slowed down are skipped for now, not dropped.
      params.push(k.module_id);
      where += ` AND ${THROTTLED(`$${params.length}`, "ct.email")}`;
      if (k.local_text) {
        params.push(k.local_text, k.fallback_timezone ?? "UTC");
        where += ` AND ($${params.length - 1}::timestamp AT TIME ZONE coalesce(ct.timezone, $${params.length})) <= now()`;
      }
      // An A/B test group is a random sample (stable per campaign) rather than the first people on the list.
      const order = testing ? "md5(ct.id::text || $2::text)" : "ct.id";
      const people = limit > 0 && k.list_id ? (await c.query(
        `SELECT ct.id, ct.email, ct.name, ct.attributes, s.reason AS suppressed FROM list_members m JOIN contacts ct ON ct.id = m.contact_id
           LEFT JOIN suppressions s ON s.org_id = ct.org_id AND s.email = ct.email
          WHERE ${where} ORDER BY ${order} LIMIT ${Math.max(0, limit)}`, params)).rows : [];
      const winnerIdx = k.winner ? VERSIONS.indexOf(k.winner) : 0;
      for (const p of people) {
        const mid = randomUUID();
        const v = testing ? versionFor(p.id, id, versions.length) : winnerIdx;
        const url = `${this.config.publicApiUrl}/v1/unsubscribe/${unsubscribeToken(this.config.secretKey, mid)}`;
        const r = personalise({ ...k, ...versions[v] }, p, url);
        const html = k.track ? addTracking(r.html, { base: this.config.publicApiUrl!, secret: this.config.secretKey, messageId: mid, skip: [url] }) : r.html;
        const ins = (await c.query(
          `INSERT INTO messages (id, org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, campaign_id, contact_id, unsubscribe_url, variant)
           VALUES ($1,$2,$3,'(campaign)',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (module_id, idempotency_key) DO NOTHING RETURNING id`,
          [mid, k.org_id, k.module_id, p.email, r.subject, html, r.text, `campaign:${k.id}:${p.id}`, p.suppressed ? "suppressed" : "queued", k.id, p.id, url, ab ? VERSIONS[v] : null])).rows[0];
        if (ins) await c.query("INSERT INTO message_events (message_id, type, detail) VALUES ($1,$2,$3)", [mid, p.suppressed ? "suppressed" : "queued",
          p.suppressed ? `Not sent: the address is on the suppression list (${p.suppressed}).` : `Queued for the campaign “${k.name}”${ab ? ` (version ${VERSIONS[v]})` : ""}.`]);
      }
      if (testing) {
        // Test group complete (or the list was smaller than planned): wait, then decide.
        if (inTest + people.length >= k.ab_test_size || people.length < limit)
          await c.query("UPDATE campaigns SET ab_decide_at = now() + make_interval(mins => $2) WHERE id = $1", [id, k.ab_wait_minutes]);
        return people.length;
      }
      if (people.length < room) {
        // Done when nobody is left, including people whose local time hasn't come yet or whose domain is slowed down.
        const nParams = notYet.match(/\$\d+/g)?.reduce((a, x) => Math.max(a, Number(x.slice(1))), 0) ?? 0;
        const left = (await c.query(`SELECT 1 FROM list_members m JOIN contacts ct ON ct.id = m.contact_id WHERE ${notYet} LIMIT 1`, params.slice(0, nParams))).rowCount;
        if (!left) await c.query("UPDATE campaigns SET status = 'sent', finished_at = now() WHERE id = $1", [id]);
      }
      return people.length;
    });
  }
}

/** Per-version counts for an A/B test. */
export async function versionStats(q: Queryable, campaignId: string) {
  return (await q.query(
    `SELECT variant, count(*) FILTER (WHERE status IN ('accepted','bounced','complained'))::int AS handed_over,
            count(opened_at)::int AS opened, count(clicked_at)::int AS clicked
       FROM messages WHERE campaign_id = $1 AND variant IS NOT NULL GROUP BY variant`, [campaignId])).rows as { variant: string; handed_over: number; opened: number; clicked: number }[];
}

const uuid = new ParseUUIDPipe();
const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const Version = z.object({
  subject: z.string().trim().min(1, "Write a subject line.").max(200),
  html: z.string().min(1, "Write the email.").max(500_000), text: z.string().max(200_000).optional(),
});
const CampaignBody = Version.extend({
  name: z.string().trim().min(1, "Give the campaign a name.").max(120),
  moduleId: z.uuid("Choose who it's sent from."), listId: z.uuid("Choose a list."),
  segmentId: z.uuid().nullable().optional(),
  // Opens and clicks: on unless switched off.
  track: z.boolean().default(true),
  // A/B test: other versions of the subject and content (B, C, D), tried on part of the list first.
  variants: z.array(Version).max(3, "At most four versions (A to D).").optional(),
  abTest: z.object({
    percent: z.number().int().min(5).max(50).default(20),
    metric: z.enum(["opens", "clicks"]).default("clicks"),
    waitHours: z.number().min(0.5).max(168).default(4),
  }).optional(),
});
type CampaignInput = z.infer<typeof CampaignBody>;
const TestBody = z.object({ to: email, version: z.enum(VERSIONS).default("A") });
const ScheduleBody = z.object({
  at: z.iso.datetime({ offset: true }).optional(),
  // Time-zone sending: a wall-clock time sent at that hour in each recipient's own time zone.
  localTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "Use a date and time like 2026-12-24T09:00.").optional(),
  fallbackTimezone: z.string().max(64).optional(),
}).refine((b) => !(b.at && b.localTime), "Choose a moment or a local time, not both.");
const WinnerBody = z.object({ version: z.enum(VERSIONS) });

@Controller("orgs/:orgId/campaigns")
export class CampaignsController {
  constructor(private campaigns: CampaignsService) {}
  @Get() all(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.campaigns.all(u, o); }
  @Post() create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(CampaignBody)) b: CampaignInput, @Req() r: Request) { return this.campaigns.create(u, o, b, clientIp(r)); }
  @Get(":id") one(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.campaigns.one(u, o, id); }
  @Patch(":id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(CampaignBody)) b: CampaignInput, @Req() r: Request) { return this.campaigns.update(u, o, id, b, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.campaigns.remove(u, o, id, clientIp(r)); }
  @Post(":id/duplicate") duplicate(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.campaigns.duplicate(u, o, id, clientIp(r)); }
  @Post(":id/test") @HttpCode(202) test(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(TestBody)) b: z.infer<typeof TestBody>, @Req() r: Request) { return this.campaigns.test(u, o, id, b.to, b.version, clientIp(r)); }
  @Post(":id/schedule") @HttpCode(200) schedule(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ScheduleBody)) b: z.infer<typeof ScheduleBody>, @Req() r: Request) { return this.campaigns.schedule(u, o, id, b, clientIp(r)); }
  @Post(":id/winner") @HttpCode(200) winner(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(WinnerBody)) b: z.infer<typeof WinnerBody>, @Req() r: Request) { return this.campaigns.chooseWinner(u, o, id, b.version, clientIp(r)); }
  @Post(":id/unschedule") @HttpCode(200) unschedule(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.campaigns.unschedule(u, o, id, clientIp(r)); }
  @Post(":id/cancel") @HttpCode(200) cancel(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.campaigns.cancel(u, o, id, clientIp(r)); }
}

/**
 * Unsubscribe links from campaign emails. Opening the link only asks (mail scanners open links); the button, or a
 * mail app's one-click POST (RFC 8058), unsubscribes. Works without signing in.
 */
@Controller("unsubscribe")
export class UnsubscribeController {
  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  private page(res: Response, status: number, title: string, body: string) {
    res.status(status).set({ "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cache-control": "no-store" })
      .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f6fb;color:#10182c;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#fff;border-radius:16px;padding:32px;max-width:440px;margin:16px;box-shadow:0 8px 30px rgba(16,24,44,.08)}h1{font-size:22px;margin:0 0 12px}p{line-height:1.5}button{background:#315CF5;color:#fff;border:0;border-radius:10px;padding:12px 18px;font-size:16px;cursor:pointer}</style>
</head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`);
  }

  private async find(token: string) {
    const id = checkToken(this.config.secretKey, token);
    if (!id) return null;
    return this.db.one(
      `SELECT x.id, x.org_id, x.to_email, x.contact_id, x.automation_id, a.name AS automation_name, a.trigger_type, l.id AS list_id, l.name AS list_name, o.name AS org_name, m.status AS member_status,
              (SELECT 1 FROM automation_optouts ao WHERE ao.automation_id = a.id AND ao.email = x.to_email) AS opted_out
         FROM messages x JOIN organisations o ON o.id = x.org_id
         LEFT JOIN campaigns k ON k.id = x.campaign_id LEFT JOIN automations a ON a.id = x.automation_id
         LEFT JOIN contact_lists l ON l.id = COALESCE(k.list_id, a.list_id) LEFT JOIN list_members m ON m.list_id = l.id AND m.contact_id = x.contact_id
        WHERE x.id = $1 AND (x.campaign_id IS NOT NULL OR x.automation_id IS NOT NULL) AND x.unsubscribe_url IS NOT NULL`, [id]);
  }

  /** What the person is unsubscribing from, in words. */
  private what(m: { list_name: string | null; org_name: string; trigger_type: string | null; automation_name: string | null }) {
    if (m.list_name) return `${esc(m.org_name)}'s “${esc(m.list_name)}” list`;
    if (m.trigger_type === "event") return `these emails (“${esc(m.automation_name ?? "")}”) from ${esc(m.org_name)}`;
    return `emails from ${esc(m.org_name)}`;
  }

  @Public() @Get(":token")
  async ask(@Param("token") token: string, @Res() res: Response) {
    const m = await this.find(token);
    if (!m) return this.page(res, 404, "Link not recognised", "<p>This unsubscribe link isn't valid. If you copied it, check it's complete.</p>");
    const what = this.what(m);
    if (m.member_status === "unsubscribed" || m.opted_out) return this.page(res, 200, "You're already unsubscribed", `<p>${esc(m.to_email)} won't get emails from ${what} any more.</p>`);
    return this.page(res, 200, "Unsubscribe?", `<p>Stop sending ${what} to <b>${esc(m.to_email)}</b>?</p><form method="post"><button type="submit">Unsubscribe</button></form>`);
  }

  @Public() @Post(":token") @HttpCode(200)
  async confirm(@Param("token") token: string, @Res() res: Response) {
    const m = await this.find(token);
    if (!m) return this.page(res, 404, "Link not recognised", "<p>This unsubscribe link isn't valid. If you copied it, check it's complete.</p>");
    await this.db.tx(async (c) => {
      let changed: number | null;
      if (m.list_id && m.contact_id) {
        changed = (await c.query("UPDATE list_members SET status = 'unsubscribed', unsubscribed_at = now() WHERE list_id = $1 AND contact_id = $2 AND status = 'subscribed' RETURNING 1", [m.list_id, m.contact_id])).rowCount;
      } else if (m.automation_id && m.trigger_type === "event") {
        // Event automations (an app's lifecycle emails): stop this automation for the person, nothing else.
        changed = (await c.query("INSERT INTO automation_optouts (automation_id, email) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1", [m.automation_id, m.to_email])).rowCount;
      } else {
        // The list was deleted: stop all campaign mail to the address instead.
        changed = (await c.query("INSERT INTO suppressions (org_id, email, reason) VALUES ($1,$2,'unsubscribe') ON CONFLICT DO NOTHING RETURNING 1", [m.org_id, m.to_email])).rowCount;
      }
      if (m.automation_id) {
        const runs = (await c.query("UPDATE automation_runs SET status = 'stopped', stop_reason = 'Unsubscribed.', updated_at = now() WHERE automation_id = $1 AND email = $2 AND status = 'active' RETURNING id", [m.automation_id, m.to_email])).rows;
        for (const r of runs) await c.query("INSERT INTO automation_events (run_id, type, detail) VALUES ($1,'stopped','Unsubscribed through the link in an email.')", [r.id]);
      }
      if (changed) await c.query("INSERT INTO message_events (message_id, type, detail) VALUES ($1,'unsubscribed',$2)", [m.id, m.list_name ? `Unsubscribed from “${m.list_name}”.` : "Unsubscribed."]);
    });
    const what = this.what(m);
    return this.page(res, 200, "You're unsubscribed", `<p>${esc(m.to_email)} won't get emails from ${what} any more.</p>`);
  }
}
