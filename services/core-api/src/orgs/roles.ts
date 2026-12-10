import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { AccessService, ALL_PERMISSIONS, BUILT_IN_ROLES, CAN, PERMISSIONS, SCOPE_TYPES, type Permission, type ScopeType } from "./access.service.js";

/** Where each kind of scope lives, so a scope can only name something that belongs to the organisation. */
const SCOPE_TABLES: Partial<Record<ScopeType, { table: string; label: string }>> = {
  module: { table: "mail_modules", label: "name" },
  domain: { table: "domains", label: "name::text" },
  mailbox: { table: "mailboxes", label: "address::text" },
  campaign: { table: "campaigns", label: "name" },
  workflow: { table: "automations", label: "name" },
};

/**
 * Custom roles (an organisation's own bundles of permissions) and scopes (limiting a member to particular modules,
 * domains, mailboxes, campaigns or workflows). Managing either needs members.manage. Nobody except an owner can hand
 * out a permission they don't have themselves, so roles can't be used to climb.
 */
@Injectable()
export class RolesService {
  constructor(private db: Db, private audit: AuditService, private access: AccessService) {}

  /** Scope types that can be used today: those whose things exist in this build. */
  static scopeTypes() { return SCOPE_TYPES.filter((t) => SCOPE_TABLES[t] || t === "server"); }

  async catalogue(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const custom = (await this.db.query(
      `SELECT r.id, r.name::text AS name, r.description, r.permissions, r.created_at, r.updated_at,
              (SELECT count(*)::int FROM memberships m WHERE m.custom_role_id = r.id) AS members
         FROM org_roles r WHERE r.org_id = $1 ORDER BY r.name`, [orgId])).rows;
    return {
      permissions: Object.entries(PERMISSIONS).map(([id, description]) => ({ id, description })),
      builtIn: Object.entries(BUILT_IN_ROLES).map(([id, r]) => ({ id, label: r.label, description: r.description, permissions: r.permissions })),
      custom,
      scopeTypes: RolesService.scopeTypes(),
    };
  }

  private async guardGrant(user: AuthUser, orgId: string, permissions: Permission[]) {
    const me = await this.access.membership(user.id, orgId);
    if (me?.role === "owner") return;
    const missing = permissions.filter((p) => !me?.permissions.includes(p));
    if (missing.length) throw new ForbiddenException({ error: "forbidden", message: `You can't hand out permissions you don't have yourself: ${missing.map((p) => PERMISSIONS[p]).join("; ")}.` });
  }

  private clean(perms: string[]): Permission[] {
    const bad = perms.filter((p) => !(p in PERMISSIONS));
    if (bad.length) throw new BadRequestException({ error: "bad_permission", message: `Unknown permission: ${bad.join(", ")}.` });
    return [...new Set(["org.view", ...perms])] as Permission[];
  }

