import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe,
  Patch, Post, Req, Res, ServiceUnavailableException, type OnModuleDestroy,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { PlanService } from "../billing/plans.js";
import { SendService } from "../mailer/send.service.js";
import { cleanSubject, fill, htmlToText, variablesIn } from "../mailer/render.js";

/** Placeholders a campaign may use. */
export const CAMPAIGN_VARS = ["name", "first_name", "email", "unsubscribe_url"];
const BATCH = 500;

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
export function personalise(c: { subject: string; html: string; text_body: string; list_name?: string | null; org_name: string }, p: { email: string; name: string }, unsubscribeUrl: string | null,
  opts: { vars?: Record<string, string>; reason?: string } = {}) {
  const vars = { ...opts.vars, name: p.name, first_name: p.name.split(/\s+/)[0] ?? "", email: p.email, unsubscribe_url: unsubscribeUrl ?? "" };
  const reason = opts.reason ?? `you're on ${c.org_name}'s “${c.list_name ?? ""}” list`;
  // No unsubscribe link (staff notifications): no footer either.
  const own = !unsubscribeUrl || variablesIn(c.html).includes("unsubscribe_url");
  const html = fill(c.html, vars, true) + (own ? "" :
    `<p style="font-size:12px;line-height:1.5;color:#6b7280;margin-top:32px">You're getting this because ${esc(reason)}. <a href="${esc(unsubscribeUrl!)}" style="color:#6b7280">Unsubscribe</a></p>`);
  const text = fill(c.text_body, vars, false) + (!unsubscribeUrl || variablesIn(c.text_body).includes("unsubscribe_url") ? "" : `\n\n--\nYou're getting this because ${reason.replace(/[“”]/g, '"')}. Unsubscribe: ${unsubscribeUrl}`);
  return { subject: cleanSubject(fill(c.subject, vars, false)), html, text };
}

const COLS = "k.id, k.name, k.module_id, k.list_id, k.subject, k.html, k.text_body, k.status, k.scheduled_at, k.started_at, k.finished_at, k.created_at, k.updated_at";

