import type { Db } from "../db/db.service.js";

/** Single sign-on can be required for a domain; owners keep their password in case the provider is down. */
export async function ssoBlocks(db: Db, userId: string, email: string): Promise<{ org: string } | null> {
  const domain = email.toLowerCase().split("@")[1];
  const r = await db.one(
    `SELECT o.name FROM sso_connections s JOIN organisations o ON o.id = s.org_id
      WHERE s.enabled AND s.enforce AND $1 = ANY(s.domains)
        AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = s.org_id AND m.user_id = $2 AND m.role = 'owner')`, [domain, userId]);
  return r ? { org: r.name } : null;
}
