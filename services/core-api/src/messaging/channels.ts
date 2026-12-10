import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Headers, HttpCode, HttpException, HttpStatus, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { heartbeat } from "../common/metrics.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { open, seal } from "../crypto/secretbox.js";
import { WebhookService } from "../mailer/webhooks.js";
import { SendService } from "../mailer/send.service.js";
import { WalletService, type ChannelKind } from "./wallet.js";
import { PROVIDERS, normaliseStatus, sendHttpSms, sendWhatsApp, validPhone, whatsappSignatureOk, whatsappStatuses, type HttpSmsConfig, type HttpSmsSecrets, type Outgoing, type ProviderId, type SendResult, type WhatsAppConfig, type WhatsAppSecrets } from "./providers.js";

const MAX_ATTEMPTS = 4;
const STANDIN_NOTE = "Stand-in channel: kept in SampMail, not sent. Connect a real provider to send.";

const Template = z.object({ name: z.string().trim().min(1).max(100), language: z.string().trim().max(10).optional(), params: z.array(z.string().max(1000)).max(20).optional(), dltTemplateId: z.string().trim().max(40).optional() });
const ChannelBody = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("standin"), kind: z.enum(["sms", "whatsapp"]), name: z.string().trim().min(1).max(80) }),
  z.object({ provider: z.literal("whatsapp_cloud"), kind: z.literal("whatsapp").default("whatsapp"), name: z.string().trim().min(1).max(80),
    phoneNumberId: z.string().trim().regex(/^\d{5,30}$/, "The phone number ID is the long number from WhatsApp Manager → API setup."),
    accessToken: z.string().trim().min(20).max(1000), appSecret: z.string().trim().min(10).max(200).optional() }),
  z.object({ provider: z.literal("http_sms"), kind: z.literal("sms").default("sms"), name: z.string().trim().min(1).max(80),
    url: z.string().trim().url().max(500), senderId: z.string().trim().min(1).max(20),
    bodyTemplate: z.string().trim().min(5).max(4000).refine((t) => t.includes("{{to}}") || t.includes("{{to_digits}}"), "The body must include {{to}} (or {{to_digits}}).").refine((t) => t.includes("{{text}}") || t.includes("{{template}}"), "The body must include {{text}}."),
    idPath: z.string().trim().max(100).optional(), authHeader: z.string().trim().max(1000).regex(/^[A-Za-z0-9-]+:\s*\S/, "Write it as Header-Name: value").optional() }),
]);
const PatchBody = z.object({ name: z.string().trim().min(1).max(80).optional(), isDefault: z.literal(true).optional(), paused: z.boolean().optional() });
const SendBody = z.object({
  to: z.string().trim().refine(validPhone, "Use the international format, like +919812345678."),
  text: z.string().max(4096).optional(), template: Template.optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
}).refine((b) => !!b.text !== !!b.template, "Send either text or a template.");
const ApiSendBody = z.object({
  channel: z.enum(["sms", "whatsapp"]), to: z.string().trim().refine(validPhone, "Use the international format, like +919812345678."),
  text: z.string().max(4096).optional(), template: Template.optional(), idempotency_key: z.string().trim().min(8).max(200),
}).refine((b) => !!b.text !== !!b.template, "Send either text or a template.");

interface ChannelRow { id: string; org_id: string; kind: ChannelKind; provider: ProviderId; name: string; config: Record<string, unknown>; secrets_enc: string | null; paused_at: Date | null }

/**
 * Cross-channel messaging: SMS and WhatsApp alongside email. An organisation connects its own provider (WhatsApp
 * Cloud API, or any SMS gateway that takes an HTTP request); a stand-in channel is there for trying things out and
 * says plainly that nothing leaves SampMail. Messages are queued, sent by the ChannelWorker with retries, charged to
 * the communication wallet on Cloud, and kept up to date by the providers' delivery reports.
 */
