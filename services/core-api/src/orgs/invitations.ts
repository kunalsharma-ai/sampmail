import { Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { newToken, sha256 } from "../crypto/tokens.js";
import { layout, SystemMail } from "../system/system-mail.js";
import { AccessService, CAN, ROLES, roleLabel, type Role } from "./access.service.js";

const INVITE_DAYS = 7;
const article = (s: string) => (/^[aeiou]/i.test(s) ? "an " : "a ") + s;

@Injectable()
export class InvitationsService {
  constructor(private db: Db, private audit: AuditService, private access: AccessService, private mail: SystemMail) {}

  /** `brand`: a reseller creating a client's first owner; the email names the reseller's brand instead of SampMail. */
  async create(user: AuthUser, orgId: string, input: { email: string; role: Role; customRoleId?: string | null }, ip: string | null, brand?: string) {
    const myRole = await this.access.require(user, orgId, CAN.manageMembers);
    if (input.role === "owner" && myRole !== "owner" && !brand) throw new ForbiddenException({ error: "forbidden", message: "Only an owner can invite another owner." });
    const customRoleId = await this.access.checkRoleChoice(user, orgId, input.role, input.customRoleId);
    const customName = customRoleId ? (await this.db.one("SELECT name::text AS name FROM org_roles WHERE id = $1", [customRoleId]))?.name : null;
    const member = await this.db.one("SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND u.email = $2", [orgId, input.email]);
    if (member) throw new ConflictException({ error: "already_member", message: "This person is already a member." });
    const org = await this.db.one("SELECT name FROM organisations WHERE id = $1", [orgId]);

    const token = newToken("smi");
    const inv = await this.db.tx(async (c) => {
      // Inviting again replaces the earlier invitation (and its link).
      await c.query("UPDATE invitations SET revoked_at = now() WHERE org_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL", [orgId, input.email]);
      const row = (await c.query(
        `INSERT INTO invitations (org_id, email, role, custom_role_id, token_hash, invited_by, expires_at) VALUES ($1,$2,$3,$7,$4,$5, now() + make_interval(days => $6))
         RETURNING id, email, role, custom_role_id, created_at, expires_at`, [orgId, input.email, input.role, sha256(token), user.id, INVITE_DAYS, customRoleId])).rows[0];
      await this.audit.record({ orgId, actorId: user.id, action: "invitation.created", target: input.email, detail: { role: input.role, customRoleId }, ip }, c);
      return row;
    });

    const link = this.mail.configured ? this.mail.link("invite", token) : null;
    let emailed = false, emailProblem: string | null = null;
    if (link) {
      const body = layout({
        heading: `Join ${org.name} on ${brand ?? "SampMail"}`,
        paragraphs: [`${user.name} (${user.email}) invited you to join ${org.name} on ${brand ?? "SampMail"} as ${input.role === "owner" ? "an owner" : article(roleLabel(input.role, customName))}.`, `The invitation is for ${input.email} and works for ${INVITE_DAYS} days.`],
        button: { label: "Accept invitation", url: link },
        footer: "If you weren't expecting this, you can ignore this email.",
      });
      const s = await this.mail.send(input.email, `${user.name} invited you to ${org.name} on ${brand ?? "SampMail"}`, body, `invite-${inv.id}`);
      if (s.sent) { emailed = true; await this.db.query("UPDATE invitations SET message_id = $2 WHERE id = $1", [inv.id, s.messageId]); }
      else emailProblem = s.reason;
    } else {
      emailProblem = "Email from SampMail isn't set up on this server, so send the link yourself.";
    }
    // The link goes back to the inviter only when it couldn't be emailed, so they can pass it on another way.
    return { ...inv, emailed, emailProblem, link: emailed ? null : this.linkFor(token) };
  }

  /** Link shown to an inviter when email isn't available. Uses WEB_APP_URL when set, otherwise just the token part. */
  private linkFor(token: string) { return this.mail.configured ? this.mail.link("invite", token) : `#invite=${encodeURIComponent(token)}`; }

  async list(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageMembers);
    return (await this.db.query(
      `SELECT i.id, i.email, i.role, i.custom_role_id, cr.name::text AS custom_role_name, i.created_at, i.expires_at, i.expires_at < now() AS expired, u.name AS invited_by, msg.status AS email_status
         FROM invitations i LEFT JOIN users u ON u.id = i.invited_by LEFT JOIN messages msg ON msg.id = i.message_id LEFT JOIN org_roles cr ON cr.id = i.custom_role_id
        WHERE i.org_id = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL ORDER BY i.created_at DESC`, [orgId])).rows;
  }

  async revoke(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageMembers);
    const r = await this.db.one("UPDATE invitations SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING email", [id, orgId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "This invitation doesn't exist or was already used or withdrawn." });
    await this.audit.record({ orgId, actorId: user.id, action: "invitation.revoked", target: r.email, ip });
    return { ok: true };
  }

  private async open(token: string) {
    const i = await this.db.one(
      `SELECT i.id, i.org_id, i.email, i.role, i.custom_role_id, (SELECT name::text FROM org_roles WHERE id = i.custom_role_id) AS custom_role_name, i.expires_at, o.name AS org_name, u.name AS invited_by,
              EXISTS (SELECT 1 FROM users x WHERE x.email = i.email AND x.disabled_at IS NULL) AS account_exists
         FROM invitations i JOIN organisations o ON o.id = i.org_id LEFT JOIN users u ON u.id = i.invited_by
        WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL`, [sha256(token)]);
    if (!i) throw new NotFoundException({ error: "invalid_invitation", message: "This invitation link isn't valid any more. It may have been withdrawn, replaced or already used." });
    if (new Date(i.expires_at).getTime() <= Date.now()) throw new NotFoundException({ error: "invitation_expired", message: "This invitation has expired. Ask whoever invited you to send a new one." });
    return i;
  }

  /** What the invitation page shows before someone signs in. Only the token holder can see this. */
  async lookup(token: string) {
    const i = await this.open(token);
    return { orgName: i.org_name, email: i.email, role: i.role, roleLabel: roleLabel(i.role, i.custom_role_name), invitedBy: i.invited_by, expiresAt: i.expires_at, accountExists: i.account_exists };
  }

  async accept(user: AuthUser, token: string, ip: string | null) {
    const i = await this.open(token);
    if (i.email.toLowerCase() !== user.email.toLowerCase()) {
      throw new ForbiddenException({ error: "wrong_account", message: `This invitation is for ${i.email}. Sign in with that email to accept it.` });
    }
    return this.db.tx(async (c) => {
      const claimed = await c.query("UPDATE invitations SET accepted_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id", [i.id]);
      if (!claimed.rowCount) throw new NotFoundException({ error: "invalid_invitation", message: "This invitation was just used or withdrawn." });
      await c.query("INSERT INTO memberships (org_id, user_id, role, custom_role_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [i.org_id, user.id, i.role, i.custom_role_id]);
      await this.audit.record({ orgId: i.org_id, actorId: user.id, action: "invitation.accepted", target: user.email, detail: { role: i.role }, ip }, c);
      return { orgId: i.org_id, orgName: i.org_name, role: i.role };
    });
  }
}

