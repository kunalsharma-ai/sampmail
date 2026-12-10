import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Req } from "@nestjs/common";
import { GeoService } from "../billing/geo.js";
import type { Request } from "express";
import { z } from "zod";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN, ROLES } from "./access.service.js";
import { OrgsService } from "./orgs.service.js";

const CreateBody = z.object({ name: z.string().trim().min(2, "Use at least 2 characters.").max(120), slug: z.string().trim().max(48).optional() });
const UpdateBody = z.object({ name: z.string().trim().min(2).max(120).optional(), requireMfa: z.boolean().optional() });
const role = z.enum(ROLES as [string, ...string[]], "Choose a valid role.") as z.ZodType<(typeof ROLES)[number]>;
const customRoleId = z.uuid().nullish();
const AddBody = z.object({ email: z.email("Enter a valid email address.").transform((s) => s.toLowerCase()), role, customRoleId });
const RoleBody = z.object({ role, customRoleId });
const uuid = new ParseUUIDPipe();

@Controller("orgs")
export class OrgsController {
  constructor(private orgs: OrgsService, private audit: AuditService, private access: AccessService, private geo: GeoService) {}

  @Post()
  create(@CurrentUser() u: AuthUser, @Body(new Zod(CreateBody)) b: z.infer<typeof CreateBody>, @Req() req: Request) {
    return this.orgs.create(u, b, clientIp(req), this.geo.countryOf(req));
  }

  @Get(":orgId")
  get(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string) {
    return this.orgs.get(u, orgId);
  }

  @Patch(":orgId")
  update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string, @Body(new Zod(UpdateBody)) b: z.infer<typeof UpdateBody>, @Req() req: Request) {
    return this.orgs.update(u, orgId, b, clientIp(req));
  }

  @Get(":orgId/members")
  members(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string) {
    return this.orgs.members(u, orgId);
  }

  @Post(":orgId/members")
  add(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string, @Body(new Zod(AddBody)) b: z.infer<typeof AddBody>, @Req() req: Request) {
    return this.orgs.addMember(u, orgId, b, clientIp(req));
  }

  @Patch(":orgId/members/:userId")
  changeRole(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string, @Param("userId", uuid) userId: string, @Body(new Zod(RoleBody)) b: z.infer<typeof RoleBody>, @Req() req: Request) {
    return this.orgs.changeRole(u, orgId, userId, b.role, clientIp(req), b.customRoleId ?? null);
  }

  @Delete(":orgId/members/:userId")
  remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string, @Param("userId", uuid) userId: string, @Req() req: Request) {
    return this.orgs.removeMember(u, orgId, userId, clientIp(req));
  }

  @Get(":orgId/audit")
  async auditLog(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string) {
    await this.access.require(u, orgId, CAN.readAudit);
    return this.audit.list(orgId);
  }

  @Get(":orgId/audit/verify")
  async verifyAudit(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string) {
    await this.access.require(u, orgId, CAN.readAudit);
    const broken = await this.audit.verify(orgId);
    return broken ? { intact: false, firstBrokenEvent: broken } : { intact: true };
  }
}