@Injectable()
export class ChannelsService {
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private access: AccessService, private audit: AuditService, private hooks: WebhookService, private wallet: WalletService) {}

  private secrets<T>(ch: Pick<ChannelRow, "id" | "secrets_enc">): T { return JSON.parse(ch.secrets_enc ? open(this.config.secretKey, ch.secrets_enc, `channel:${ch.id}`) : "{}") as T; }

  view(ch: ChannelRow & { is_default?: boolean; created_at?: Date }) {
    const s = ch.provider === "http_sms" ? this.secrets<HttpSmsSecrets>(ch) : null;
    const wa = ch.provider === "whatsapp_cloud" ? this.secrets<WhatsAppSecrets>(ch) : null;
    const base = this.config.publicApiUrl ? `${this.config.publicApiUrl.replace(/\/$/, "")}/v1/channels/${ch.id}` : null;
    return {
      id: ch.id, kind: ch.kind, provider: ch.provider, providerLabel: PROVIDERS[ch.provider].label, name: ch.name, isDefault: !!ch.is_default, paused: !!ch.paused_at,
      standin: ch.provider === "standin", config: ch.config, createdAt: ch.created_at,
      // Where the provider sends delivery reports.
      statusUrl: base && s ? `${base}/status?token=${s.statusToken}` : null,
      whatsappWebhook: base && wa ? { url: `${base}/whatsapp`, verifyToken: wa.verifyToken ?? null, signed: !!wa.appSecret } : null,
    };
  }

  private async load(orgId: string, id: string) {
    const ch = await this.db.one<ChannelRow & { is_default: boolean; created_at: Date }>("SELECT * FROM messaging_channels WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!ch) throw new NotFoundException({ error: "not_found", message: "Channel not found." });
    return ch;
  }

  async list(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const rows = (await this.db.query<ChannelRow & { is_default: boolean; created_at: Date }>("SELECT * FROM messaging_channels WHERE org_id = $1 ORDER BY kind, is_default DESC, name", [orgId])).rows;
    const stats = (await this.db.query(
      `SELECT channel_id, count(*)::int AS total, count(*) FILTER (WHERE status IN ('sent', 'delivered', 'read'))::int AS sent,
              count(*) FILTER (WHERE status = 'delivered' OR status = 'read')::int AS delivered, count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE status = 'captured')::int AS captured, count(*) FILTER (WHERE status IN ('queued', 'sending'))::int AS waiting
         FROM channel_messages WHERE org_id = $1 AND created_at > now() - interval '30 days' GROUP BY channel_id`, [orgId])).rows;
    return { channels: rows.map((r) => ({ ...this.view(r), last30: stats.find((s) => s.channel_id === r.id) ?? null })), providers: PROVIDERS, wallet: this.wallet.enabled };
  }

  async create(user: AuthUser, orgId: string, b: z.infer<typeof ChannelBody>, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    let config: Record<string, unknown> = {}, secrets: Record<string, string> | null = null;
    if (b.provider === "whatsapp_cloud") {
      config = { phoneNumberId: b.phoneNumberId };
      secrets = { accessToken: b.accessToken, ...(b.appSecret ? { appSecret: b.appSecret } : {}), verifyToken: randomBytes(18).toString("base64url") };
    } else if (b.provider === "http_sms") {
      await this.hooks.assertSafeUrl(b.url);
      config = { url: b.url, senderId: b.senderId, bodyTemplate: b.bodyTemplate, idPath: b.idPath || null } satisfies HttpSmsConfig;
      secrets = { ...(b.authHeader ? { authHeader: b.authHeader } : {}), statusToken: randomBytes(18).toString("base64url") };
    }
    const r = await this.db.tx(async (c) => {
      const first = !(await c.query("SELECT 1 FROM messaging_channels WHERE org_id = $1 AND kind = $2 AND is_default", [orgId, b.kind])).rowCount;
      const ch = (await c.query<ChannelRow & { is_default: boolean; created_at: Date }>(
        "INSERT INTO messaging_channels (org_id, kind, provider, name, config, is_default, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (org_id, name) DO NOTHING RETURNING *",
        [orgId, b.kind, b.provider, b.name, JSON.stringify(config), first, user.id])).rows[0];
      if (!ch) throw new ConflictException({ error: "name_taken", message: "Another channel already has that name." });
      if (secrets) { ch.secrets_enc = seal(this.config.secretKey, JSON.stringify(secrets), `channel:${ch.id}`); await c.query("UPDATE messaging_channels SET secrets_enc = $2 WHERE id = $1", [ch.id, ch.secrets_enc]); }
      return ch;
    });
    await this.audit.record({ orgId, actorId: user.id, action: "channel.created", target: `${b.name} (${b.provider})`, ip });
    return this.view(r);
  }

  async update(user: AuthUser, orgId: string, id: string, b: z.infer<typeof PatchBody>, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    const ch = await this.load(orgId, id);
    await this.db.tx(async (c) => {
      if (b.name) await c.query("UPDATE messaging_channels SET name = $2 WHERE id = $1", [id, b.name]).catch(() => { throw new ConflictException({ error: "name_taken", message: "Another channel already has that name." }); });
      if (b.isDefault) { await c.query("UPDATE messaging_channels SET is_default = false WHERE org_id = $1 AND kind = $2", [orgId, ch.kind]); await c.query("UPDATE messaging_channels SET is_default = true WHERE id = $1", [id]); }
      if (b.paused !== undefined) await c.query("UPDATE messaging_channels SET paused_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1", [id, b.paused]);
    });
    await this.audit.record({ orgId, actorId: user.id, action: "channel.updated", target: ch.name, detail: b, ip });
    return this.view(await this.load(orgId, id));
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    const ch = await this.load(orgId, id);
    const waiting = (await this.db.one("SELECT count(*)::int AS n FROM channel_messages WHERE channel_id = $1 AND status IN ('queued', 'sending')", [id]))!.n;
    if (waiting) throw new ConflictException({ error: "messages_waiting", message: `${waiting} message${waiting === 1 ? " is" : "s are"} still waiting to go. Pause the channel and try again when they're done.` });
    // Paid but never sent can't happen here (nothing waits), so removing the channel removes only its history.
    await this.db.query("DELETE FROM messaging_channels WHERE id = $1", [id]);
    await this.audit.record({ orgId, actorId: user.id, action: "channel.removed", target: ch.name, ip });
    return { removed: true };
  }

  /** Queues a message: checks, charges the wallet and stores it in one transaction. Stand-in channels capture it. */
  async enqueue(orgId: string, ch: ChannelRow, m: Outgoing, idempotencyKey: string, source: string, moduleId: string | null = null) {
    if (ch.paused_at) throw new HttpException({ error: "channel_paused", message: `The channel “${ch.name}” is paused.` }, HttpStatus.SERVICE_UNAVAILABLE);
    if (ch.kind === "sms" && m.template && ch.provider === "whatsapp_cloud") throw new BadRequestException({ error: "template", message: "Templates are for WhatsApp." });
    return this.db.tx(async (c) => {
      const dup = (await c.query("SELECT id, status FROM channel_messages WHERE org_id = $1 AND idempotency_key = $2", [orgId, idempotencyKey])).rows[0];
      if (dup) return { id: dup.id as string, status: dup.status as string, duplicate: true, standin: ch.provider === "standin" };
      const suspended = (await c.query("SELECT 1 FROM organisations WHERE id = $1 AND suspended_at IS NOT NULL", [orgId])).rowCount;
      if (suspended) throw new ForbiddenException({ error: "suspended", message: "This organisation is suspended, so nothing can be sent." });
      const standin = ch.provider === "standin";
      const charged = standin ? { cost: 0, currency: null } : await this.wallet.charge(c, orgId, ch.kind, idempotencyKey);
      const row = (await c.query(
        `INSERT INTO channel_messages (org_id, channel_id, module_id, to_phone, body, template, idempotency_key, status, error, cost_minor, currency, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, status`,
        [orgId, ch.id, moduleId, m.to, m.text, m.template ? JSON.stringify(m.template) : null, idempotencyKey, standin ? "captured" : "queued", standin ? STANDIN_NOTE : null, charged.cost, charged.currency, source])).rows[0];
      return { id: row.id as string, status: row.status as string, duplicate: false, standin };
    });
  }

  async sendTest(user: AuthUser, orgId: string, id: string, b: z.infer<typeof SendBody>, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageModules);
    const ch = await this.load(orgId, id);
    const r = await this.enqueue(orgId, ch, { to: b.to, text: b.text ?? null, template: b.template ?? null }, b.idempotencyKey ?? `web-${randomBytes(9).toString("base64url")}`, "web");
    await this.audit.record({ orgId, actorId: user.id, action: "channel.message_sent", target: ch.name, detail: { to: b.to }, ip });
    return r;
  }

  /** Applications send with their module API key: POST /v1/messages/channel {channel: "sms"|"whatsapp", …}. */
  async apiSend(orgId: string, moduleId: string, sandbox: boolean, b: z.infer<typeof ApiSendBody>) {
    const ch = await this.db.one<ChannelRow>("SELECT * FROM messaging_channels WHERE org_id = $1 AND kind = $2 AND is_default", [orgId, b.channel]);
    if (!ch) throw new NotFoundException({ error: "no_channel", message: `This organisation has no ${b.channel === "sms" ? "SMS" : "WhatsApp"} channel yet. Add one in Messaging.` });
    // Sandbox keys never send: they behave like a stand-in channel.
    const use = sandbox ? { ...ch, provider: "standin" as const } : ch;
    return this.enqueue(orgId, use, { to: b.to, text: b.text ?? null, template: b.template ?? null }, b.idempotency_key, "api", moduleId);
  }

  async messages(user: AuthUser, orgId: string, q: { channel?: string; status?: string; before?: string }) {
    await this.access.require(user, orgId, CAN.view);
    const rows = (await this.db.query(
      `SELECT m.id, m.channel_id, c.name AS channel, c.kind, m.to_phone, left(coalesce(m.body, m.template->>'name'), 200) AS preview, m.template IS NOT NULL AS is_template,
              m.status, m.error, m.cost_minor, m.currency, m.source, m.attempts, m.created_at, m.sent_at, m.updated_at
         FROM channel_messages m JOIN messaging_channels c ON c.id = m.channel_id
        WHERE m.org_id = $1 AND ($2::uuid IS NULL OR m.channel_id = $2) AND ($3::text IS NULL OR m.status = $3) AND ($4::timestamptz IS NULL OR m.created_at < $4)
        ORDER BY m.created_at DESC LIMIT 50`, [orgId, q.channel || null, q.status || null, q.before || null])).rows;
    return rows.map((r) => ({ ...r, cost_minor: Number(r.cost_minor) }));
  }

  /** One attempt to hand a message to its provider. */
  async deliver(ch: ChannelRow, m: Outgoing): Promise<SendResult> {
    if (ch.provider === "whatsapp_cloud") return sendWhatsApp(this.config.whatsappGraphUrl ?? "https://graph.facebook.com/v23.0", ch.config as unknown as WhatsAppConfig, this.secrets<WhatsAppSecrets>(ch), m);
    if (ch.provider === "http_sms") {
      const cfg = ch.config as unknown as HttpSmsConfig;
      await this.hooks.assertSafeUrl(cfg.url).catch((e: Error) => { throw new Error(`Gateway address refused: ${e.message}`); });
      return sendHttpSms(cfg, this.secrets<HttpSmsSecrets>(ch), m);
    }
    return { ok: false, retry: false, error: STANDIN_NOTE };
  }

  // ---- delivery reports

  private async applyStatus(channelId: string, providerId: string, status: "sent" | "delivered" | "read" | "failed", error: string | null) {
    const order = { sent: 1, delivered: 2, read: 3, failed: 9 } as const;
    await this.db.tx(async (c) => {
      const m = (await c.query("SELECT id, org_id, status, cost_minor, currency, idempotency_key, channel_id FROM channel_messages WHERE channel_id = $1 AND provider_id = $2 FOR UPDATE", [channelId, providerId])).rows[0];
      if (!m || m.status === "failed" || m.status === "captured") return;
      const cur = order[m.status as keyof typeof order] ?? 0;
      if (status !== "failed" && order[status] <= cur) return;
      await c.query("UPDATE channel_messages SET status = $2, error = $3, updated_at = now() WHERE id = $1", [m.id, status, error]);
      // The provider couldn't deliver it after all: the wallet gets the money back.
      if (status === "failed" && m.currency) {
        const kind = (await c.query("SELECT kind FROM messaging_channels WHERE id = $1", [m.channel_id])).rows[0].kind;
        await this.wallet.refund(c, m.org_id, Number(m.cost_minor), m.currency, kind, m.idempotency_key, error ?? "not delivered");
      }
    });
  }

  async smsStatus(id: string, token: string | undefined, body: Record<string, unknown>) {
    const ch = await this.db.one<ChannelRow>("SELECT * FROM messaging_channels WHERE id = $1 AND provider = 'http_sms'", [id]).catch(() => null);
    const want = ch ? this.secrets<HttpSmsSecrets>(ch).statusToken : null;
    if (!ch || !want || !token || token.length !== want.length || !timingSafeEqual(Buffer.from(token), Buffer.from(want))) throw new ForbiddenException({ error: "forbidden", message: "Unknown channel or token." });
    const pid = String(body.id ?? body.message_id ?? body.messageId ?? body.MessageSid ?? body.request_id ?? "");
    const st = normaliseStatus(String(body.status ?? body.MessageStatus ?? body.state ?? ""));
    if (!pid || !st) throw new BadRequestException({ error: "unreadable", message: "Send the message id and a status." });
    await this.applyStatus(ch.id, pid, st, st === "failed" ? String(body.error ?? body.reason ?? body.ErrorMessage ?? "not delivered").slice(0, 300) : null);
    return { ok: true };
  }

  async whatsappVerify(id: string, mode: string | undefined, token: string | undefined, challenge: string | undefined) {
    const ch = await this.db.one<ChannelRow>("SELECT * FROM messaging_channels WHERE id = $1 AND provider = 'whatsapp_cloud'", [id]).catch(() => null);
    const want = ch ? this.secrets<WhatsAppSecrets>(ch).verifyToken : null;
    if (mode !== "subscribe" || !want || token !== want || !challenge) throw new ForbiddenException({ error: "forbidden", message: "Verification failed." });
    return challenge;
  }

  async whatsappEvent(id: string, raw: Buffer, signature: string | undefined) {
    const ch = await this.db.one<ChannelRow>("SELECT * FROM messaging_channels WHERE id = $1 AND provider = 'whatsapp_cloud'", [id]).catch(() => null);
    if (!ch) throw new NotFoundException({ error: "not_found", message: "Unknown channel." });
    const sec = this.secrets<WhatsAppSecrets>(ch);
    // Without the app secret the body can't be trusted, so it's ignored (and the channel page says to add it).
    if (!sec.appSecret || !Buffer.isBuffer(raw) || !whatsappSignatureOk(sec.appSecret, raw, signature)) throw new ForbiddenException({ error: "bad_signature", message: "Signature doesn't match." });
    let body: unknown; try { body = JSON.parse(raw.toString("utf8")); } catch { throw new BadRequestException({ error: "unreadable", message: "Not JSON." }); }
    for (const s of whatsappStatuses(body)) { const st = normaliseStatus(s.status); if (st) await this.applyStatus(ch.id, s.id, st, s.error); }
    return { ok: true };
  }
}

