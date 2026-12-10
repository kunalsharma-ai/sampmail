import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { CloudsService } from "./clouds.js";
import { AutoscaleService } from "./autoscale.js";
import { HealingService } from "./healing.js";
import { TwinService } from "./twin.js";

const uuid = new ParseUUIDPipe();
const host = z.string().trim().toLowerCase().max(253).regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Use a full host name, like mail3.example.com.");
const slug = z.string().trim().min(1).max(60).regex(/^[a-zA-Z0-9._-]+$/);
// A provider-compatible API somewhere else: HTTPS, or plain HTTP only on this machine (tests).
const apiUrl = z.url().max(300).refine((u) => { const x = new URL(u); return x.protocol === "https:" || (x.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(x.hostname)); },
  "Use an https:// address.").nullable().optional();

const AccountBody = z.object({
  name: z.string().trim().min(2).max(80), provider: z.enum(["hetzner", "digitalocean", "vultr"]), token: z.string().trim().min(10).max(500),
  apiUrl, region: slug.optional(), size: slug.optional(), image: slug.optional(), port25Open: z.boolean().default(false),
});
const AccountPatch = z.object({ port25Open: z.boolean().optional(), region: slug.optional(), size: slug.optional() });
const MachineBody = z.object({
  accountId: z.uuid(), name: z.string().trim().min(2).max(80), hostname: host, region: slug.optional(), size: slug.optional(),
  purpose: z.enum(["mailboxes", "transactional", "marketing", "all"]), emailsPerDay: z.number().int().min(100).max(10_000_000), poolId: z.uuid().nullable().optional(), autoDeploy: z.boolean().default(false),
});
const PolicyBody = z.object({
  name: z.string().trim().min(2).max(80), purpose: z.enum(["transactional", "marketing", "all"]), poolId: z.uuid().nullable().optional(), accountId: z.uuid(),
  region: slug.optional(), size: slug.optional(), hostnamePattern: z.string().trim().toLowerCase().max(253).refine((p) => p.includes("{n}") && host.safeParse(p.replace("{n}", "1")).success, "Use a host name with {n} for the number, like send{n}.example.com."),
  emailsPerDay: z.number().int().min(100).max(10_000_000), minServers: z.number().int().min(0).max(50).default(1), maxServers: z.number().int().min(1).max(50),
  scaleUpPct: z.number().int().min(10).max(100).default(75), scaleDownPct: z.number().int().min(0).max(90).default(25),
  backlogMinutes: z.number().int().min(1).max(1440).default(10), cooldownMinutes: z.number().int().min(5).max(1440).default(30), mode: z.enum(["recommend", "automatic"]).default("recommend"),
}).refine((b) => b.maxServers >= b.minServers, { message: "The maximum can't be below the minimum.", path: ["maxServers"] })
  .refine((b) => b.scaleDownPct < b.scaleUpPct, { message: "Scale down below the scale-up level.", path: ["scaleDownPct"] });
const PolicyPatch = z.object({ enabled: z.boolean().optional(), mode: z.enum(["recommend", "automatic"]).optional(), minServers: z.number().int().min(0).max(50).optional(),
  maxServers: z.number().int().min(1).max(50).optional(), scaleUpPct: z.number().int().min(10).max(100).optional(), scaleDownPct: z.number().int().min(0).max(90).optional() });
const Decide = z.object({ approve: z.boolean() });
const HealBody = z.object({ autoHeal: z.boolean() });
const Scenario = z.object({
  serversDown: z.array(z.uuid()).max(100).optional(), trafficFactor: z.number().min(0).max(100).optional(), ipsListed: z.array(z.union([z.ipv4(), z.ipv6()])).max(500).optional(),
  addServers: z.array(z.object({ pool: z.string().max(60).nullable(), emailsPerDay: z.number().int().min(100).max(10_000_000) })).max(20).optional(),
});

@Controller("platform/infra")
export class InfraController {
  constructor(private clouds: CloudsService, private scale: AutoscaleService, private healing: HealingService, private twin: TwinService) {}

  // Multi-cloud: accounts and machines.
  @Get("clouds") accounts(@CurrentUser() u: AuthUser) { return this.clouds.list(u); }
  @Post("clouds") add(@CurrentUser() u: AuthUser, @Body(new Zod(AccountBody)) b: z.infer<typeof AccountBody>, @Req() r: Request) { return this.clouds.add(u, b, clientIp(r)); }
  @Patch("clouds/:id") updateAccount(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(AccountPatch)) b: z.infer<typeof AccountPatch>, @Req() r: Request) { return this.clouds.update(u, id, b, clientIp(r)); }
  @Delete("clouds/:id") removeAccount(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.clouds.remove(u, id, clientIp(r)); }
  @Get("machines") machines(@CurrentUser() u: AuthUser) { return this.clouds.machines(u); }
  @Post("machines") createMachine(@CurrentUser() u: AuthUser, @Body(new Zod(MachineBody)) b: z.infer<typeof MachineBody>, @Req() r: Request) { return this.clouds.createMachine(u, b, clientIp(r)); }
  @Delete("machines/:id") removeMachine(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.clouds.removeMachine(u, id, clientIp(r)); }

  // Auto-scaling.
  @Get("scaling") policies(@CurrentUser() u: AuthUser) { return this.scale.list(u); }
  @Post("scaling") createPolicy(@CurrentUser() u: AuthUser, @Body(new Zod(PolicyBody)) b: z.infer<typeof PolicyBody>, @Req() r: Request) { return this.scale.create(u, b, clientIp(r)); }
  @Patch("scaling/:id") updatePolicy(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(PolicyPatch)) b: z.infer<typeof PolicyPatch>, @Req() r: Request) { return this.scale.update(u, id, b, clientIp(r)); }
  @Delete("scaling/:id") removePolicy(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.scale.remove(u, id, clientIp(r)); }
  @Post("scaling/:id/evaluate") @HttpCode(200) evaluate(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string) { return this.scale.evaluateNow(u, id); }
  @Post("scaling-actions/:id") @HttpCode(200) decide(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(Decide)) b: z.infer<typeof Decide>, @Req() r: Request) { return this.scale.decideAction(u, id, b.approve, clientIp(r)); }

  // Self-healing.
  @Get("healing") heal(@CurrentUser() u: AuthUser) { return this.healing.list(u); }
  @Patch("healing/:serverId") setHeal(@CurrentUser() u: AuthUser, @Param("serverId", uuid) id: string, @Body(new Zod(HealBody)) b: z.infer<typeof HealBody>, @Req() r: Request) { return this.healing.setAutoHeal(u, id, b.autoHeal, clientIp(r)); }

  // Digital twin.
  @Get("twin") model(@CurrentUser() u: AuthUser) { return this.twin.get(u); }
  @Post("twin/simulate") @HttpCode(200) simulate(@CurrentUser() u: AuthUser, @Body(new Zod(Scenario)) b: z.infer<typeof Scenario>) { return this.twin.run(u, b); }
}
