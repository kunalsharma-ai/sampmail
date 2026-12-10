import {
  type ArgumentsHost, BadRequestException, Body, Catch, Controller, Delete, type ExceptionFilter, Get, Header, HttpCode, HttpException,
  Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseFilters,
} from "@nestjs/common";
import type { Request, Response } from "express";
import type pg from "pg";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { AccessService, CAN, type Role } from "../orgs/access.service.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import { Throttle } from "../common/throttle.js";

/**
 * SCIM 2.0 (RFC 7643/7644) provisioning: the organisation's identity provider (Microsoft Entra ID, Okta, OneLogin,
 * JumpCloud, Google Workspace via a connector…) creates, updates and switches off people and groups in SampMail.
 *
 * - Each organisation makes its own bearer tokens in Settings (shown once, stored hashed). A token reaches only its
 *   own organisation, and only people whose address is on one of the organisation's verified domains.
 * - Users: create (joins the organisation with the default role), update (name, address, external id), switch off
 *   (`active: false`: membership taken away and remembered, every session signed out, mailbox here suspended, single
 *   sign-on refused) and back on, and delete (taken out of the organisation).
 * - Groups: kept with their members. In Settings a group can be given a SampMail role; people get the strongest role
 *   of their groups (admin > developer > billing > member), and the default role once they're in none.
 * - Owners are never changed by provisioning: it can't switch off, delete or change the role of an owner, so an
 *   organisation can't be locked out by its provider.
 */

const SCHEMA = {
  user: "urn:ietf:params:scim:schemas:core:2.0:User",
  group: "urn:ietf:params:scim:schemas:core:2.0:Group",
  list: "urn:ietf:params:scim:api:messages:2.0:ListResponse",
  patch: "urn:ietf:params:scim:api:messages:2.0:PatchOp",
  error: "urn:ietf:params:scim:api:messages:2.0:Error",
};
const RANK: Record<string, number> = { member: 1, billing: 2, developer: 3, admin: 4 };
const MAX_PAGE = 200;

type Q = { query: (text: string, params?: unknown[]) => Promise<pg.QueryResult> };
interface ScimCtx { orgId: string; tokenId: string; ip: string | null }
interface UserRow { id: string; email: string; name: string; created_at: Date; member_role: Role | null; linked: boolean; active: boolean | null; external_id: string | null; updated_at: Date | null; disabled_at: Date | null; groups: { id: string; name: string }[] }
interface GroupRow { id: string; display_name: string; external_id: string | null; role: Role | null; created_at: Date; updated_at: Date; members: { id: string; email: string }[] }

/** SCIM's error shape. scimType is one of RFC 7644 §3.12's codes. */
class ScimError extends HttpException {
  constructor(status: number, detail: string, scimType?: string) { super({ schemas: [SCHEMA.error], status: String(status), ...(scimType ? { scimType } : {}), detail }, status); }
}
const invalid = (detail: string, scimType = "invalidValue") => new ScimError(400, detail, scimType);

@Catch()
class ScimErrors implements ExceptionFilter {
  catch(e: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    let status = 500, body: Record<string, unknown> = { schemas: [SCHEMA.error], status: "500", detail: "Something went wrong in SampMail. Try again." };
    if (e instanceof HttpException) {
      status = e.getStatus();
      const r = e.getResponse() as Record<string, unknown> | string;
      body = typeof r === "object" && Array.isArray(r.schemas) ? r : { schemas: [SCHEMA.error], status: String(status), detail: typeof r === "string" ? r : (r.message as string) ?? e.message };
    } else console.error("SCIM error", e);
    res.status(status).type("application/scim+json").send(JSON.stringify(body));
  }
}

const isEmail = (s: unknown): s is string => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim()) && s.length <= 254;
const bool = (v: unknown) => (typeof v === "string" ? v.toLowerCase() === "true" : !!v);

