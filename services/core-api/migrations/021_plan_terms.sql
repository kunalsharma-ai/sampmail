-- The rest of the approved plan terms (pricing doc, 10 Dec 2026):
--  * yearly or monthly billing: the list price is per user per month on yearly billing; monthly costs about 20% more;
--  * sends pooled per seat with a floor (Business 2,000 per seat, at least 10,000; Pro 5,000 per seat, at least 50,000);
--  * AI actions per user per month (Starter 20, Business 200, Pro 1,000);
--  * minimum seats (Pro 5, Enterprise 50);
--  * "require SSO for everyone" only on Pro and Enterprise;
--  * message log and report history (30 days, 90 days, 1 year).
-- A NULL limit means "by agreement / no cap".

ALTER TABLE plans
  ADD COLUMN monthly_price_paise     integer CHECK (monthly_price_paise >= 0),
  ADD COLUMN monthly_price_usd_cents integer CHECK (monthly_price_usd_cents >= 0),
  ADD COLUMN sends_per_seat          integer CHECK (sends_per_seat >= 0),
  ADD COLUMN ai_actions_per_seat     integer CHECK (ai_actions_per_seat >= 0),
  ADD COLUMN min_seats               integer NOT NULL DEFAULT 1 CHECK (min_seats >= 1),
  ADD COLUMN sso_enforce             boolean NOT NULL DEFAULT true,
  ADD COLUMN report_days             integer CHECK (report_days >= 1);

UPDATE plans SET monthly_price_paise = 7900,  monthly_price_usd_cents = 239,  sends_per_seat = 0,    included_sends = 0,
                 ai_actions_per_seat = 20,   min_seats = 1,  sso_enforce = false, report_days = 30  WHERE id = 'starter';
UPDATE plans SET monthly_price_paise = 17900, monthly_price_usd_cents = 599,  sends_per_seat = 2000, included_sends = 10000,
                 ai_actions_per_seat = 200,  min_seats = 1,  sso_enforce = false, report_days = 90  WHERE id = 'business';
UPDATE plans SET monthly_price_paise = 34900, monthly_price_usd_cents = 1079, sends_per_seat = 5000, included_sends = 50000,
                 ai_actions_per_seat = 1000, min_seats = 5,  sso_enforce = true,  report_days = 365 WHERE id = 'pro';
UPDATE plans SET ai_actions_per_seat = NULL, min_seats = 50, sso_enforce = true, report_days = NULL WHERE id = 'enterprise';

-- included_sends is now the floor; sends_per_seat × seats is added above it. A plan without sends_per_seat keeps a
-- fixed included_sends, as before.
COMMENT ON COLUMN plans.included_sends IS 'Monthly sends included: at least this many, or sends_per_seat × seats when larger. NULL = no cap.';

-- How an organisation pays. Yearly: one invoice for 12 months at the list price. Monthly: one invoice a month at the
-- monthly price. A change between the two starts with the next period.
ALTER TABLE subscriptions
  ADD COLUMN billing_cycle text NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly', 'yearly')),
  ADD COLUMN pending_cycle text CHECK (pending_cycle IN ('monthly', 'yearly'));
