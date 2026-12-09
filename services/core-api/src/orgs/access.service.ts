import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import type { AuthUser } from "../common/auth.js";

export type Role = "owner" | "admin" | "billing" | "developer" | "member";
export const ROLES: Role[] = ["owner", "admin", "billing", "developer", "member"];

/** Who can do what inside an organisation. */
export const CAN = {
  view: ROLES,
  manageMembers: ["owner", "admin"] as Role[],
  manageSettings: ["owner", "admin"] as Role[],
  manageDomains: ["owner", "admin", "developer"] as Role[],
  readAudit: ["owner", "admin"] as Role[],
  manageMail: ["owner", "admin"] as Role[],
  /** Contact lists and campaigns: marketing work, so ordinary members can do it too; billing can't. */
  manageCampaigns: ["owner", "admin", "developer", "member"] as Role[],
  /** Answering shared inboxes (support work): everyone except billing-only members. */
  /** Plan, billing details and invoices (Cloud). */
  manageBilling: ["owner", "admin", "billing"] as Role[],
  workInbox: ["owner", "admin", "developer", "member"] as Role[],
};

@Injectable()
export class AccessService {
  constructor(private db: Db) {}

  /**
   * Returns the caller's role, or throws. Non-members get 404 so organisation ids can't be probed.
   * Organisations that require MFA refuse members who haven't turned it on.
   */
  async require(user: AuthUser, orgId: string, allowed: Role[]): Promise<Role> {
    const m = await this.db.one("SELECT m.role, o.require_mfa FROM memberships m JOIN organisations o ON o.id = m.org_id WHERE m.org_id = $1 AND m.user_id = $2", [orgId, user.id])
      // A reseller's owners and admins look after its clients' organisations as admins.
      ?? await this.db.one(
        `SELECT 'admin' AS role, o.require_mfa FROM organisations o JOIN resellers r ON r.org_id = o.reseller_org_id
           JOIN memberships rm ON rm.org_id = o.reseller_org_id AND rm.user_id = $2 AND rm.role IN ('owner', 'admin') WHERE o.id = $1`, [orgId, user.id]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    if (m.require_mfa && !user.totpEnabled && user.ssoMfaOrgId !== orgId) throw new ForbiddenException({ error: "mfa_required_by_org", message: "This organisation requires MFA. Turn it on in your security settings first." });
    if (!allowed.includes(m.role)) throw new ForbiddenException({ error: "forbidden", message: `Your role (${m.role}) can't do this. Ask an owner or admin.` });
    return m.role;
  }
}