/** Sends queued SMS and WhatsApp messages, with retries for temporary failures and refunds for final ones. */
@Injectable()
export class ChannelWorker implements OnModuleDestroy {
  private log = new Logger("ChannelWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private db: Db, private channels: ChannelsService, private wallet: WalletService) {}

  start(intervalMs = 2000) {
    this.timer = setInterval(() => { void this.tick().then(() => heartbeat("channels"), (e) => { heartbeat("channels", false); this.log.error(e); }); }, intervalMs);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async tick(batch = 20) {
    if (this.running) return 0;
    this.running = true;
    try {
      const claimed = (await this.db.query(
        `UPDATE channel_messages m SET status = 'sending', attempts = attempts + 1, updated_at = now()
          WHERE m.id IN (SELECT x.id FROM channel_messages x JOIN messaging_channels c ON c.id = x.channel_id
                          WHERE x.status = 'queued' AND x.next_attempt_at <= now() AND c.paused_at IS NULL ORDER BY x.next_attempt_at LIMIT $1 FOR UPDATE OF x SKIP LOCKED)
          RETURNING m.*`, [batch])).rows;
      for (const m of claimed) {
        const ch = await this.db.one("SELECT * FROM messaging_channels WHERE id = $1", [m.channel_id]);
        const r = await this.channels.deliver(ch, { to: m.to_phone, text: m.body, template: m.template }).catch((e: Error) => ({ ok: false as const, retry: false, error: e.message }));
        if (r.ok) { await this.db.query("UPDATE channel_messages SET status = 'sent', provider_id = $2, sent_at = now(), error = NULL, updated_at = now() WHERE id = $1", [m.id, r.providerId]); continue; }
        if (r.retry && m.attempts < MAX_ATTEMPTS) {
          await this.db.query("UPDATE channel_messages SET status = 'queued', error = $2, next_attempt_at = now() + make_interval(secs => $3), updated_at = now() WHERE id = $1", [m.id, r.error.slice(0, 500), 30 * 2 ** m.attempts]);
          continue;
        }
        await this.db.tx(async (c) => {
          await c.query("UPDATE channel_messages SET status = 'failed', error = $2, updated_at = now() WHERE id = $1", [m.id, r.error.slice(0, 500)]);
          if (m.currency) await this.wallet.refund(c, m.org_id, Number(m.cost_minor), m.currency, ch.kind, m.idempotency_key, "not sent");
        });
      }
      return claimed.length;
    } finally { this.running = false; }
  }
}

const uuid = new ParseUUIDPipe();

@Controller()
export class ChannelsController {
  constructor(private c: ChannelsService, private send: SendService) {}
  @Get("orgs/:orgId/channels") list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.c.list(u, o); }
  @Post("orgs/:orgId/channels") create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(ChannelBody)) b: z.infer<typeof ChannelBody>, @Req() r: Request) { return this.c.create(u, o, b, clientIp(r)); }
  @Patch("orgs/:orgId/channels/:id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(PatchBody)) b: z.infer<typeof PatchBody>, @Req() r: Request) { return this.c.update(u, o, id, b, clientIp(r)); }
  @Delete("orgs/:orgId/channels/:id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.c.remove(u, o, id, clientIp(r)); }
  @Post("orgs/:orgId/channels/:id/send") @HttpCode(202) test(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(SendBody)) b: z.infer<typeof SendBody>, @Req() r: Request) { return this.c.sendTest(u, o, id, b, clientIp(r)); }
  @Get("orgs/:orgId/channel-messages") messages(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Query("channel") channel?: string, @Query("status") status?: string, @Query("before") before?: string) {
    if (channel && !/^[0-9a-f-]{36}$/i.test(channel)) throw new BadRequestException({ error: "invalid", message: "Unknown channel." });
    if (before && Number.isNaN(Date.parse(before))) throw new BadRequestException({ error: "invalid", message: "before must be a date." });
    return this.c.messages(u, o, { channel, status, before });
  }

  @Public() @Post("messages/channel") @HttpCode(202)
  async apiSend(@Headers("authorization") auth: string | undefined, @Body(new Zod(ApiSendBody)) b: z.infer<typeof ApiSendBody>, @Req() r: Request) {
    const k = await this.send.authenticate(auth, clientIp(r));
    return this.c.apiSend(k.orgId, k.moduleId, !!k.sandbox, b);
  }

  @Public() @Post("channels/:id/status") @HttpCode(200)
  status(@Param("id", uuid) id: string, @Query("token") token: string | undefined, @Body() body: Record<string, unknown>) { return this.c.smsStatus(id, token, body ?? {}); }
  @Public() @Get("channels/:id/whatsapp")
  async verify(@Param("id", uuid) id: string, @Query("hub.mode") mode: string | undefined, @Query("hub.verify_token") token: string | undefined, @Query("hub.challenge") challenge: string | undefined, @Res() res: Response) {
    res.type("text/plain").send(await this.c.whatsappVerify(id, mode, token, challenge));
  }
  @Public() @Post("channels/:id/whatsapp") @HttpCode(200)
  event(@Param("id", uuid) id: string, @Headers("x-hub-signature-256") sig: string | undefined, @Body() raw: Buffer) { return this.c.whatsappEvent(id, raw, sig); }
}
