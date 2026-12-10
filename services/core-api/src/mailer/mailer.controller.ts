import { Body, Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { ModulesService } from "./modules.service.js";
import { SendService } from "./send.service.js";
import { WebhookService } from "./webhooks.js";
import { AuditService } from "../audit/audit.service.js";
import { CAN } from "../orgs/access.service.js";
import { randomUUID } from "node:crypto";

const uuid = new ParseUUIDPipe();
const slug = (max: number) => z.string().trim().toLowerCase().regex(new RegExp(`^[a-z0-9][a-z0-9-]{1,${max}}$`), "Use lowercase letters, numbers and dashes.");
const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const limit = z.number().int().min(1).max(10_000_000);

const ModuleBody = z.object({ slug: slug(40), name: z.string().trim().min(2).max(80), fromEmail: email, fromName: z.string().trim().min(1).max(80).refine((s) => !/[\r\n<>"]/.test(s), "Avoid line breaks, quotes and angle brackets."), hourlyLimit: limit, dailyLimit: limit });
const ModulePatch = z.object({ paused: z.boolean().optional(), hourlyLimit: limit.optional(), dailyLimit: limit.optional(), fromName: z.string().trim().min(1).max(80).refine((s) => !/[\r\n<>"]/.test(s)).optional() });
const cidr = z.string().trim().regex(/^[0-9a-fA-F:.]+(\/\d{1,3})?$/, "Use an IP address or range like 203.0.113.0/24.");
const KeyBody = z.object({ name: z.string().trim().min(1).max(80), allowedIps: z.array(cidr).max(50).default([]), sandbox: z.boolean().default(false) });
const TemplateBody = z.object({ kind: z.enum(["transactional", "otp"]), subject: z.string().min(1).max(200), html: z.string().min(1).max(200_000), text: z.string().min(1).max(100_000) });
const Vars = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,40}$/), z.string().max(10_000)).default({});
const PreviewBody = z.object({ vars: Vars });
const Content = z.object({ subject: z.string().min(1).max(300), html: z.string().min(1).max(500_000), text: z.string().max(200_000).optional() });
const SendBody = z.object({
  to: email, template: slug(60).optional(), content: Content.optional(), vars: Vars,
  idempotency_key: z.string().min(8, "Use at least 8 characters, unique per message.").max(200),
  expires_in: z.number().int().min(30).max(86_400).optional(),
  /** Bulk mail (survey invitations): adds List-Unsubscribe with one-click (RFC 8058). The product's URL must accept a POST. */
  unsubscribe_url: z.url({ protocol: /^https$/, error: "Use an https:// address." }).max(2000).optional(),
}).refine((b) => !!b.template !== !!b.content, { message: "Send either a template name or content (subject and html), not both.", path: ["template"] });
const SuppressBody = z.object({ email });
const STATUSES = ["queued", "sending", "deferred", "accepted", "failed", "expired", "suppressed", "bounced", "complained", "cancelled"] as const;
const MessageQuery = z.object({
  status: z.enum(STATUSES).optional(),
  q: z.string().trim().max(254).optional().transform((v) => v || undefined),
  before: z.iso.datetime({ offset: true }).optional(),
});
const TestSendBody = z.object({ to: email, template: slug(60).optional(), content: Content.optional(), vars: Vars })
  .refine((b) => !!b.template !== !!b.content, { message: "Send either a template name or content (subject and html), not both.", path: ["template"] });
const WebhookBody = z.object({ url: z.string().trim().max(2000) });

@Controller("orgs/:orgId")
export class ModulesController {
  constructor(private mods: ModulesService, private hooks: WebhookService, private audit: AuditService, private sender: SendService) {}

  /** Send one real message from the web app, through the same checks as the API (limits, suppression, pause). */
  @Post("modules/:id/test-send") @HttpCode(202)
  async testSend(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(TestSendBody)) b: z.infer<typeof TestSendBody>, @Req() r: Request) {
    const m = await this.mods.module(u, o, id, CAN.manageModules);
    const res = await this.sender.send({ keyId: "", orgId: o, moduleId: id, moduleSlug: m.slug }, { to: b.to, template: b.template, content: b.content, vars: b.vars, idempotencyKey: `test-${randomUUID()}` }, { source: "web_test", ip: clientIp(r) });
    await this.audit.record({ orgId: o, actorId: u.id, action: "module.test_sent", target: m.slug, detail: { to: b.to, template: b.template ?? "(content)", message: res.id }, ip: clientIp(r) });
    return res;
  }

  @Put("modules/:id/webhook")
  async setWebhook(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(WebhookBody)) b: z.infer<typeof WebhookBody>, @Req() r: Request) {
    const m = await this.mods.module(u, o, id, CAN.manageModules);
    const secret = await this.hooks.configure(id, b.url);
    await this.audit.record({ orgId: o, actorId: u.id, action: "webhook.configured", target: m.slug, detail: { url: b.url }, ip: clientIp(r) });
    return { url: b.url, secret, notice: "Copy the signing secret now. SampMail can't show it again. Setting the URL again creates a new secret." };
  }

  @Delete("modules/:id/webhook")
  async removeWebhook(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) {
    const m = await this.mods.module(u, o, id, CAN.manageModules);
    await this.hooks.remove(id);
    await this.audit.record({ orgId: o, actorId: u.id, action: "webhook.removed", target: m.slug, ip: clientIp(r) });
    return { ok: true };
  }

  @Get("modules/:id/webhook-deliveries")
  async webhookDeliveries(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) {
    await this.mods.module(u, o, id);
    return this.hooks.deliveries(id);
  }

  @Post("modules") create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(ModuleBody)) b: z.infer<typeof ModuleBody>, @Req() r: Request) { return this.mods.create(u, o, b, clientIp(r)); }
  @Get("modules") list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.mods.list(u, o); }
  @Patch("modules/:id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ModulePatch)) b: z.infer<typeof ModulePatch>, @Req() r: Request) { return this.mods.update(u, o, id, b, clientIp(r)); }

  @Post("modules/:id/keys") createKey(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(KeyBody)) b: z.infer<typeof KeyBody>, @Req() r: Request) { return this.mods.createKey(u, o, id, b, clientIp(r)); }
  @Get("modules/:id/keys") keys(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.mods.keys(u, o, id); }
  @Delete("modules/:id/keys/:keyId") revoke(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("keyId", uuid) k: string, @Req() r: Request) { return this.mods.revokeKey(u, o, id, k, clientIp(r)); }

  @Put("modules/:id/templates/:slug") putTemplate(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("slug") s: string, @Body(new Zod(TemplateBody)) b: z.infer<typeof TemplateBody>, @Req() r: Request) {
    return this.mods.putTemplate(u, o, id, new Zod(slug(60)).transform(s), b, clientIp(r));
  }
  @Get("modules/:id/templates") templates(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.mods.templates(u, o, id); }
  @Post("modules/:id/templates/:slug/preview") @HttpCode(200) preview(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("slug") s: string, @Body(new Zod(PreviewBody)) b: z.infer<typeof PreviewBody>) {
    return this.mods.preview(u, o, id, s, b.vars);
  }
  @Get("modules/:id/messages") messages(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Query(new Zod(MessageQuery)) q: z.infer<typeof MessageQuery>) { return this.mods.messages(u, o, id, q); }
  @Get("modules/:id/messages/:messageId") message(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("messageId", uuid) mid: string) { return this.mods.message(u, o, id, mid); }

  @Get("suppressions") suppressions(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.mods.suppressions(u, o); }
  @Post("suppressions") suppress(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(SuppressBody)) b: z.infer<typeof SuppressBody>, @Req() r: Request) { return this.mods.suppress(u, o, b.email, clientIp(r)); }
  @Delete("suppressions/:email") unsuppress(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("email") e: string, @Req() r: Request) { return this.mods.unsuppress(u, o, e.toLowerCase(), clientIp(r)); }
}

/** The API Sampledge modules call. Authenticated with a module API key, not a user session. */
@Controller()
export class SendController {
  constructor(private send: SendService) {}

  @Public() @Post("send") @HttpCode(202)
  async create(@Headers("authorization") auth: string | undefined, @Body(new Zod(SendBody)) b: z.infer<typeof SendBody>, @Req() r: Request) {
    const ctx = await this.send.authenticate(auth, clientIp(r));
    return this.send.send(ctx, { to: b.to, template: b.template, content: b.content, vars: b.vars, idempotencyKey: b.idempotency_key, expiresIn: b.expires_in, unsubscribeUrl: b.unsubscribe_url }, { source: "api", ip: clientIp(r) });
  }

  @Public() @Get("messages/:id")
  async status(@Headers("authorization") auth: string | undefined, @Param("id", uuid) id: string, @Req() r: Request) {
    const ctx = await this.send.authenticate(auth, clientIp(r));
    return this.send.status(ctx, id);
  }
}
