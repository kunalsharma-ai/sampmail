import type { Db } from "../db/db.service.js";

/**
 * Single sign-on can be required for a domain; owners keep their password in case the provider is down. When SSO is
 * switched off for the platform, or left out of the organisation's plan, passwords work again.
 */
export async function ssoBlocks(db: Db, userId: string, email: string): Promise<{ org: string } | null> {
  const domain = email.toLowerCase().split("@")[1];
  const r = await db.one(
    `SELECT o.name FROM sso_connections s JOIN organisations o ON o.id = s.org_id
      WHERE s.enabled AND s.enforce AND $1 = ANY(s.domains)
        AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = s.org_id AND m.user_id = $2 AND m.role = 'owner')
        AND NOT EXISTS (SELECT 1 FROM platform_features f WHERE f.key = 'sso' AND NOT f.enabled)
        AND NOT EXISTS (SELECT 1 FROM subscriptions su JOIN plans p ON p.id = su.plan_id WHERE su.org_id = s.org_id AND (p.features->>'sso' = 'false' OR NOT p.sso_enforce))`, [domain, userId]);
  return r ? { org: r.name } : null;
}
