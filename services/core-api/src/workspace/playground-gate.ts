import { ForbiddenException, Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from "@nestjs/common";
import type { Request } from "express";
import type { Observable } from "rxjs";
import { Db } from "../db/db.service.js";

/** What a practice organisation can't change: anything that reaches real people, real servers or real money. */
const BLOCKED = /^\/v1\/orgs\/([0-9a-f-]{36})\/(members|invitations|sso|scim|billing|reseller|pools|modules\/[^/]+\/pool|servers\/[^/]+\/(validate|deploy|rollback|health))(\/|$)/i;

@Injectable()
export class PlaygroundGate implements NestInterceptor {
  constructor(private db: Db) {}
  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (ctx.getType() !== "http") return next.handle();
    const req = ctx.switchToHttp().getRequest() as Request;
    if (req.method === "GET") return next.handle();
    const m = BLOCKED.exec((req.originalUrl ?? req.url).split("?")[0]);
    if (m && (await this.db.one("SELECT playground FROM organisations WHERE id = $1", [m[1]]))?.playground)
      throw new ForbiddenException({ error: "practice_only", message: "This is a practice organisation in the Safe Playground: inviting people, billing, single sign-on and touching real servers are switched off here. Everything else works, and mail is kept instead of sent." });
    return next.handle();
  }
}
