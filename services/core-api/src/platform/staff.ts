import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";

/**
 * SampMail's own platform team. The people in PLATFORM_ADMIN_EMAILS are super admins (Cloud Super Admin on Cloud,
 * Core Super Admin on Core) and can add other staff with narrower roles. Every platform action needs MFA and is audited.
 */
export const PLATFORM_PERMISSIONS = {
  "platform.view": "See the platform overview, organisations and people",
  "platform.orgs": "Suspend organisations, set plans by agreement, extend trials",
  "platform.users": "Switch people's accounts off and on",
  "platform.billing": "Prices, plans, invoices, payments and resellers",
  "platform.features": "Switch features off for everyone",
  "platform.infrastructure": "Mail servers, IP pools and provisioning",
  "platform.staff": "Add and remove platform staff",
} as const;
export type PlatformPermission = keyof typeof PLATFORM_PERMISSIONS;
const ALL = Object.keys(PLATFORM_PERMISSIONS) as PlatformPermission[];

export type PlatformRole = "super_admin" | "infrastructure_admin" | "finance_admin" | "support_executive" | "security_admin" | "compliance_officer";
export const PLATFORM_ROLES: Record<PlatformRole, { label: string; description: string; permissions: PlatformPermission[] }> = {
  super_admin: { label: "Super Admin", description: "Everything on the platform, including staff", permissions: ALL },
  infrastructure_admin: { label: "Infrastructure Admin", description: "Mail servers, IP pools and provisioning", permissions: ["platform.view", "platform.infrastructure"] },
  finance_admin: { label: "Finance Admin", description: "Prices, plans, invoices, payments and resellers", permissions: ["platform.view", "platform.billing"] },
  support_executive: { label: "Support Executive", description: "Looks up organisations and people, changes nothing", permissions: ["platform.view"] },
  security_admin: { label: "Security Administrator", description: "Suspends organisations and switches accounts off", permissions: ["platform.view", "platform.orgs", "platform.users", "platform.features"] },
  compliance_officer: { label: "Compliance Officer", description: "Read-only, for reviews", permissions: ["platform.view"] },
};

@Injectable()
export class PlatformAccess {
  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  /** The person's platform role, or null. Bootstrap admins from PLATFORM_ADMIN_EMAILS are always super admins. */
  async roleOf(user: { id: string; email: string }): Promise<{ role: PlatformRole; bootstrap: boolean } | null> {
    if (this.config.platformAdmins?.includes(user.email.toLowerCase())) return { role: "super_admin", bootstrap: true };
    const r = await this.db.one("SELECT role FROM platform_staff WHERE user_id = $1", [user.id]);
    return r ? { role: r.role, bootstrap: false } : null;
  }

  async permissionsOf(user: { id: string; email: string }): Promise<PlatformPermission[]> {
    const r = await this.roleOf(user);
    return r ? PLATFORM_ROLES[r.role].permissions : [];
  }

  async require(user: AuthUser, permission: PlatformPermission): Promise<PlatformRole> {
    const r = await this.roleOf(user);
    if (!r) throw new ForbiddenException({ error: "forbidden", message: "Only SampMail's platform team can do this." });
    if (!user.totpEnabled) throw new ForbiddenException({ error: "mfa_required", message: "Turn on two-step sign-in (MFA) for your account first; platform actions need it." });
    if (!PLATFORM_ROLES[r.role].permissions.includes(permission)) {
      throw new ForbiddenException({ error: "forbidden", message: `Your platform role (${PLATFORM_ROLES[r.role].label}) can't do this: it needs “${PLATFORM_PERMISSIONS[permission]}”.` });
    }
    return r.role;
  }
}

@Injectable()
export class StaffService {
  constructor(private db: Db, private audit: AuditService, private access: PlatformAccess, @Inject(CONFIG) private config: Config) {}

