-- Add-ons from the approved pricing (10 Dec 2026). Prices are per month, in rupees (India) and US dollars (elsewhere),
-- and Super Admin can change them. Each unit adds:
--   sends    10,000 more app/campaign emails a month
--   storage  10 GB more per mailbox (charged per seat)
--   ip       a dedicated sending IP (Pro and Enterprise; the hosting team assigns it)
--   ai       1,000 more AI actions a month
CREATE TABLE addon_prices (
  kind            text PRIMARY KEY CHECK (kind IN ('sends', 'storage', 'ip', 'ai')),
  name            text NOT NULL,
  unit            text NOT NULL,
  unit_size       integer NOT NULL CHECK (unit_size > 0),
  per_seat        boolean NOT NULL DEFAULT false,
  price_paise     integer NOT NULL CHECK (price_paise >= 0),
  price_usd_cents integer NOT NULL CHECK (price_usd_cents >= 0),
  plans           text[],              -- plans that may buy it; NULL: every paid plan
  max_quantity    integer NOT NULL DEFAULT 100 CHECK (max_quantity >= 1),
  active          boolean NOT NULL DEFAULT true,
  sort            integer NOT NULL DEFAULT 0
);
INSERT INTO addon_prices (kind, name, unit, unit_size, per_seat, price_paise, price_usd_cents, plans, max_quantity, sort) VALUES
  ('sends',   'Extra sends',              '10,000 emails a month',     10000, false, 15000,  200, NULL,                     500, 1),
  ('storage', 'Extra mailbox storage',    '10 GB per mailbox',         10240, true,  3000,   49,  NULL,                     20,  2),
  ('ip',      'Dedicated sending IP',     'one IP address',            1,     false, 250000, 2900, ARRAY['pro', 'enterprise'], 10, 3),
  ('ai',      'Extra AI actions',         '1,000 AI actions a month',  1000,  false, 9900,   149, NULL,                     500, 4);

-- What each organisation has bought. A decrease waits for the end of the paid period (pending_quantity).
CREATE TABLE org_addons (
  org_id           uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind             text NOT NULL REFERENCES addon_prices(kind),
  quantity         integer NOT NULL CHECK (quantity >= 0),
  pending_quantity integer CHECK (pending_quantity >= 0),
  -- Dedicated IPs: the address the hosting team assigned, once they have.
  assigned         text[],
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, kind)
);

-- Resellers keep wholesale prices while their active clients hold at least this many paid seats in total.
ALTER TABLE resellers ADD COLUMN min_seats integer NOT NULL DEFAULT 25 CHECK (min_seats >= 0);