/** `attr eq "value"` clauses joined by `and` (what Entra ID and Okta send). Attribute names are case-insensitive. */
export function parseFilter(f: string | undefined): { attr: string; value: string }[] {
  if (!f?.trim()) return [];
  const out: { attr: string; value: string }[] = [];
  for (const part of f.trim().split(/\s+and\s+/i)) {
    const m = /^([A-Za-z.:0-9]+(?:\[[A-Za-z]+ eq "[^"]*"\])?(?:\.[A-Za-z]+)?)\s+eq\s+"((?:[^"\\]|\\.)*)"$/i.exec(part.trim())
      ?? /^(members)\[value eq "((?:[^"\\]|\\.)*)"\]$/i.exec(part.trim());
    if (!m) throw invalid(`SampMail understands filters like userName eq "a@b.com" (joined with and). Not: ${f.slice(0, 120)}`, "invalidFilter");
    out.push({ attr: m[1].toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:(user|group):/, "").replace(/\[type eq "[^"]*"\]/, ""), value: m[2].replace(/\\(.)/g, "$1") });
  }
  return out;
}

function nameFrom(b: { displayName?: unknown; name?: { formatted?: unknown; givenName?: unknown; familyName?: unknown } }): string | null {
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return s(b.displayName) || s(b.name?.formatted) || [s(b.name?.givenName), s(b.name?.familyName)].filter(Boolean).join(" ") || null;
}
function emailFrom(b: { userName?: unknown; emails?: unknown }): string | null {
  if (isEmail(b.userName)) return b.userName.trim().toLowerCase();
  const emails = Array.isArray(b.emails) ? b.emails as { value?: unknown; primary?: unknown }[] : [];
  const e = emails.find((x) => bool(x.primary) && isEmail(x.value)) ?? emails.find((x) => isEmail(x.value));
  return e ? String(e.value).trim().toLowerCase() : null;
}

/** Changes to a person, gathered from a POST, PUT or PATCH. */
interface UserChange { email?: string; name?: string; externalId?: string | null; active?: boolean }

@Injectable()
export class ScimService {
  constructor(private db: Db, private audit: AuditService, private access: AccessService, @Inject(CONFIG) private config: Config, private throttle: Throttle) {}

  baseUrl() { return this.config.publicApiUrl ? `${this.config.publicApiUrl}/v1/scim/v2` : null; }

  // Settings (owners and admins) ----------------------------------------------------------------------------------

  async settings(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageSecurity);
    const tokens = (await this.db.query("SELECT id, name, prefix, created_at, last_used_at FROM scim_tokens WHERE org_id = $1 AND revoked_at IS NULL ORDER BY created_at", [orgId])).rows;
    const s = await this.db.one("SELECT default_role FROM scim_settings WHERE org_id = $1", [orgId]);
    const groups = (await this.db.query(
      `SELECT g.id, g.display_name, g.role, (SELECT count(*)::int FROM scim_group_members gm WHERE gm.group_id = g.id) AS members FROM scim_groups g WHERE g.org_id = $1 ORDER BY g.display_name`, [orgId])).rows;
    const people = await this.db.one("SELECT count(*) FILTER (WHERE active)::int AS active, count(*) FILTER (WHERE NOT active)::int AS inactive FROM scim_users WHERE org_id = $1", [orgId]);
    return {
      baseUrl: this.baseUrl(), defaultRole: (s?.default_role ?? "member") as "member" | "developer" | "billing",
      tokens: tokens.map((t) => ({ id: t.id, name: t.name, prefix: t.prefix, createdAt: t.created_at, lastUsedAt: t.last_used_at })),
      groups: groups.map((g) => ({ id: g.id as string, displayName: g.display_name as string, role: g.role as "admin" | "developer" | "billing" | "member" | null, members: g.members as number })),
      people: { active: people?.active ?? 0, inactive: people?.inactive ?? 0 },
    };
  }

  async createToken(user: AuthUser, orgId: string, name: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageSecurity);
    if (!this.baseUrl()) throw new BadRequestException({ error: "scim_unavailable", message: "Provisioning needs PUBLIC_API_URL set on the SampMail API, so your provider can reach it." });
    const n = await this.db.one("SELECT count(*)::int AS n FROM scim_tokens WHERE org_id = $1 AND revoked_at IS NULL", [orgId]);
    if ((n?.n ?? 0) >= 5) throw new BadRequestException({ error: "too_many", message: "An organisation can have 5 provisioning tokens. Revoke one you no longer use first." });
    const token = newToken("scim");
    const r = await this.db.one("INSERT INTO scim_tokens (org_id, name, token_hash, prefix, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, created_at",
      [orgId, name, sha256(token), token.slice(0, 12), user.id]);
    await this.db.query("INSERT INTO scim_settings (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [orgId]);
    await this.audit.record({ orgId, actorId: user.id, action: "scim.token_created", target: name, detail: { prefix: token.slice(0, 12) }, ip });
    return { id: r!.id, name, token, prefix: token.slice(0, 12), createdAt: r!.created_at, baseUrl: this.baseUrl() };
  }

  async revokeToken(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageSecurity);
    const r = await this.db.one("UPDATE scim_tokens SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL RETURNING name", [id, orgId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That token isn't there any more." });
    await this.audit.record({ orgId, actorId: user.id, action: "scim.token_revoked", target: r.name, ip });
    return { ok: true };
  }

  async saveSettings(user: AuthUser, orgId: string, defaultRole: "member" | "developer" | "billing", ip: string | null) {
    await this.access.require(user, orgId, CAN.manageSecurity);
    await this.db.query("INSERT INTO scim_settings (org_id, default_role) VALUES ($1,$2) ON CONFLICT (org_id) DO UPDATE SET default_role = $2, updated_at = now()", [orgId, defaultRole]);
    await this.audit.record({ orgId, actorId: user.id, action: "scim.settings_saved", detail: { defaultRole }, ip });
    return this.settings(user, orgId);
  }

  /** Gives a provisioned group a SampMail role (or none), and applies it to its members at once. */
  async setGroupRole(user: AuthUser, orgId: string, groupId: string, role: "admin" | "developer" | "billing" | "member" | null, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageSecurity);
    await this.db.tx(async (q) => {
      const g = (await q.query("UPDATE scim_groups SET role = $3, updated_at = now() WHERE id = $1 AND org_id = $2 RETURNING display_name", [groupId, orgId, role])).rows[0];
      if (!g) throw new NotFoundException({ error: "not_found", message: "That group isn't there any more." });
      const members = (await q.query("SELECT user_id FROM scim_group_members WHERE group_id = $1", [groupId])).rows.map((r) => r.user_id as string);
      for (const u of members) await this.recomputeRole(q, orgId, u, null);
      await this.audit.record({ orgId, actorId: user.id, action: "scim.group_role_set", target: g.display_name, detail: { role, members: members.length }, ip }, q as never);
    });
    return this.settings(user, orgId);
  }

  // Authentication for the provider -------------------------------------------------------------------------------

  async authenticate(req: Request): Promise<ScimCtx> {
    const ip = clientIp(req);
    const key = `scim-ip:${ip ?? "unknown"}`;
    await this.throttle.check(key, 30, "Too many wrong provisioning tokens from your network. Wait 15 minutes.");
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    const t = m ? await this.db.one("UPDATE scim_tokens SET last_used_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING id, org_id", [sha256(m[1])]) : undefined;
    if (!t) {
      await this.throttle.hit(key, 15 * 60_000);
      throw new ScimError(401, "Send a valid SampMail provisioning token as: Authorization: Bearer <token>.");
    }
    // Plans without single sign-on don't include provisioning either (SampMail Cloud).
    const p = await this.db.one("SELECT p.name FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.org_id = $1 AND p.features->>'sso' = 'false'", [t.org_id]);
    if (p) throw new ScimError(403, `Provisioning isn't part of the ${p.name} plan. Upgrade in Billing to use it.`);
    return { orgId: t.org_id, tokenId: t.id, ip };
  }

  // Users ----------------------------------------------------------------------------------------------------------

  /** People this organisation's provider can see: members or provisioned people, on the organisation's verified domains. */
  private async users(q: Q, orgId: string, only?: string): Promise<UserRow[]> {
    const rows = (await q.query(
      `SELECT u.id, u.email::text AS email, u.name, u.created_at, u.disabled_at, m.role AS member_role, (su.user_id IS NOT NULL) AS linked, su.active, su.external_id, su.updated_at,
              COALESCE((SELECT json_agg(json_build_object('id', g.id, 'name', g.display_name) ORDER BY g.display_name) FROM scim_group_members gm JOIN scim_groups g ON g.id = gm.group_id
                         WHERE gm.user_id = u.id AND g.org_id = $1), '[]') AS groups
         FROM users u
         LEFT JOIN memberships m ON m.user_id = u.id AND m.org_id = $1
         LEFT JOIN scim_users su ON su.user_id = u.id AND su.org_id = $1
        WHERE (m.user_id IS NOT NULL OR su.user_id IS NOT NULL)
          AND EXISTS (SELECT 1 FROM domains d WHERE d.org_id = $1 AND d.verified_at IS NOT NULL AND d.name = split_part(u.email::text, '@', 2)::citext)
          ${only ? "AND u.id = $2" : ""}
        ORDER BY u.created_at, u.id`, only ? [orgId, only] : [orgId])).rows;
    return rows as UserRow[];
  }

  private userResource(u: UserRow) {
    const parts = u.name.trim().split(/\s+/);
    const active = u.linked ? !!u.active : u.member_role !== null;
    return {
      schemas: [SCHEMA.user], id: u.id, ...(u.external_id ? { externalId: u.external_id } : {}), userName: u.email,
      name: { formatted: u.name, givenName: parts[0] ?? "", familyName: parts.slice(1).join(" ") },
      displayName: u.name, emails: [{ value: u.email, type: "work", primary: true }],
      active: active && !u.disabled_at,
      groups: u.groups.map((g) => ({ value: g.id, display: g.name, $ref: `${this.baseUrl()}/Groups/${g.id}` })),
      ...(u.member_role ? { roles: [{ value: u.member_role, primary: true }] } : {}),
      meta: { resourceType: "User", created: new Date(u.created_at).toISOString(), lastModified: new Date(u.updated_at ?? u.created_at).toISOString(), location: `${this.baseUrl()}/Users/${u.id}` },
    };
  }

  private list<T>(all: T[], startIndex?: string, count?: string) {
    const start = Math.max(1, Number.parseInt(startIndex ?? "1", 10) || 1);
    const n = Math.min(MAX_PAGE, Math.max(0, Number.parseInt(count ?? String(MAX_PAGE), 10) || 0));
    const page = all.slice(start - 1, start - 1 + n);
    return { schemas: [SCHEMA.list], totalResults: all.length, startIndex: start, itemsPerPage: page.length, Resources: page };
  }

  async listUsers(ctx: ScimCtx, filter?: string, startIndex?: string, count?: string) {
    const clauses = parseFilter(filter);
    const all = (await this.users(this.db, ctx.orgId)).map((u) => this.userResource(u)).filter((r) => clauses.every(({ attr, value }) => {
      const v = value.toLowerCase();
      switch (attr) {
        case "username": case "emails": case "emails.value": return r.userName === v;
        case "externalid": return r.externalId === value;
        case "id": return r.id === value;
        case "displayname": return r.displayName.toLowerCase() === v;
        case "active": return String(r.active) === v;
        default: throw invalid(`Filtering by ${attr} isn't supported. Use userName, externalId, emails or id.`, "invalidFilter");
      }
    }));
    return this.list(all, startIndex, count);
  }

  async getUser(ctx: ScimCtx, id: string) {
    const u = (await this.users(this.db, ctx.orgId, id))[0];
    if (!u) throw new ScimError(404, "No such user in this organisation.");
    return this.userResource(u);
  }

  /** The organisation's default role for provisioned people, unless their groups say otherwise. */
  private async defaultRole(q: Q, orgId: string): Promise<Role> {
    return ((await q.query("SELECT default_role FROM scim_settings WHERE org_id = $1", [orgId])).rows[0]?.default_role ?? "member") as Role;
  }

  /**
   * Sets a provisioned person's role from their groups: the strongest role among their groups; when they're in none
   * with a role, the default role, but only if a group gave them their current one (a role set by hand stays).
   * Owners are never changed. `fallback` is used when the person isn't in the organisation right now (switched off).
   */
  private async recomputeRole(q: Q, orgId: string, userId: string, fallback: Role | null) {
    const su = (await q.query("SELECT active, role, external_id FROM scim_users WHERE org_id = $1 AND user_id = $2 FOR UPDATE", [orgId, userId])).rows[0];
    const m = (await q.query("SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2 FOR UPDATE", [orgId, userId])).rows[0];
    const current = (m?.role ?? su?.role ?? fallback) as Role | null;
    if (!current || current === "owner") return current;
    const best = (await q.query(
      "SELECT g.role FROM scim_group_members gm JOIN scim_groups g ON g.id = gm.group_id WHERE g.org_id = $1 AND gm.user_id = $2 AND g.role IS NOT NULL", [orgId, userId])).rows
      .map((r) => r.role as Role).sort((a, b) => RANK[b] - RANK[a])[0];
    const fromGroup = (await q.query("SELECT 1 FROM scim_users WHERE org_id = $1 AND user_id = $2 AND role_from_group", [orgId, userId])).rowCount! > 0;
    let next: Role = current;
    if (best) next = best;
    else if (fromGroup) next = await this.defaultRole(q, orgId);
    if (!su) await q.query("INSERT INTO scim_users (org_id, user_id, role, active) VALUES ($1,$2,$3,true)", [orgId, userId, next]);
    await q.query("UPDATE scim_users SET role = $3, role_from_group = $4, updated_at = now() WHERE org_id = $1 AND user_id = $2", [orgId, userId, next, !!best]);
    if (m && next !== m.role) {
      await q.query("UPDATE memberships SET role = $3, custom_role_id = NULL WHERE org_id = $1 AND user_id = $2", [orgId, userId, next]);
      const email = (await q.query("SELECT email FROM users WHERE id = $1", [userId])).rows[0]?.email;
      await this.audit.record({ orgId, action: "member.role_changed", target: email, detail: { from: m.role, to: next, via: "scim" } }, q as never);
    }
    return next;
  }

  private async onVerifiedDomain(q: Q, orgId: string, email: string) {
    return (await q.query("SELECT 1 FROM domains WHERE org_id = $1 AND verified_at IS NOT NULL AND name = $2", [orgId, email.split("@")[1]])).rowCount! > 0;
  }

  async createUser(ctx: ScimCtx, b: Record<string, any>) {
    const email = emailFrom(b);
    if (!email) throw invalid("userName must be the person's email address.");
    const name = (nameFrom(b) ?? email.split("@")[0]).slice(0, 120);
    const active = b.active === undefined ? true : bool(b.active);
    const externalId = typeof b.externalId === "string" ? b.externalId.slice(0, 300) : null;
    const id = await this.db.tx(async (q) => {
      if (!(await this.onVerifiedDomain(q, ctx.orgId, email))) throw invalid(`${email.split("@")[1]} isn't one of this organisation's verified domains in SampMail. Verify it in Domains first.`);
      let u = (await q.query("SELECT id, disabled_at FROM users WHERE email = $1 FOR UPDATE", [email])).rows[0];
      if (u) {
        const seen = (await this.users(q, ctx.orgId, u.id))[0];
        if (seen) throw new ScimError(409, `${email} is already in this organisation (id ${u.id}).`, "uniqueness");
      } else {
        // No password: they sign in with single sign-on (or set one with a reset link).
        u = (await q.query("INSERT INTO users (email, name, password_hash) VALUES ($1,$2,'!sso') RETURNING id", [email, name])).rows[0];
        await this.audit.record({ actorId: null, action: "user.registered", target: email, detail: { via: "scim", org: ctx.orgId }, ip: ctx.ip }, q as never);
      }
      const role = await this.defaultRole(q, ctx.orgId);
      await q.query("INSERT INTO scim_users (org_id, user_id, external_id, active, role) VALUES ($1,$2,$3,$4,$5)", [ctx.orgId, u.id, externalId, active, role]);
      if (active) await q.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [ctx.orgId, u.id, role]);
      await this.audit.record({ orgId: ctx.orgId, action: "scim.user_created", target: email, detail: { role, active, token: ctx.tokenId }, ip: ctx.ip }, q as never);
      return u.id as string;
    });
    return this.getUser(ctx, id);
  }

  /** Applies a change to one person, as one transaction. */
  private async change(ctx: ScimCtx, id: string, c: UserChange) {
    await this.db.tx(async (q) => {
      const u = (await this.users(q, ctx.orgId, id))[0];
      if (!u) throw new ScimError(404, "No such user in this organisation.");
      await q.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [id]);
      if (!u.linked) await q.query("INSERT INTO scim_users (org_id, user_id, active, role) VALUES ($1,$2,true,$3) ON CONFLICT DO NOTHING", [ctx.orgId, id, u.member_role ?? "member"]);
      const changed: Record<string, unknown> = {};
      if (c.email && c.email !== u.email) {
        if (u.member_role === "owner") throw new ScimError(400, "Owners' addresses can't be changed by provisioning. An owner can change it in SampMail.", "mutability");
        if (!(await this.onVerifiedDomain(q, ctx.orgId, c.email))) throw invalid(`${c.email.split("@")[1]} isn't one of this organisation's verified domains.`);
        if ((await q.query("SELECT 1 FROM users WHERE email = $1 AND id <> $2", [c.email, id])).rowCount) throw new ScimError(409, `Another SampMail account already uses ${c.email}.`, "uniqueness");
        await q.query("UPDATE users SET email = $2 WHERE id = $1", [id, c.email]);
        changed.email = { from: u.email, to: c.email };
      }
      if (c.name && c.name !== u.name) { await q.query("UPDATE users SET name = $2 WHERE id = $1", [id, c.name.slice(0, 120)]); changed.name = true; }
      if (c.externalId !== undefined) await q.query("UPDATE scim_users SET external_id = $3 WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id, c.externalId]);
      const wasActive = u.linked ? !!u.active : u.member_role !== null;
      if (c.active === false && wasActive) { await this.switchOff(q, ctx, id, u, "scim.user_deactivated"); changed.active = false; }
      if (c.active === true && !wasActive) { await this.switchOn(q, ctx, id, u); changed.active = true; }
      await q.query("UPDATE scim_users SET updated_at = now() WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id]);
      if (Object.keys(changed).length && changed.active === undefined) {
        await this.audit.record({ orgId: ctx.orgId, action: "scim.user_updated", target: (c.email ?? u.email), detail: { ...changed, token: ctx.tokenId }, ip: ctx.ip }, q as never);
      }
    });
    return this.getUser(ctx, id);
  }

  /** Takes someone out of the organisation, remembering their role; signs them out everywhere and suspends their mailbox here. */
  private async switchOff(q: Q, ctx: ScimCtx, id: string, u: UserRow, action: string) {
    if (u.member_role === "owner") throw new ScimError(400, "Owners can't be switched off or removed by provisioning, so the organisation can't be locked out. Change the owner in SampMail first.", "mutability");
    const role = u.member_role ?? (await q.query("SELECT role FROM scim_users WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id])).rows[0]?.role ?? "member";
    const customRoleId = (await q.query("SELECT custom_role_id FROM memberships WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id])).rows[0]?.custom_role_id
      ?? (await q.query("SELECT custom_role_id FROM scim_users WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id])).rows[0]?.custom_role_id ?? null;
    await q.query("DELETE FROM memberships WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id]);
    const mbx = (await q.query("UPDATE mailboxes SET status = 'suspended' WHERE org_id = $1 AND address = $2 AND status = 'active' RETURNING id", [ctx.orgId, u.email])).rows;
    if (mbx.length) await q.query("UPDATE webmail_sessions SET revoked_at = now() WHERE mailbox_id = ANY($1::uuid[]) AND revoked_at IS NULL", [mbx.map((r) => r.id)]);
    await q.query("UPDATE scim_users SET active = false, role = $3, custom_role_id = $5, mailbox_suspended = mailbox_suspended OR $4, updated_at = now() WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id, role, mbx.length > 0, customRoleId]);
    // Their address is on this organisation's domain, so the organisation decides: every SampMail session ends.
    const s = await q.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [id]);
    await this.audit.record({ orgId: ctx.orgId, action, target: u.email, detail: { role, sessionsEnded: s.rowCount, mailboxSuspended: mbx.length > 0, token: ctx.tokenId }, ip: ctx.ip }, q as never);
  }

  private async switchOn(q: Q, ctx: ScimCtx, id: string, u: UserRow) {
    const su = (await q.query("SELECT role, custom_role_id, mailbox_suspended FROM scim_users WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id])).rows[0];
    await q.query("UPDATE scim_users SET active = true, mailbox_suspended = false WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id]);
    // A custom role deleted while they were switched off: back as an employee.
    if (su?.role === "custom" && !su.custom_role_id) su.role = "member";
    await q.query("INSERT INTO memberships (org_id, user_id, role, custom_role_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [ctx.orgId, id, su?.role ?? "member", su?.role === "custom" ? su.custom_role_id : null]);
    const role = await this.recomputeRole(q, ctx.orgId, id, su?.role ?? "member");
    if (su?.mailbox_suspended) await q.query("UPDATE mailboxes SET status = 'active' WHERE org_id = $1 AND address = $2 AND status = 'suspended'", [ctx.orgId, u.email]);
    await this.audit.record({ orgId: ctx.orgId, action: "scim.user_reactivated", target: u.email, detail: { role, mailboxRestored: !!su?.mailbox_suspended, token: ctx.tokenId }, ip: ctx.ip }, q as never);
  }

  async replaceUser(ctx: ScimCtx, id: string, b: Record<string, any>) {
    const email = emailFrom(b);
    if (!email) throw invalid("userName must be the person's email address.");
    return this.change(ctx, id, { email, name: nameFrom(b) ?? undefined, externalId: typeof b.externalId === "string" ? b.externalId.slice(0, 300) : null, active: b.active === undefined ? true : bool(b.active) });
  }

  async patchUser(ctx: ScimCtx, id: string, b: Record<string, any>) {
    const ops = Array.isArray(b?.Operations) ? b.Operations as { op?: string; path?: string; value?: unknown }[] : null;
    if (!ops) throw invalid("Send a PatchOp with Operations.", "invalidSyntax");
    const c: UserChange = {};
    const given: { givenName?: string; familyName?: string } = {};
    const set = (path: string, v: unknown, op: string) => {
      const p = path.toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:user:/, "");
      const str = (x: unknown) => (typeof x === "string" ? x.trim() : Array.isArray(x) && x[0] && typeof x[0] === "object" ? String((x[0] as { value?: unknown }).value ?? "").trim() : "");
      if (p === "active") c.active = op === "remove" ? false : bool(v);
      else if (p === "username" || p === "emails" || p === "emails.value" || /^emails\[type eq "work"\]\.value$/.test(p)) { const e = str(v).toLowerCase(); if (op !== "remove" && !isEmail(e)) throw invalid("userName must be an email address."); if (e) c.email = e; }
      else if (p === "displayname" || p === "name.formatted") { if (str(v)) c.name = str(v); }
      else if (p === "name.givenname") given.givenName = str(v);
      else if (p === "name.familyname") given.familyName = str(v);
      else if (p === "name" && v && typeof v === "object") { const n = nameFrom({ name: v as never }); if (n) c.name = n; }
      else if (p === "externalid") c.externalId = op === "remove" ? null : str(v).slice(0, 300) || null;
      // Other attributes (title, department, phone numbers…) aren't kept by SampMail; they're accepted and ignored.
    };
    for (const o of ops) {
      const op = String(o.op ?? "").toLowerCase();
      if (!["add", "replace", "remove"].includes(op)) throw invalid(`Unknown op ${o.op}.`, "invalidSyntax");
      if (o.path) set(o.path, o.value, op);
      else if (o.value && typeof o.value === "object") for (const [k, v] of Object.entries(o.value as Record<string, unknown>)) set(k, v, op);
      else throw invalid("Each operation needs a path or a value object.", "invalidSyntax");
    }
    if (!c.name && (given.givenName || given.familyName)) {
      const cur = await this.getUser(ctx, id);
      c.name = [given.givenName ?? cur.name.givenName, given.familyName ?? cur.name.familyName].filter(Boolean).join(" ");
    }
    return this.change(ctx, id, c);
  }

  async deleteUser(ctx: ScimCtx, id: string) {
    await this.db.tx(async (q) => {
      const u = (await this.users(q, ctx.orgId, id))[0];
      if (!u) throw new ScimError(404, "No such user in this organisation.");
      if (!u.linked) await q.query("INSERT INTO scim_users (org_id, user_id, active, role) VALUES ($1,$2,true,$3)", [ctx.orgId, id, u.member_role ?? "member"]);
      const wasActive = u.linked ? !!u.active : u.member_role !== null;
      if (wasActive) await this.switchOff(q, ctx, id, u, "scim.user_deleted");
      else await this.audit.record({ orgId: ctx.orgId, action: "scim.user_deleted", target: u.email, detail: { token: ctx.tokenId }, ip: ctx.ip }, q as never);
      await q.query("DELETE FROM scim_group_members WHERE user_id = $1 AND group_id IN (SELECT id FROM scim_groups WHERE org_id = $2)", [id, ctx.orgId]);
      await q.query("DELETE FROM scim_users WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id]);
    });
  }

  // Groups ---------------------------------------------------------------------------------------------------------

  private async groups(q: Q, orgId: string, only?: string): Promise<GroupRow[]> {
    return (await q.query(
      `SELECT g.id, g.display_name::text AS display_name, g.external_id, g.role, g.created_at, g.updated_at,
              COALESCE((SELECT json_agg(json_build_object('id', u.id, 'email', u.email) ORDER BY u.email) FROM scim_group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = g.id), '[]') AS members
         FROM scim_groups g WHERE g.org_id = $1 ${only ? "AND g.id = $2" : ""} ORDER BY g.created_at, g.id`, only ? [orgId, only] : [orgId])).rows as GroupRow[];
  }

  private groupResource(g: GroupRow, withMembers = true) {
    return {
      schemas: [SCHEMA.group], id: g.id, displayName: g.display_name, ...(g.external_id ? { externalId: g.external_id } : {}),
      ...(withMembers ? { members: g.members.map((m) => ({ value: m.id, display: m.email, $ref: `${this.baseUrl()}/Users/${m.id}` })) } : {}),
      meta: { resourceType: "Group", created: new Date(g.created_at).toISOString(), lastModified: new Date(g.updated_at).toISOString(), location: `${this.baseUrl()}/Groups/${g.id}` },
    };
  }

  async listGroups(ctx: ScimCtx, filter?: string, startIndex?: string, count?: string, excluded?: string) {
    const clauses = parseFilter(filter);
    const withMembers = !/\bmembers\b/i.test(excluded ?? "");
    const all = (await this.groups(this.db, ctx.orgId)).filter((g) => clauses.every(({ attr, value }) => {
      switch (attr) {
        case "displayname": return g.display_name.toLowerCase() === value.toLowerCase();
        case "externalid": return g.external_id === value;
        case "id": return g.id === value;
        case "members": case "members.value": return g.members.some((m) => m.id === value);
        default: throw invalid(`Filtering groups by ${attr} isn't supported. Use displayName, externalId, id or members.`, "invalidFilter");
      }
    })).map((g) => this.groupResource(g, withMembers));
    return this.list(all, startIndex, count);
  }

  async getGroup(ctx: ScimCtx, id: string, excluded?: string) {
    const g = (await this.groups(this.db, ctx.orgId, id))[0];
    if (!g) throw new ScimError(404, "No such group in this organisation.");
    return this.groupResource(g, !/\bmembers\b/i.test(excluded ?? ""));
  }

  /** Member ids from SCIM's [{ value }] list, each one a person this organisation's provider can see. */
  private async memberIds(q: Q, orgId: string, v: unknown): Promise<string[]> {
    const list = (Array.isArray(v) ? v : v ? [v] : []) as { value?: unknown }[];
    const ids = [...new Set(list.map((m) => String(m?.value ?? "")))];
    if (!ids.length) return [];
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const bad = ids.filter((i) => !uuid.test(i));
    const visible = new Set((await this.users(q, orgId)).map((u) => u.id));
    const unknown = [...bad, ...ids.filter((i) => uuid.test(i) && !visible.has(i))];
    if (unknown.length) throw invalid(`These members aren't users in this organisation: ${unknown.slice(0, 5).join(", ")}. Provision the users first.`);
    return ids;
  }

  /** Replaces or edits a group's members and settles everyone's roles. */
  private async setMembers(q: Q, orgId: string, groupId: string, add: string[], remove: string[] | "all") {
    const before = (await q.query("SELECT user_id FROM scim_group_members WHERE group_id = $1", [groupId])).rows.map((r) => r.user_id as string);
    if (remove === "all") await q.query("DELETE FROM scim_group_members WHERE group_id = $1", [groupId]);
    else if (remove.length) await q.query("DELETE FROM scim_group_members WHERE group_id = $1 AND user_id = ANY($2::uuid[])", [groupId, remove]);
    for (const u of add) await q.query("INSERT INTO scim_group_members (group_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [groupId, u]);
    await q.query("UPDATE scim_groups SET updated_at = now() WHERE id = $1", [groupId]);
    for (const u of new Set([...before, ...add])) await this.recomputeRole(q, orgId, u, null);
  }

  async createGroup(ctx: ScimCtx, b: Record<string, any>) {
    const name = typeof b.displayName === "string" ? b.displayName.trim().slice(0, 200) : "";
    if (!name) throw invalid("displayName is required.");
    const id = await this.db.tx(async (q) => {
      const members = await this.memberIds(q, ctx.orgId, b.members);
      const g = (await q.query("INSERT INTO scim_groups (org_id, display_name, external_id) VALUES ($1,$2,$3) ON CONFLICT (org_id, display_name) DO NOTHING RETURNING id",
        [ctx.orgId, name, typeof b.externalId === "string" ? b.externalId.slice(0, 300) : null])).rows[0];
      if (!g) throw new ScimError(409, `A group called ${name} already exists.`, "uniqueness");
      await this.setMembers(q, ctx.orgId, g.id, members, []);
      await this.audit.record({ orgId: ctx.orgId, action: "scim.group_created", target: name, detail: { members: members.length, token: ctx.tokenId }, ip: ctx.ip }, q as never);
      return g.id as string;
    });
    return this.getGroup(ctx, id);
  }

  private async lockGroup(q: Q, ctx: ScimCtx, id: string) {
    const g = (await q.query("SELECT id, display_name::text AS display_name FROM scim_groups WHERE id = $1 AND org_id = $2 FOR UPDATE", [id, ctx.orgId])).rows[0];
    if (!g) throw new ScimError(404, "No such group in this organisation.");
    return g as { id: string; display_name: string };
  }

  private async rename(q: Q, ctx: ScimCtx, id: string, name: string) {
    const n = name.trim().slice(0, 200);
    if (!n) throw invalid("displayName can't be empty.");
    try { await q.query("UPDATE scim_groups SET display_name = $2, updated_at = now() WHERE id = $1", [id, n]); }
    catch (e) { if ((e as { code?: string }).code === "23505") throw new ScimError(409, `A group called ${n} already exists.`, "uniqueness"); throw e; }
  }

  async replaceGroup(ctx: ScimCtx, id: string, b: Record<string, any>) {
    await this.db.tx(async (q) => {
      const g = await this.lockGroup(q, ctx, id);
      if (typeof b.displayName === "string") await this.rename(q, ctx, id, b.displayName);
      await q.query("UPDATE scim_groups SET external_id = $2 WHERE id = $1", [id, typeof b.externalId === "string" ? b.externalId.slice(0, 300) : null]);
      await this.setMembers(q, ctx.orgId, id, await this.memberIds(q, ctx.orgId, b.members), "all");
      await this.audit.record({ orgId: ctx.orgId, action: "scim.group_updated", target: g.display_name, detail: { replaced: true, token: ctx.tokenId }, ip: ctx.ip }, q as never);
    });
    return this.getGroup(ctx, id);
  }

  async patchGroup(ctx: ScimCtx, id: string, b: Record<string, any>) {
    const ops = Array.isArray(b?.Operations) ? b.Operations as { op?: string; path?: string; value?: unknown }[] : null;
    if (!ops) throw invalid("Send a PatchOp with Operations.", "invalidSyntax");
    await this.db.tx(async (q) => {
      const g = await this.lockGroup(q, ctx, id);
      let added = 0, removed = 0;
      for (const o of ops) {
        const op = String(o.op ?? "").toLowerCase();
        if (!["add", "replace", "remove"].includes(op)) throw invalid(`Unknown op ${o.op}.`, "invalidSyntax");
        const path = (o.path ?? "").trim();
        const one = /^members\[value eq "([^"]+)"\]$/i.exec(path);
        const attrs: [string, unknown][] = path ? [[path.toLowerCase(), o.value]] : o.value && typeof o.value === "object" ? Object.entries(o.value as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), v]) : [];
        if (!attrs.length) throw invalid("Each operation needs a path or a value object.", "invalidSyntax");
        if (one) {
          if (op !== "remove") throw invalid("Use add with path members to add members.", "invalidPath");
          await this.setMembers(q, ctx.orgId, id, [], [one[1]]); removed++;
          continue;
        }
        for (const [p, v] of attrs) {
          if (p === "displayname") { if (op !== "remove") await this.rename(q, ctx, id, String(v ?? "")); }
          else if (p === "externalid") await q.query("UPDATE scim_groups SET external_id = $2 WHERE id = $1", [id, op === "remove" ? null : String(v ?? "").slice(0, 300) || null]);
          else if (p === "members") {
            if (op === "add") { const ids = await this.memberIds(q, ctx.orgId, v); await this.setMembers(q, ctx.orgId, id, ids, []); added += ids.length; }
            else if (op === "replace") { const ids = await this.memberIds(q, ctx.orgId, v); await this.setMembers(q, ctx.orgId, id, ids, "all"); added += ids.length; }
            else {
              const list = (Array.isArray(v) ? v : v ? [v] : []) as { value?: unknown }[];
              const ids = list.map((m) => String(m?.value ?? "")).filter(Boolean);
              await this.setMembers(q, ctx.orgId, id, [], v === undefined ? "all" : ids); removed += ids.length || 1;
            }
          } else throw invalid(`Groups in SampMail have displayName, externalId and members; ${p} can't be changed.`, "invalidPath");
        }
      }
      await this.audit.record({ orgId: ctx.orgId, action: "scim.group_updated", target: g.display_name, detail: { added, removed, token: ctx.tokenId }, ip: ctx.ip }, q as never);
    });
    return this.getGroup(ctx, id);
  }

  async deleteGroup(ctx: ScimCtx, id: string) {
    await this.db.tx(async (q) => {
      const g = await this.lockGroup(q, ctx, id);
      const members = (await q.query("SELECT user_id FROM scim_group_members WHERE group_id = $1", [id])).rows.map((r) => r.user_id as string);
      await q.query("DELETE FROM scim_groups WHERE id = $1", [id]);
      for (const u of members) await this.recomputeRole(q, ctx.orgId, u, null);
      await this.audit.record({ orgId: ctx.orgId, action: "scim.group_deleted", target: g.display_name, detail: { members: members.length, token: ctx.tokenId }, ip: ctx.ip }, q as never);
    });
  }

  // Discovery (RFC 7644 §4) ----------------------------------------------------------------------------------------

  serviceProviderConfig() {
    return {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
      documentationUri: "https://github.com/kunalsharma-ai/sampmail/blob/main/docs/sso-saml-scim.md",
      patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 }, filter: { supported: true, maxResults: MAX_PAGE },
      changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
      authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "A provisioning token made in SampMail → Settings → Provisioning (SCIM).", primary: true }],
      meta: { resourceType: "ServiceProviderConfig", location: `${this.baseUrl()}/ServiceProviderConfig` },
    };
  }
  resourceTypes() {
    const t = (id: string, endpoint: string, schema: string) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id, name: id, endpoint, schema, meta: { resourceType: "ResourceType", location: `${this.baseUrl()}/ResourceTypes/${id}` } });
    return this.list([t("User", "/Users", SCHEMA.user), t("Group", "/Groups", SCHEMA.group)]);
  }
  schemas() {
    const s = (id: string, name: string, attributes: string[]) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:Schema"], id, name,
      attributes: attributes.map((a) => ({ name: a, type: a === "active" ? "boolean" : a === "members" || a === "emails" || a === "name" || a === "groups" ? "complex" : "string", multiValued: ["members", "emails", "groups"].includes(a), required: a === "userName" || a === "displayName" && name === "Group", mutability: a === "id" || a === "groups" ? "readOnly" : "readWrite" })),
      meta: { resourceType: "Schema", location: `${this.baseUrl()}/Schemas/${id}` } });
    return this.list([s(SCHEMA.user, "User", ["id", "userName", "name", "displayName", "emails", "active", "externalId", "groups"]), s(SCHEMA.group, "Group", ["id", "displayName", "externalId", "members"])]);
  }
}

const uuid = new ParseUUIDPipe({ exceptionFactory: () => new ScimError(404, "Not found.") });
const SCIM_JSON = "application/scim+json";

/** The SCIM 2.0 API, for identity providers. Authenticated by the organisation's provisioning token, not a session. */
@Public()
@UseFilters(ScimErrors)
@Controller("scim/v2")
export class ScimController {
  constructor(private s: ScimService) {}
  private ctx(r: Request) { return this.s.authenticate(r); }

  @Get("ServiceProviderConfig") @Header("content-type", SCIM_JSON) async spc(@Req() r: Request) { await this.ctx(r); return this.s.serviceProviderConfig(); }
  @Get("ResourceTypes") @Header("content-type", SCIM_JSON) async rt(@Req() r: Request) { await this.ctx(r); return this.s.resourceTypes(); }
  @Get("Schemas") @Header("content-type", SCIM_JSON) async schemas(@Req() r: Request) { await this.ctx(r); return this.s.schemas(); }

  @Get("Users") @Header("content-type", SCIM_JSON)
  async users(@Req() r: Request, @Query("filter") f?: string, @Query("startIndex") si?: string, @Query("count") n?: string) { return this.s.listUsers(await this.ctx(r), f, si, n); }
  @Get("Users/:id") @Header("content-type", SCIM_JSON) async user(@Req() r: Request, @Param("id", uuid) id: string) { return this.s.getUser(await this.ctx(r), id); }
  @Post("Users") @HttpCode(201) @Header("content-type", SCIM_JSON) async createUser(@Req() r: Request, @Body() b: Record<string, any>) { return this.s.createUser(await this.ctx(r), b ?? {}); }
  @Put("Users/:id") @Header("content-type", SCIM_JSON) async replaceUser(@Req() r: Request, @Param("id", uuid) id: string, @Body() b: Record<string, any>) { return this.s.replaceUser(await this.ctx(r), id, b ?? {}); }
  @Patch("Users/:id") @Header("content-type", SCIM_JSON) async patchUser(@Req() r: Request, @Param("id", uuid) id: string, @Body() b: Record<string, any>) { return this.s.patchUser(await this.ctx(r), id, b ?? {}); }
  @Delete("Users/:id") @HttpCode(204) async deleteUser(@Req() r: Request, @Param("id", uuid) id: string) { await this.s.deleteUser(await this.ctx(r), id); }

  @Get("Groups") @Header("content-type", SCIM_JSON)
  async groups(@Req() r: Request, @Query("filter") f?: string, @Query("startIndex") si?: string, @Query("count") n?: string, @Query("excludedAttributes") x?: string) { return this.s.listGroups(await this.ctx(r), f, si, n, x); }
  @Get("Groups/:id") @Header("content-type", SCIM_JSON) async group(@Req() r: Request, @Param("id", uuid) id: string, @Query("excludedAttributes") x?: string) { return this.s.getGroup(await this.ctx(r), id, x); }
  @Post("Groups") @HttpCode(201) @Header("content-type", SCIM_JSON) async createGroup(@Req() r: Request, @Body() b: Record<string, any>) { return this.s.createGroup(await this.ctx(r), b ?? {}); }
  @Put("Groups/:id") @Header("content-type", SCIM_JSON) async replaceGroup(@Req() r: Request, @Param("id", uuid) id: string, @Body() b: Record<string, any>) { return this.s.replaceGroup(await this.ctx(r), id, b ?? {}); }
  @Patch("Groups/:id") @Header("content-type", SCIM_JSON) async patchGroup(@Req() r: Request, @Param("id", uuid) id: string, @Body() b: Record<string, any>) { return this.s.patchGroup(await this.ctx(r), id, b ?? {}); }
  @Delete("Groups/:id") @HttpCode(204) async deleteGroup(@Req() r: Request, @Param("id", uuid) id: string) { await this.s.deleteGroup(await this.ctx(r), id); }
}

const TokenBody = z.object({ name: z.string().trim().min(1, "Name the token, like the provider that will use it.").max(80) });
const SettingsBody = z.object({ defaultRole: z.enum(["member", "developer", "billing"]) });
const GroupRoleBody = z.object({ role: z.enum(["admin", "developer", "billing", "member"]).nullable() });
const sUuid = new ParseUUIDPipe();

/** Provisioning settings in SampMail (owners and admins): tokens, default role, and roles for groups. */
@Controller("orgs/:org/scim")
export class ScimSettingsController {
  constructor(private s: ScimService) {}
  @Get() get(@CurrentUser() u: AuthUser, @Param("org", sUuid) org: string) { return this.s.settings(u, org); }
  @Put() save(@CurrentUser() u: AuthUser, @Param("org", sUuid) org: string, @Body(new Zod(SettingsBody)) b: z.infer<typeof SettingsBody>, @Req() r: Request) { return this.s.saveSettings(u, org, b.defaultRole, clientIp(r)); }
  @Post("tokens") token(@CurrentUser() u: AuthUser, @Param("org", sUuid) org: string, @Body(new Zod(TokenBody)) b: z.infer<typeof TokenBody>, @Req() r: Request) { return this.s.createToken(u, org, b.name, clientIp(r)); }
  @Delete("tokens/:id") revoke(@CurrentUser() u: AuthUser, @Param("org", sUuid) org: string, @Param("id", sUuid) id: string, @Req() r: Request) { return this.s.revokeToken(u, org, id, clientIp(r)); }
  @Put("groups/:id") groupRole(@CurrentUser() u: AuthUser, @Param("org", sUuid) org: string, @Param("id", sUuid) id: string, @Body(new Zod(GroupRoleBody)) b: z.infer<typeof GroupRoleBody>, @Req() r: Request) { return this.s.setGroupRole(u, org, id, b.role, clientIp(r)); }
}