  async create(user: AuthUser, orgId: string, b: RoleInput, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageMembers);
    const permissions = this.clean(b.permissions);
    await this.guardGrant(user, orgId, permissions);
    if (Object.values(BUILT_IN_ROLES).some((r) => r.label.toLowerCase() === b.name.toLowerCase())) throw new ConflictException({ error: "name_taken", message: `“${b.name}” is a built-in role. Choose another name.` });
    const r = await this.db.one(
      "INSERT INTO org_roles (org_id, name, description, permissions) VALUES ($1,$2,$3,$4) ON CONFLICT (org_id, name) DO NOTHING RETURNING id, name::text AS name, description, permissions",
      [orgId, b.name, b.description, permissions]);
    if (!r) throw new ConflictException({ error: "name_taken", message: `There's already a role called “${b.name}”.` });
    await this.audit.record({ orgId, actorId: user.id, action: "role.created", target: b.name, detail: { permissions }, ip });
    return r;
  }

  async update(user: AuthUser, orgId: string, id: string, b: RoleInput, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageMembers);
    const permissions = this.clean(b.permissions);
    await this.guardGrant(user, orgId, permissions);
    const before = await this.db.one("SELECT name::text AS name, permissions FROM org_roles WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!before) throw new NotFoundException({ error: "not_found", message: "Role not found." });
    // Narrowing a role someone above you holds would also be a way to climb relative to them; only grants are guarded.
    try {
      const r = await this.db.one("UPDATE org_roles SET name = $3, description = $4, permissions = $5, updated_at = now() WHERE id = $1 AND org_id = $2 RETURNING id, name::text AS name, description, permissions",
        [id, orgId, b.name, b.description, permissions]);
      await this.audit.record({ orgId, actorId: user.id, action: "role.updated", target: b.name, detail: { from: before.permissions, to: permissions, ...(before.name !== b.name ? { renamedFrom: before.name } : {}) }, ip });
      return r;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "name_taken", message: `There's already a role called “${b.name}”.` });
      throw e;
    }
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageMembers);
    const used = (await this.db.one("SELECT count(*)::int AS n FROM memberships WHERE custom_role_id = $1", [id]))!.n as number;
    if (used) throw new ConflictException({ error: "role_in_use", message: `${used} ${used === 1 ? "person has" : "people have"} this role. Give them another role first.` });
    const r = await this.db.one("DELETE FROM org_roles WHERE id = $1 AND org_id = $2 RETURNING name::text AS name", [id, orgId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "Role not found." });
    await this.audit.record({ orgId, actorId: user.id, action: "role.deleted", target: r.name, ip });
    return { ok: true };
  }

  async scopes(user: AuthUser, orgId: string, userId: string) {
    await this.access.require(user, orgId, CAN.view);
    return this.describeScopes(orgId, userId);
  }

  private async describeScopes(orgId: string, userId: string) {
    const rows = (await this.db.query("SELECT scope_type, scope_id FROM membership_scopes WHERE org_id = $1 AND user_id = $2 ORDER BY scope_type", [orgId, userId])).rows;
    const out: { type: ScopeType; id: string; name: string }[] = [];
    for (const r of rows) {
      const t = SCOPE_TABLES[r.scope_type as ScopeType];
      const name = t ? (await this.db.one(`SELECT ${t.label} AS name FROM ${t.table} WHERE id = $1`, [r.scope_id]))?.name : null;
      out.push({ type: r.scope_type, id: r.scope_id, name: name ?? (await this.otherName(r.scope_type, r.scope_id)) ?? "(removed)" });
    }
    return out;
  }

  private async otherName(type: ScopeType, id: string): Promise<string | null> {
    if (type !== "server") return null;
    const exists = await this.db.one("SELECT to_regclass('mail_servers') IS NOT NULL AS ok");
    return exists?.ok ? (await this.db.one("SELECT name FROM mail_servers WHERE id = $1", [id]))?.name ?? null : null;
  }

  /** Replaces a member's scopes. An empty list for a type means no limit for that type. */
  async setScopes(user: AuthUser, orgId: string, userId: string, scopes: { type: ScopeType; id: string }[], ip: string | null) {
    await this.access.require(user, orgId, CAN.manageMembers);
    const target = await this.db.one("SELECT m.role, u.email::text AS email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.user_id = $2", [orgId, userId]);
    if (!target) throw new NotFoundException({ error: "not_found", message: "This person isn't a member." });
    if (target.role === "owner" || target.role === "admin") throw new BadRequestException({ error: "not_limitable", message: "Owners and organisation admins can't be limited to particular things. Give them a narrower role first." });
    for (const s of scopes) {
      const t = SCOPE_TABLES[s.type];
      const ok = t ? await this.db.one(`SELECT 1 FROM ${t.table} WHERE id = $1 AND org_id = $2`, [s.id, orgId])
        : s.type === "server" && (await this.db.one("SELECT to_regclass('mail_servers') IS NOT NULL AS ok"))?.ok ? await this.db.one("SELECT 1 FROM mail_servers WHERE id = $1 AND org_id = $2", [s.id, orgId]) : null;
      if (!ok) throw new BadRequestException({ error: "bad_scope", message: `That ${s.type} doesn't exist in this organisation.` });
    }
    await this.db.tx(async (c) => {
      await c.query("DELETE FROM membership_scopes WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
      for (const s of scopes) await c.query("INSERT INTO membership_scopes (org_id, user_id, scope_type, scope_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [orgId, userId, s.type, s.id]);
      await this.audit.record({ orgId, actorId: user.id, action: "member.scopes_set", target: target.email, detail: { scopes }, ip }, c);
    });
    return this.describeScopes(orgId, userId);
  }
}

const RoleBody = z.object({
  name: z.string().trim().min(2, "Use at least 2 characters.").max(60),
  description: z.string().trim().max(300).default(""),
  permissions: z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]], "Unknown permission.")).max(ALL_PERMISSIONS.length),
});
type RoleInput = z.infer<typeof RoleBody>;
const ScopesBody = z.object({ scopes: z.array(z.object({ type: z.enum(SCOPE_TYPES as [ScopeType, ...ScopeType[]]), id: z.uuid() })).max(200) });
const uuid = new ParseUUIDPipe();

@Controller("orgs/:orgId")
export class RolesController {
  constructor(private roles: RolesService) {}
  @Get("roles") list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.roles.catalogue(u, o); }
  @Post("roles") create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(RoleBody)) b: RoleInput, @Req() r: Request) { return this.roles.create(u, o, b, clientIp(r)); }
  @Put("roles/:id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(RoleBody)) b: RoleInput, @Req() r: Request) { return this.roles.update(u, o, id, b, clientIp(r)); }
  @Delete("roles/:id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.roles.remove(u, o, id, clientIp(r)); }
  @Get("members/:userId/scopes") scopes(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("userId", uuid) id: string) { return this.roles.scopes(u, o, id); }
  @Put("members/:userId/scopes") setScopes(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("userId", uuid) id: string, @Body(new Zod(ScopesBody)) b: z.infer<typeof ScopesBody>, @Req() r: Request) { return this.roles.setScopes(u, o, id, b.scopes, clientIp(r)); }
}