const uuid = new ParseUUIDPipe();
const InviteBody = z.object({
  email: z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase()),
  role: z.enum(ROLES as [string, ...string[]], "Choose a valid role.") as z.ZodType<Role>,
  customRoleId: z.uuid().nullish(),
});
const Token = z.object({ token: z.string().min(10).max(200) });

@Controller()
export class InvitationsController {
  constructor(private inv: InvitationsService) {}

  @Post("orgs/:orgId/invitations") create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(InviteBody)) b: z.infer<typeof InviteBody>, @Req() r: Request) { return this.inv.create(u, o, b, clientIp(r)); }
  @Get("orgs/:orgId/invitations") list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.inv.list(u, o); }
  @Delete("orgs/:orgId/invitations/:id") revoke(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.inv.revoke(u, o, id, clientIp(r)); }

  // The token travels in the body, not the URL, so it doesn't end up in access logs.
  @Public() @Post("invitations/lookup") @HttpCode(200) lookup(@Body(new Zod(Token)) b: z.infer<typeof Token>) { return this.inv.lookup(b.token); }
  @Post("invitations/accept") @HttpCode(200) accept(@CurrentUser() u: AuthUser, @Body(new Zod(Token)) b: z.infer<typeof Token>, @Req() r: Request) { return this.inv.accept(u, b.token, clientIp(r)); }
}