@Injectable()
export class CampaignsService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private sender: SendService, @Inject(CONFIG) private config: Config, private plans: PlanService) {}

  private async get(orgId: string, id: string) {
    const k = await this.db.one(`SELECT ${COLS}, l.name AS list_name, m.name AS module_name, m.from_email, m.from_name, o.name AS org_name
      FROM campaigns k JOIN mail_modules m ON m.id = k.module_id JOIN organisations o ON o.id = k.org_id LEFT JOIN contact_lists l ON l.id = k.list_id
      WHERE k.id = $1 AND k.org_id = $2`, [id, orgId]);
    if (!k) throw new NotFoundException({ error: "not_found", message: "Campaign not found." });
    return k;
  }

  private async stats(id: string, listId: string | null) {
    const by = Object.fromEntries((await this.db.query("SELECT status, count(*)::int AS n FROM messages WHERE campaign_id = $1 GROUP BY status", [id])).rows.map((r) => [r.status, r.n]));
    const unsub = (await this.db.one("SELECT count(*)::int AS n FROM message_events e JOIN messages x ON x.id = e.message_id WHERE x.campaign_id = $1 AND e.type = 'unsubscribed'", [id]))!.n;
    const audience = listId ? (await this.db.one("SELECT count(*)::int AS n FROM list_members WHERE list_id = $1 AND status = 'subscribed'", [listId]))!.n : 0;
    const total = Object.values(by).reduce((a: number, b) => a + (b as number), 0);
    return {
      audience, queued: total,
      waiting: (by.queued ?? 0) + (by.sending ?? 0) + (by.deferred ?? 0), accepted: by.accepted ?? 0, bounced: by.bounced ?? 0, complained: by.complained ?? 0,
      failed: (by.failed ?? 0) + (by.expired ?? 0), suppressed: by.suppressed ?? 0, cancelled: by.cancelled ?? 0, unsubscribed: unsub,
    };
  }

  async all(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const rows = (await this.db.query(`SELECT k.id, k.name, k.subject, k.status, k.scheduled_at, k.started_at, k.finished_at, k.created_at, k.list_id, l.name AS list_name, m.name AS module_name
      FROM campaigns k JOIN mail_modules m ON m.id = k.module_id LEFT JOIN contact_lists l ON l.id = k.list_id WHERE k.org_id = $1 ORDER BY k.created_at DESC`, [orgId])).rows;
    return Promise.all(rows.map(async (r) => ({ ...r, stats: await this.stats(r.id, r.list_id) })));
  }

  async one(user: AuthUser, orgId: string, id: string) {
    await this.access.require(user, orgId, CAN.view);
    const k = await this.get(orgId, id);
    return { ...k, stats: await this.stats(id, k.list_id) };
  }

  private async check(orgId: string, b: { moduleId: string; listId: string; subject: string; html: string; text?: string }) {
    const m = await this.db.one("SELECT id FROM mail_modules WHERE id = $1 AND org_id = $2", [b.moduleId, orgId]);
    if (!m) throw new BadRequestException({ error: "invalid_request", message: "Choose who it's sent from.", fields: [{ field: "moduleId", problem: "Not a sender in this organisation." }] });
    const l = await this.db.one("SELECT id FROM contact_lists WHERE id = $1 AND org_id = $2", [b.listId, orgId]);
    if (!l) throw new BadRequestException({ error: "invalid_request", message: "Choose a list.", fields: [{ field: "listId", problem: "Not a list in this organisation." }] });
    const unknown = variablesIn(b.subject, b.html, b.text ?? "").filter((v) => !CAMPAIGN_VARS.includes(v));
    if (unknown.length) throw new BadRequestException({ error: "unknown_variables", message: `Campaigns can use {{${CAMPAIGN_VARS.join("}}, {{")}}}. Not known: ${unknown.map((v) => `{{${v}}}`).join(", ")}.` });
  }

  async create(user: AuthUser, orgId: string, b: CampaignInput, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageCampaigns);
    await this.plans.requireFeature(orgId, "campaigns");
    await this.check(orgId, b);
    const k = await this.db.one(
      `INSERT INTO campaigns (org_id, name, module_id, list_id, subject, html, text_body, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [orgId, b.name, b.moduleId, b.listId, cleanSubject(b.subject), b.html, b.text || htmlToText(b.html), user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.created", target: b.name, ip });
    return this.one(user, orgId, k!.id);
  }

  async update(user: AuthUser, orgId: string, id: string, b: CampaignInput, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    if (k.status !== "draft") throw new ConflictException({ error: "not_draft", message: "Only drafts can be changed. Unschedule it first, or duplicate it." });
    await this.check(orgId, b);
    await this.db.query("UPDATE campaigns SET name = $2, module_id = $3, list_id = $4, subject = $5, html = $6, text_body = $7, updated_at = now() WHERE id = $1",
      [id, b.name, b.moduleId, b.listId, cleanSubject(b.subject), b.html, b.text || htmlToText(b.html)]);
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
      `INSERT INTO campaigns (org_id, name, module_id, list_id, subject, html, text_body, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [orgId, `${k.name} (copy)`.slice(0, 120), k.module_id, k.list_id, k.subject, k.html, k.text_body, user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.created", target: `${k.name} (copy)`, ip });
    return this.one(user, orgId, n!.id);
  }

  /** One real email to one address, through the sender's normal checks. The unsubscribe link in a test does nothing. */
  async test(user: AuthUser, orgId: string, id: string, to: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    const p = personalise({ ...k, list_name: k.list_name ?? "(no list)" }, { email: to, name: user.name }, `${this.config.webAppUrl ?? "https://example.invalid"}/#test-unsubscribe`);
    const m = await this.db.one("SELECT slug FROM mail_modules WHERE id = $1", [k.module_id]);
    const res = await this.sender.send({ keyId: "", orgId, moduleId: k.module_id, moduleSlug: m!.slug }, { to, content: { subject: `[Test] ${p.subject}`, html: p.html, text: p.text }, vars: {}, idempotencyKey: `campaign-test-${randomUUID()}` });
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.test_sent", target: k.name, detail: { to, message: res.id }, ip });
    return res;
  }

  async schedule(user: AuthUser, orgId: string, id: string, at: string | undefined, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    if (!this.config.publicApiUrl) throw new ServiceUnavailableException({ error: "campaigns_unavailable", message: "Campaigns can't be sent until the server's public address (PUBLIC_API_URL) is set, because every email needs a working unsubscribe link." });
    const k = await this.get(orgId, id);
    if (k.status !== "draft") throw new ConflictException({ error: "not_draft", message: "This campaign has already been scheduled or sent." });
    await this.plans.requireFeature(orgId, "campaigns");
    if (!k.list_id) throw new BadRequestException({ error: "no_list", message: "Choose a list first." });
    const when = at ? new Date(at) : new Date();
    if (when.getTime() > Date.now() + 366 * 86_400_000) throw new BadRequestException({ error: "invalid_request", message: "Schedule it within a year.", fields: [{ field: "at", problem: "Too far ahead." }] });
    const mod = await this.db.one("SELECT paused_at FROM mail_modules WHERE id = $1", [k.module_id]);
    if (mod!.paused_at) throw new ConflictException({ error: "module_paused", message: `Sending from ${k.module_name} is paused. Resume it under Transactional Emails first.` });
    const audience = (await this.db.one("SELECT count(*)::int AS n FROM list_members WHERE list_id = $1 AND status = 'subscribed'", [k.list_id]))!.n;
    if (!audience) throw new BadRequestException({ error: "empty_list", message: `Nobody on “${k.list_name}” is subscribed.` });
    await this.db.query("UPDATE campaigns SET status = 'scheduled', scheduled_at = $2, updated_at = now() WHERE id = $1 AND status = 'draft'", [id, when]);
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.scheduled", target: k.name, detail: { at: when.toISOString(), audience }, ip });
    return this.one(user, orgId, id);
  }

  async unschedule(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageCampaigns, { type: "campaign", id });
    const k = await this.get(orgId, id);
    const r = await this.db.one("UPDATE campaigns SET status = 'draft', scheduled_at = NULL, updated_at = now() WHERE id = $1 AND status = 'scheduled' RETURNING id", [id]);
    if (!r) throw new ConflictException({ error: "not_scheduled", message: k.status === "sending" ? "It has started sending. Cancel it instead." : "It isn't scheduled." });
    await this.audit.record({ orgId, actorId: user.id, action: "campaign.unscheduled", target: k.name, ip });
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
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async tick(): Promise<number> {
    if (this.running || !this.config.publicApiUrl) return 0;
    this.running = true;
    try {
      await this.db.query("UPDATE campaigns SET status = 'sending', started_at = now() WHERE status = 'scheduled' AND scheduled_at <= now()");
      const ids = (await this.db.query("SELECT id FROM campaigns WHERE status = 'sending' ORDER BY started_at LIMIT 20")).rows.map((r) => r.id);
      let n = 0;
      for (const id of ids) n += await this.step(id);
      return n;
    } finally { this.running = false; }
  }

  private step(id: string): Promise<number> {
    return this.db.tx(async (c) => {
      const k = (await c.query(
        `SELECT k.*, l.name AS list_name, o.name AS org_name FROM campaigns k JOIN organisations o ON o.id = k.org_id LEFT JOIN contact_lists l ON l.id = k.list_id
          WHERE k.id = $1 AND k.status = 'sending' FOR UPDATE OF k SKIP LOCKED`, [id])).rows[0];
      if (!k) return 0;
      // Same lock and counting as API sends, so campaigns and transactional mail share the sender's limits.
      const mod = (await c.query("SELECT paused_at, hourly_limit, daily_limit FROM mail_modules WHERE id = $1 FOR UPDATE", [k.module_id])).rows[0];
      if (mod.paused_at) return 0;
      const used = (await c.query(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour, count(*)::int AS day
           FROM messages WHERE module_id = $1 AND created_at > now() - interval '1 day' AND status <> 'suppressed'`, [k.module_id])).rows[0];
      // Cloud: also within the plan's monthly allowance (locks the organisation's subscription while counting).
      const room = Math.min(mod.hourly_limit - used.hour, mod.daily_limit - used.day, BATCH, await this.plans.sendRoom(c, k.org_id, "campaigns"));
      if (room <= 0) return 0;
      const people = k.list_id ? (await c.query(
        `SELECT ct.id, ct.email, ct.name, s.reason AS suppressed FROM list_members m JOIN contacts ct ON ct.id = m.contact_id
           LEFT JOIN suppressions s ON s.org_id = ct.org_id AND s.email = ct.email
          WHERE m.list_id = $1 AND m.status = 'subscribed' AND ($2::uuid IS NULL OR ct.id > $2) ORDER BY ct.id LIMIT $3`, [k.list_id, k.cursor, room])).rows : [];
      for (const p of people) {
        const mid = randomUUID();
        const url = `${this.config.publicApiUrl}/v1/unsubscribe/${unsubscribeToken(this.config.secretKey, mid)}`;
        const r = personalise(k, p, url);
        const ins = (await c.query(
          `INSERT INTO messages (id, org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, campaign_id, contact_id, unsubscribe_url)
           VALUES ($1,$2,$3,'(campaign)',$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (module_id, idempotency_key) DO NOTHING RETURNING id`,
          [mid, k.org_id, k.module_id, p.email, r.subject, r.html, r.text, `campaign:${k.id}:${p.id}`, p.suppressed ? "suppressed" : "queued", k.id, p.id, url])).rows[0];
        if (ins) await c.query("INSERT INTO message_events (message_id, type, detail) VALUES ($1,$2,$3)", [mid, p.suppressed ? "suppressed" : "queued",
          p.suppressed ? `Not sent: the address is on the suppression list (${p.suppressed}).` : `Queued for the campaign “${k.name}”.`]);
      }
      if (people.length) await c.query("UPDATE campaigns SET cursor = $2 WHERE id = $1", [id, people[people.length - 1].id]);
      if (people.length < room) await c.query("UPDATE campaigns SET status = 'sent', finished_at = now() WHERE id = $1", [id]);
      return people.length;
    });
  }
}

const uuid = new ParseUUIDPipe();
const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const CampaignBody = z.object({
  name: z.string().trim().min(1, "Give the campaign a name.").max(120),
  moduleId: z.uuid("Choose who it's sent from."), listId: z.uuid("Choose a list."),
  subject: z.string().trim().min(1, "Write a subject line.").max(200),
  html: z.string().min(1, "Write the email.").max(500_000), text: z.string().max(200_000).optional(),
});
type CampaignInput = z.infer<typeof CampaignBody>;
const TestBody = z.object({ to: email });
const ScheduleBody = z.object({ at: z.iso.datetime({ offset: true }).optional() });

@Controller("orgs/:orgId/campaigns")
export class CampaignsController {
  constructor(private campaigns: CampaignsService) {}
  @Get() all(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.campaigns.all(u, o); }
  @Post() create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(CampaignBody)) b: CampaignInput, @Req() r: Request) { return this.campaigns.create(u, o, b, clientIp(r)); }
  @Get(":id") one(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.campaigns.one(u, o, id); }
  @Patch(":id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(CampaignBody)) b: CampaignInput, @Req() r: Request) { return this.campaigns.update(u, o, id, b, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.campaigns.remove(u, o, id, clientIp(r)); }
  @Post(":id/duplicate") duplicate(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.campaigns.duplicate(u, o, id, clientIp(r)); }
  @Post(":id/test") @HttpCode(202) test(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(TestBody)) b: z.infer<typeof TestBody>, @Req() r: Request) { return this.campaigns.test(u, o, id, b.to, clientIp(r)); }
  @Post(":id/schedule") @HttpCode(200) schedule(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ScheduleBody)) b: z.infer<typeof ScheduleBody>, @Req() r: Request) { return this.campaigns.schedule(u, o, id, b.at, clientIp(r)); }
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
