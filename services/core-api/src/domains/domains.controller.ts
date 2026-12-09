import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { DomainsService } from "./domains.service.js";

const HOST = /^(?=.{4,253}$)(?!-)([a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;
const AddBody = z.object({
  name: z.string().trim().toLowerCase().transform((s) => s.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, ""))
    .pipe(z.string().regex(HOST, "Enter a domain like example.com, without www or https://.")),
});
const uuid = new ParseUUIDPipe();

@Controller("orgs/:orgId/domains")
export class DomainsController {
  constructor(private domains: DomainsService) {}

  @Post()
  add(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string, @Body(new Zod(AddBody)) b: z.infer<typeof AddBody>, @Req() req: Request) {
    return this.domains.add(u, orgId, b.name, clientIp(req));
  }

  @Get()
  list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string) {
    return this.domains.list(u, orgId);
  }

  @Get(":domainId")
  get(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string, @Param("domainId", uuid) id: string) {
    return this.domains.get(u, orgId, id);
  }

  @Post(":domainId/check") @HttpCode(200)
  check(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string, @Param("domainId", uuid) id: string, @Req() req: Request) {
    return this.domains.check(u, orgId, id, clientIp(req));
  }

  @Delete(":domainId")
  remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) orgId: string, @Param("domainId", uuid) id: string, @Req() req: Request) {
    return this.domains.remove(u, orgId, id, clientIp(req));
  }
}
