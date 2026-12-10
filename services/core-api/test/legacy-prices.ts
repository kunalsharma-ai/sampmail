import type pg from "pg";

/**
 * The billing, reseller and platform tests were written against the placeholder price list (Starter ₹99, Business
 * ₹249, wholesale ₹79/₹199, no Pro plan); their invoice arithmetic uses it. pricing.test.ts covers the approved list.
 */
export async function useLegacyPrices(db: pg.Client) {
  await db.query("DELETE FROM plans WHERE id = 'pro'");
  await db.query(`UPDATE plans SET price_paise = 9900, reseller_price_paise = 7900, price_confirmed = false, mailbox_quota_mb = 10240, included_sends = 0,
                  features = '{"transactional": false, "campaigns": false, "automation": false, "sharedInboxes": false, "templates": true, "deliveryReports": true, "ai": true, "sso": true}' WHERE id = 'starter'`);
  await db.query("UPDATE plans SET price_paise = 24900, reseller_price_paise = 19900, price_confirmed = false, mailbox_quota_mb = 51200, included_sends = 50000 WHERE id = 'business'");
  await db.query("UPDATE plans SET price_confirmed = false, sort = 3 WHERE id = 'enterprise'");
  // The older tests predate per-seat terms (migration 021): one price, a fixed send allowance, no plan AI cap.
  await db.query(`UPDATE plans SET monthly_price_paise = NULL, monthly_price_usd_cents = NULL, sends_per_seat = NULL, ai_actions_per_seat = NULL,
                  min_seats = 1, sso_enforce = true, report_days = NULL`);
  // …and before the 25-seat reseller minimum (migration 022).
  await db.query("ALTER TABLE resellers ALTER COLUMN min_seats SET DEFAULT 0");
}