  async list(user: AuthUser) {
    await this.access.require(user, "platform.view");
    const staff = (await this.db.query(
      `SELECT u.id, u.email::text AS email, u.name, u.totp_enabled AS mfa, s.role, s.created_at, a.email::text AS added_by
         FROM platform_staff s JOIN users u ON u.id = s.user_id LEFT JOIN users a ON a.id = s.added_by ORDER BY u.email`)).rows;
    const bootstrap = this.config.platformAdmins ?? [];
    const boot = bootstrap.length ? (await this.db.query("SELECT id, email::text AS email, name, totp_enabled AS mfa FROM users WHERE lower(email::text) = ANY($1)", [bootstrap])).rows : [];
    return {
      product: this.config.product,
      roles: Object.entries(PLATFORM_ROLES).map(([id, r]) => ({ id, ...r, label: id === "super_admin" ? (this.config.product === "cloud" ? "Cloud Super Admin" : "Core Super Admin") : r.label })),
      permissions: PLATFORM_PERMISSIONS,
      staff: [
        ...bootstrap.map((email) => { const u = boot.find((b) => b.email.toLowerCase() === email); return { id: u?.id ?? null, email, name: u?.name ?? null, mfa: u?.mfa ?? false, role: "super_admin", bootstrap: true, created_at: null, added_by: null }; }),
        ...staff.filter((s) => !bootstrap.includes(s.email.toLowerCase())).map((s) => ({ ...s, bootstrap: false })),
      ],
    };
  }

  async set(user: AuthUser, email: string, role: PlatformRole, ip: string | null) {
    await this.access.require(user, "platform.staff");
    if ((this.config.platformAdmins ?? []).includes(email)) throw new BadRequestException({ error: "bootstrap_admin", message: "This person is a super admin through PLATFORM_ADMIN_EMAILS on the server. Change it there." });
    const u = await this.db.one("SELECT id, email::text AS email FROM users WHERE email = $1 AND disabled_at IS NULL", [email]);
    if (!u) throw new NotFoundException({ error: "no_account", message: "No SampMail account uses this email. They need to sign up first." });
    await this.db.query(
      "INSERT INTO platform_staff (user_id, role, added_by) VALUES ($1,$2,$3) ON CONFLICT (user_id) DO UPDATE SET role = $2, added_by = $3", [u.id, role, user.id]);
    await this.audit.record({ actorId: user.id, action: "platform.staff_set", target: u.email, detail: { role }, ip });
    return { id: u.id, email: u.email, role };
  }

  async remove(user: AuthUser, id: string, ip: string | null) {
    await this.access.require(user, "platform.staff");
    if (id === user.id) throw new ConflictException({ error: "self", message: "You can't remove yourself from the platform team." });
    const r = await this.db.one("DELETE FROM platform_staff s USING users u WHERE u.id = s.user_id AND s.user_id = $1 RETURNING u.email::text AS email, s.role", [id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "This person isn't platform staff (or is a super admin through PLATFORM_ADMIN_EMAILS)." });
    await this.audit.record({ actorId: user.id, action: "platform.staff_removed", target: r.email, detail: { role: r.role }, ip });
    return { ok: true };
  }
}

const SetBody = z.object({ email: z.email("Enter a valid email address.").transform((s) => s.toLowerCase()), role: z.enum(Object.keys(PLATFORM_ROLES) as [PlatformRole, ...PlatformRole[]], "Choose a platform role.") });

@Controller("platform/staff")
export class StaffController {
  constructor(private s: StaffService) {}
  @Get() list(@CurrentUser() u: AuthUser) { return this.s.list(u); }
  @Put() set(@CurrentUser() u: AuthUser, @Body(new Zod(SetBody)) b: z.infer<typeof SetBody>, @Req() r: Request) { return this.s.set(u, b.email, b.role, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("id", new ParseUUIDPipe()) id: string, @Req() r: Request) { return this.s.remove(u, id, clientIp(r)); }
}
