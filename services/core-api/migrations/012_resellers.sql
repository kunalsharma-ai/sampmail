-- SampMail Cloud resellers: partners who sell SampMail under their own brand. The platform team approves a reseller;
-- the reseller then creates client organisations, chooses their plans and seats, and is invoiced (at the wholesale
-- price) for all of them together. Clients never get invoices from SampMail; the reseller bills them its own way.

-- Wholesale price per seat per month, in paise. Placeholders until Frequent Research confirms them.
ALTER TABLE plans ADD COLUMN reseller_price_paise integer CHECK (reseller_price_paise >= 0);
UPDATE plans SET reseller_price_paise = 7900 WHERE id = 'starter';
UPDATE plans SET reseller_price_paise = 19900 WHERE id = 'business';

CREATE TABLE resellers (
  org_id        uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  -- pending: applied, waiting for the platform team; active: may add clients; suspended: stopped by the platform team.
  status        text NOT NULL CHECK (status IN ('pending', 'active', 'suspended')),
  brand_name    text NOT NULL,
  brand_colour  text NOT NULL CHECK (brand_colour ~ '^#[0-9A-Fa-f]{6}$'),
  support_email citext NOT NULL,
  -- Optional web address (e.g. mail.partner.in) where clients sign in; the web app shows the brand there.
  portal_host   citext UNIQUE,
  applied_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz,
  decided_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- A client organisation belongs to the reseller that created it. Its subscription follows the reseller's billing period.
ALTER TABLE organisations ADD COLUMN reseller_org_id uuid REFERENCES organisations(id) ON DELETE RESTRICT;
CREATE INDEX organisations_reseller_idx ON organisations (reseller_org_id) WHERE reseller_org_id IS NOT NULL;

-- What the reseller charges this client per seat per month (its own record, for the margin view; never invoiced by us).
ALTER TABLE subscriptions ADD COLUMN client_price_paise integer CHECK (client_price_paise >= 0);
