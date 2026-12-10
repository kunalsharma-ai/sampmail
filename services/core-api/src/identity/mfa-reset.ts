import { BadRequestException, Controller, ForbiddenException, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { Db, type Queryable } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { PlatformAccess } from "../platform/staff.js";
import { layout, SystemMail } from "../system/system-mail.js";

const uuid = new ParseUUIDPipe();

/**
 * Turns off someone's two-step sign-in when they have lost their authenticator and their recovery codes.
 * They still need their password; every session ends, and they are told by email.
 *
 * An organisation admin can do this only for a person who belongs to their organisation alone (otherwise one
 * organisation's admin could weaken an account another organisation relies on); everyone else goes to SampMail's
 * platform team, who can reset any account.
 */
@Injectable()
export class MfaResetService {
  constructor(private db: Db, private audit: AuditService, private access: AccessService, private staff: PlatformAccess, private mail: SystemMail) {}

  async byOrgAdmin(user: AuthUser, orgId: string, userId: string, ip: string | null) {
    const myRole = await this.access.require(user, orgId, CAN.manageMembers);
    if (!user.totpEnabled && user.ssoMfaOrgId !== orgId)
      throw new ForbiddenException({ error: "mfa_required", message: "Turn on two-step sign-in for your own account first. Resetting someone else's needs it." });
    if (userId === user.id) throw new BadRequestException({ error: "self", message: "You can't reset your own two-step sign-in. Use a recovery code, or ask another admin." });
    const done = await this.db.tx(async (c) => {
      const t = (await c.query(
        `SELECT u.email, u.name, u.totp_enabled, m.role,
                (SELECT count(*)::int FROM memberships x WHERE x.user_id = u.id AND x.org_id <> $1) AS other_orgs,
                EXISTS (SELECT 1 FROM platform_staff s WHERE s.user_id = u.id) AS staff
           FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.user_id = $2 FOR UPDATE OF u`, [orgId, userId])).rows[0];
      if (!t) throw new NotFoundException({ error: "not_found", message: "This person isn't a member." });
      if (t.role === "owner" && myRole !== "owner") throw new ForbiddenException({ error: "forbidden", message: "Only an owner can reset an owner's two-step sign-in." });
      if (t.other_orgs > 0 || t.staff)
        throw new ForbiddenException({ error: "other_organisations", message: `${t.email} also belongs to other organisations, so only SampMail support can reset their two-step sign-in.` });
      if (!t.totp_enabled) throw new BadRequestException({ error: "mfa_off", message: `${t.email} doesn't have two-step sign-in turned on.` });
      await this.reset(c, userId);
      await this.audit.record({ orgId, actorId: user.id, action: "member.mfa_reset", target: t.email, ip }, c);
      return t;
    });
    await this.tell(done.email, done.name, "an administrator of your organisation");
    return { ok: true };
  }

  async byPlatform(user: AuthUser, userId: string, ip: string | null) {
    await this.staff.require(user, "platform.users");
    if (userId === user.id) throw new BadRequestException({ error: "self", message: "You can't reset your own two-step sign-in. Ask another member of the platform team." });
    const done = await this.db.tx(async (c) => {
      const t = (await c.query("SELECT email, name, totp_enabled FROM users WHERE id = $1 FOR UPDATE", [userId])).rows[0];
      if (!t) throw new NotFoundException({ error: "not_found", message: "No such person." });
      if (!t.totp_enabled) throw new BadRequestException({ error: "mfa_off", message: `${t.email} doesn't have two-step sign-in turned on.` });
      await this.reset(c, userId);
      const orgs = (await c.query("SELECT org_id FROM memberships WHERE user_id = $1", [userId])).rows.map((r) => r.org_id as string);
      // Each organisation the person belongs to sees it in its own audit log too.
      for (const orgId of orgs) await this.audit.record({ orgId, actorId: user.id, action: "member.mfa_reset", target: t.email, detail: { by: "sampmail_support" }, ip }, c);
      await this.audit.record({ actorId: user.id, action: "platform.mfa_reset", target: t.email, ip }, c);
      return t;
    });
    await this.tell(done.email, done.name, "SampMail support");
    return { ok: true };
  }

  private async reset(c: Queryable, userId: string) {
    await c.query("UPDATE users SET totp_enabled = false, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = $1", [userId]);
    await c.query("DELETE FROM mfa_recovery_codes WHERE user_id = $1", [userId]);
    await c.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
  }

  private async tell(email: string, name: string, who: string) {
    const body = layout({
      heading: "Two-step sign-in was turned off on your account",
      paragraphs: [`Hello ${name},`, `${who[0].toUpperCase()}${who.slice(1)} turned off two-step sign-in for ${email}, and every signed-in device was signed out.`,
        "Sign in with your password, then turn two-step sign-in on again in Settings → Security, and keep the new recovery codes somewhere safe."],
      footer: "If you didn't ask for this, change your password straight away and tell your administrator.",
    });
    await this.mail.send(email, "Two-step sign-in was turned off on your account", body, `mfa-reset-${email}-${Date.now()}`).catch(() => undefined);
  }
}

@Controller("orgs/:orgId/members/:userId/mfa-reset")
export class OrgMfaResetController {
  constructor(private s: MfaResetService) {}
  @Post() @HttpCode(200) reset(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("userId", uuid) id: string, @Req() r: Request) { return this.s.byOrgAdmin(u, o, id, clientIp(r)); }
}

@Controller("platform/users/:id/mfa-reset")
export class PlatformMfaResetController {
  constructor(private s: MfaResetService) {}
  @Post() @HttpCode(200) reset(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.s.byPlatform(u, id, clientIp(r)); }
}
