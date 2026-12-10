import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import type { AuthUser } from "../common/auth.js";
import { AccessService, CAN, roleLabel, type Role } from "./access.service.js";

const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "org";

@Injectable()
export class OrgsService {
  constructor(private db: Db, private audit: AuditService, private access: AccessService) {}

  async create(user: AuthUser, input: { name: string; slug?: string }, ip: string | null, country: string | null = null) {
    const slug = slugify(input.slug ?? input.name);
    return this.db.tx(async (c) => {
      const org = (await c.query("INSERT INTO organisations (name, slug, signup_country) VALUES ($1,$2,$3) ON CONFLICT (slug) DO NOTHING RETURNING id, name, slug, require_mfa", [input.name, slug, country])).rows[0];
      if (!org) throw new ConflictException({ error: "slug_taken", message: `The short name “${slug}” is taken. Choose another.` });
      await c.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'owner')", [org.id, user.id]);
      await this.audit.record({ orgId: org.id, actorId: user.id, action: "org.created", target: org.slug, ip }, c);
      return { ...org, role: "owner" };
    });
  }

  async get(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const m = (await this.access.membership(user.id, orgId))!;
    const org = await this.db.one("SELECT id, name, slug, require_mfa, created_at FROM organisations WHERE id = $1", [orgId]);
    return { ...org, role: m.role, roleLabel: roleLabel(m.role, m.customRoleName), permissions: m.permissions, scopes: m.scopes };
  }

  async update(user: AuthUser, orgId: string, input: { name?: string; requireMfa?: boolean }, ip: string | null) {
    if (input.name !== undefined) await this.access.require(user, orgId, CAN.manageSettings);
    // The two-step sign-in rule is a security setting (owners, admins, security administrators).
    if (input.requireMfa !== undefined || input.name === undefined) await this.access.require(user, orgId, CAN.manageSecurity);
    if (input.requireMfa && !user.totpEnabled) throw new BadRequestException({ error: "mfa_first", message: "Turn on MFA for your own account before requiring it for everyone." });
    const org = await this.db.one(
      "UPDATE organisations SET name = COALESCE($2, name), require_mfa = COALESCE($3, require_mfa) WHERE id = $1 RETURNING id, name, slug, require_mfa",
      [orgId, input.name ?? null, input.requireMfa ?? null]);
    await this.audit.record({ orgId, actorId: user.id, action: "org.updated", target: org.slug, detail: input, ip });
    return org;
  }

  async members(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const r = await this.db.query(
      `SELECT u.id, u.email, u.name, m.role, m.custom_role_id, cr.name::text AS custom_role_name, u.totp_enabled AS mfa_enabled, m.created_at,
              (SELECT count(*)::int FROM membership_scopes s WHERE s.org_id = m.org_id AND s.user_id = m.user_id) AS scopes
         FROM memberships m JOIN users u ON u.id = m.user_id LEFT JOIN org_roles cr ON cr.id = m.custom_role_id WHERE m.org_id = $1 ORDER BY u.name`, [orgId]);
    return r.rows.map((m) => ({ ...m, role_label: roleLabel(m.role, m.custom_role_name) }));
  }

  async addMember(user: AuthUser, orgId: string, input: { email: string; role: Role; customRoleId?: string | null }, ip: string | null) {
    const myRole = await this.access.require(user, orgId, CAN.manageMembers);
    if (input.role === "owner" && myRole !== "owner") throw new ForbiddenException({ error: "forbidden", message: "Only an owner can add another owner." });
    const customRoleId = await this.access.checkRoleChoice(user, orgId, input.role, input.customRoleId);
    const target = await this.db.one("SELECT id, email FROM users WHERE email = $1 AND disabled_at IS NULL", [input.email]);
    if (!target) throw new NotFoundException({ error: "no_account", message: "No SampMail account uses this email yet. Send them an invitation instead." });
    const r = await this.db.one("INSERT INTO memberships (org_id, user_id, role, custom_role_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING user_id", [orgId, target.id, input.role, customRoleId]);
    if (!r) throw new ConflictException({ error: "already_member", message: "This person is already a member." });
    await this.audit.record({ orgId, actorId: user.id, action: "member.added", target: target.email, detail: { role: input.role, customRoleId }, ip });
    return { id: target.id, email: target.email, role: input.role, customRoleId };
  }

  async changeRole(user: AuthUser, orgId: string, userId: string, role: Role, ip: string | null, customRoleIdIn: string | null = null) {
    const myRole = await this.access.require(user, orgId, CAN.manageMembers);
    const customRoleId = await this.access.checkRoleChoice(user, orgId, role, customRoleIdIn);
    return this.db.tx(async (c) => {
      const cur = (await c.query("SELECT m.role, m.custom_role_id, u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.user_id = $2 FOR UPDATE", [orgId, userId])).rows[0];
      if (!cur) throw new NotFoundException({ error: "not_found", message: "This person isn't a member." });
      if ((cur.role === "owner" || role === "owner") && myRole !== "owner") throw new ForbiddenException({ error: "forbidden", message: "Only an owner can change owners." });
      if (cur.role === "owner" && role !== "owner") await this.ensureAnotherOwner(c, orgId);
      await c.query("UPDATE memberships SET role = $3, custom_role_id = $4 WHERE org_id = $1 AND user_id = $2", [orgId, userId, role, customRoleId]);
      // Owners and admins can't be limited, so promoting someone clears their scopes.
      if (role === "owner" || role === "admin") await c.query("DELETE FROM membership_scopes WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
      await this.audit.record({ orgId, actorId: user.id, action: "member.role_changed", target: cur.email, detail: { from: cur.role, to: role, fromCustomRoleId: cur.custom_role_id, customRoleId }, ip }, c);
      return { id: userId, role, customRoleId };
    });
  }

  async removeMember(user: AuthUser, orgId: string, userId: string, ip: string | null) {
    // Anyone can leave an organisation; removing someone else needs an owner or admin.
    const myRole = await this.access.require(user, orgId, userId === user.id ? CAN.view : CAN.manageMembers);
    return this.db.tx(async (c) => {
      const cur = (await c.query("SELECT m.role, u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.user_id = $2 FOR UPDATE", [orgId, userId])).rows[0];
      if (!cur) throw new NotFoundException({ error: "not_found", message: "This person isn't a member." });
      if (cur.role === "owner" && myRole !== "owner") throw new ForbiddenException({ error: "forbidden", message: "Only an owner can remove an owner." });
      if (cur.role === "owner") await this.ensureAnotherOwner(c, orgId);
      await c.query("DELETE FROM memberships WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
      await this.audit.record({ orgId, actorId: user.id, action: "member.removed", target: cur.email, ip }, c);
      return { ok: true };
    });
  }

  private async ensureAnotherOwner(c: { query: Db["query"] }, orgId: string) {
    // Lock all owner rows so two admins can't demote the last two owners at the same time.
    const n = (await c.query("SELECT user_id FROM memberships WHERE org_id = $1 AND role = 'owner' FOR UPDATE", [orgId])).rowCount ?? 0;
    if (n < 2) throw new BadRequestException({ error: "last_owner", message: "An organisation needs at least one owner. Make someone else an owner first." });
  }
}
