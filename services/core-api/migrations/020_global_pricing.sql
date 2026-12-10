-- One price list in US dollars for every country outside India, and the rupee list for India (decided 10 Dec 2026).
-- Amount columns named *_paise hold the smallest unit of the row's currency: paise for INR, cents for USD.

ALTER TABLE plans
  ADD COLUMN price_usd_cents          integer CHECK (price_usd_cents >= 0),
  ADD COLUMN reseller_price_usd_cents integer CHECK (reseller_price_usd_cents >= 0);

-- Which list an organisation pays from. Fixed by its billing country (India: INR, elsewhere: USD) and locked once it
-- has been invoiced. Resellers' clients follow their reseller.
ALTER TABLE subscriptions ADD COLUMN currency text NOT NULL DEFAULT 'INR' CHECK (currency IN ('INR', 'USD'));
ALTER TABLE organisations ADD COLUMN signup_country text CHECK (signup_country ~ '^[A-Z]{2}$');
ALTER TABLE billing_profiles ADD COLUMN country text NOT NULL DEFAULT 'IN' CHECK (country ~ '^[A-Z]{2}$'), ADD COLUMN tax_id text;
ALTER TABLE invoices ADD COLUMN currency text NOT NULL DEFAULT 'INR' CHECK (currency IN ('INR', 'USD'));
ALTER TABLE payments ADD COLUMN currency text NOT NULL DEFAULT 'INR' CHECK (currency IN ('INR', 'USD'));

-- The approved price list. Starter is mailboxes only; Business adds sending, shared inboxes, AI and SSO; Pro is new.
UPDATE plans SET price_paise = 6900, reseller_price_paise = 4500, price_usd_cents = 199, reseller_price_usd_cents = 129,
       mailbox_quota_mb = 10240, included_sends = 0, price_confirmed = true, sort = 1, description = 'Business email for small teams',
       features = '{"transactional": false, "campaigns": false, "automation": false, "sharedInboxes": false, "templates": false, "deliveryReports": false, "ai": true, "sso": false}'
 WHERE id = 'starter';
UPDATE plans SET price_paise = 14900, reseller_price_paise = 9900, price_usd_cents = 499, reseller_price_usd_cents = 329,
       mailbox_quota_mb = 30720, included_sends = 10000, price_confirmed = true, sort = 2, description = 'Email plus sending from your apps, campaigns and AI',
       features = '{"transactional": true, "campaigns": true, "automation": true, "sharedInboxes": true, "templates": true, "deliveryReports": true, "ai": true, "sso": true}'
 WHERE id = 'business';
INSERT INTO plans (id, name, description, price_paise, reseller_price_paise, price_usd_cents, reseller_price_usd_cents, price_confirmed, mailbox_quota_mb, included_sends, features, self_serve, sort)
VALUES ('pro', 'Pro', 'More storage and sending for busy teams', 29900, 19900, 899, 599, true, 51200, 50000,
        '{"transactional": true, "campaigns": true, "automation": true, "sharedInboxes": true, "templates": true, "deliveryReports": true, "ai": true, "sso": true}', true, 3)
ON CONFLICT (id) DO NOTHING;
UPDATE plans SET mailbox_quota_mb = 102400, sort = 4, description = 'Custom volume, SLA and a named manager, from ₹499 or US$14.99 per user' WHERE id = 'enterprise';

-- Exchange rates for showing prices in a visitor's own currency (display only: billing is in INR or USD).
CREATE TABLE fx_rates (
  currency   text PRIMARY KEY CHECK (currency ~ '^[A-Z]{3}$'),
  per_usd    numeric(18, 6) NOT NULL CHECK (per_usd > 0),
  source     text NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
