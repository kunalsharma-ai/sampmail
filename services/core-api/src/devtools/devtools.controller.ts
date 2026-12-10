import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { AuditService } from "../audit/audit.service.js";
import { ModulesService } from "../mailer/modules.service.js";
import { WebhookService } from "../mailer/webhooks.js";
import { LAB_CLIENTS, PreflightService } from "./preflight.js";
import { SimulatorService, SCENARIOS } from "./simulator.js";
import { TraceService } from "./trace.js";
import { METRICS, SlaService, measure, judge, type Metric } from "./sla.js";
import { Db } from "../db/db.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";

const uuid = new ParseUUIDPipe();
const Vars = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,40}$/), z.string().max(10_000));
const clientIds = LAB_CLIENTS.map((c) => c.id) as [string, ...string[]];
const PreflightBody = z.object({
  subject: z.string().max(500).optional(), html: z.string().max(1_000_000).optional(), text: z.string().max(500_000).optional(),
  purpose: z.enum(["transactional", "marketing"]).default("transactional"),
  moduleId: z.uuid().optional(), template: z.string().trim().max(61).optional(), vars: Vars.optional(),
  checkLinks: z.boolean().default(false), clients: z.array(z.enum(clientIds)).max(LAB_CLIENTS.length).optional(),
});
const ReplayMessages = z.object({ ids: z.array(z.uuid()).max(1000).optional(), moduleId: z.uuid().optional(), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() });
const ReplayHooks = z.object({ ids: z.array(z.string().regex(/^\d{1,18}$/)).max(1000).optional(), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional(), event: z.string().max(40).optional(), includeDelivered: z.boolean().default(false) })
  .refine((b) => b.ids?.length || b.from || b.to, { message: "Choose webhook calls, or a time range." });
const HookQuery = z.object({ status: z.enum(["pending", "delivered", "failed"]).optional(), event: z.string().max(40).optional(), before: z.string().regex(/^\d{1,18}$/).optional() });
const SimulateBody = z.object({
  scenario: z.enum(["suppressed", ...Object.keys(SCENARIOS)] as [string, ...string[]]).default("delivered"),
  to: z.email().max(254).transform((s) => s.toLowerCase()).optional(),
  template: z.string().trim().toLowerCase().max(61).optional(), content: z.object({ subject: z.string().min(1).max(300), html: z.string().min(1).max(500_000), text: z.string().max(200_000).optional() }).optional(),
  vars: Vars.default({}), count: z.number().int().min(1).max(50).default(1),
}).refine((b) => !!b.template !== !!b.content, { message: "Choose a template, or give a subject and HTML.", path: ["template"] });
const email = z.email().max(254).transform((s) => s.toLowerCase());
const SlaBody = z.object({
  name: z.string().trim().min(2).max(100), moduleId: z.uuid().nullable().default(null), metric: z.enum(Object.keys(METRICS) as [Metric, ...Metric[]]),
  target: z.number().min(1).max(100), thresholdSeconds: z.number().int().min(1).max(86_400).nullable().optional(),
  windowMinutes: z.number().int().min(5).max(10_080).default(60), minSamples: z.number().int().min(1).max(100_000).default(20), alertEmails: z.array(email).max(20).default([]),
});
const SlaPatch = z.object({ name: z.string().trim().min(2).max(100).optional(), target: z.number().min(1).max(100).optional(), thresholdSeconds: z.number().int().min(1).max(86_400).optional(),
  windowMinutes: z.number().int().min(5).max(10_080).optional(), minSamples: z.number().int().min(1).max(100_000).optional(), alertEmails: z.array(email).max(20).optional() });

@Controller("orgs/:orgId")
export class DevtoolsController {
  constructor(private preflight: PreflightService, private traces: TraceService, private sim: SimulatorService, private mods: ModulesService, private hooks: WebhookService,
    private sla: SlaService, private audit: AuditService, private db: Db, private access: AccessService) {}

  // Preflight scanner and rendering lab.
  @Post("preflight") @HttpCode(200)
  scan(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(PreflightBody)) b: z.infer<typeof PreflightBody>) {
    return this.preflight.scan(u, o, b as Parameters<PreflightService["scan"]>[2]);
  }
  @Get("preflight/clients") clients() { return { clients: LAB_CLIENTS, spamFilter: this.preflight.spamFilter }; }

  // End-to-end trace.
  @Get("trace") search(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Query("q") q = "") { return this.traces.search(u, o, String(q).slice(0, 254)); }
  @Get("trace/:id") trace(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.traces.trace(u, o, id); }

  // Failed-event replay.
  @Post("messages/replay") @HttpCode(200)
  replayMessages(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(ReplayMessages)) b: z.infer<typeof ReplayMessages>, @Req() r: Request) {
    return this.traces.replayMessages(u, o, b, clientIp(r));
  }
  @Get("modules/:id/webhook-calls")
  async webhookCalls(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Query(new Zod(HookQuery)) q: z.infer<typeof HookQuery>) {
    await this.mods.module(u, o, id);
    return this.hooks.deliveries(id, q);
  }
  @Get("modules/:id/webhook-calls/:callId")
  async webhookCall(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("callId") callId: string) {
    await this.mods.module(u, o, id);
    const d = /^\d{1,18}$/.test(callId) ? await this.hooks.attempts(id, callId) : null;
    if (!d) throw new NotFoundException({ error: "not_found", message: "Webhook call not found for this sender." });
    return d;
  }
  @Post("modules/:id/webhook-calls/replay") @HttpCode(200)
  async replayHooks(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ReplayHooks)) b: z.infer<typeof ReplayHooks>, @Req() r: Request) {
    const m = await this.mods.module(u, o, id, CAN.manageModules);
    const n = await this.hooks.replay(id, b);
    await this.audit.record({ orgId: o, actorId: u.id, action: "webhooks.replayed", target: m.slug, detail: { requeued: n, ids: b.ids?.length ?? 0, from: b.from ?? null, to: b.to ?? null, event: b.event ?? null }, ip: clientIp(r) });
    return { requeued: n, webhookSet: !!m.webhook_url };
  }

  // Transactional simulator.
  @Get("simulator/scenarios") scenarios() { return this.sim.scenarios(); }
  @Post("modules/:id/simulate") @HttpCode(202)
  async simulate(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(SimulateBody)) b: z.infer<typeof SimulateBody>) {
    const m = await this.mods.module(u, o, id, CAN.manageModules);
    const out = [];
    for (let i = 0; i < b.count; i++) {
      const to = b.to ?? `${b.scenario}+${i + 1}@simulator.sampmail.test`;
      out.push(await this.sim.send({ keyId: "", orgId: o, moduleId: id, moduleSlug: m.slug, sandbox: true }, { to, template: b.template, content: b.content, vars: b.vars, idempotencyKey: `sim-${randomUUID()}` }, b.scenario));
    }
    return { messages: out, webhook: !!m.webhook_url };
  }
  @Get("modules/:id/simulated") async simulated(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { await this.mods.module(u, o, id); return this.sim.list(id); }
  @Delete("modules/:id/simulated") async clearSimulated(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) {
    await this.mods.module(u, o, id, CAN.manageModules);
    return { removed: await this.sim.clear(id) };
  }

  // SLA monitoring.
  @Get("sla") listSla(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.sla.list(u, o); }
  @Post("sla") createSla(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(SlaBody)) b: z.infer<typeof SlaBody>, @Req() r: Request) { return this.sla.create(u, o, b, clientIp(r)); }
  @Patch("sla/:id") updateSla(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(SlaPatch)) b: z.infer<typeof SlaPatch>, @Req() r: Request) { return this.sla.update(u, o, id, b, clientIp(r)); }
  @Delete("sla/:id") removeSla(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.sla.remove(u, o, id, clientIp(r)); }
  /** Measures one objective now, without waiting for the next minute's check (doesn't change its state). */
  @Post("sla/:id/measure") @HttpCode(200)
  async measureSla(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) {
    await this.access.require(u, o, CAN.view);
    const ob = await this.db.one("SELECT org_id, module_id, metric, threshold_seconds, window_minutes, target, min_samples FROM sla_objectives WHERE id = $1 AND org_id = $2", [id, o]);
    if (!ob) throw new NotFoundException({ error: "not_found", message: "Objective not found." });
    const m = await measure(this.db.pool, ob);
    return { ...m, ...judge(ob, m) };
  }
}
