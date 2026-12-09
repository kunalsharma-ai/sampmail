-- SampMail Cloud billing: plans, each organisation's subscription, billing details, and GST invoices.
-- SampMail Core (private) doesn't use any of this: limits only apply when SAMPMAIL_PRODUCT=cloud.

CREATE TABLE plans (
  id                     text PRIMARY KEY,
  name                   text NOT NULL,
  -- Per user (seat) per month, in paise. NULL: priced per contract (Enterprise).
  price_paise            integer CHECK (price_paise >= 0),
  -- false until Frequent Research confirms the price list; shown as a placeholder.
  price_confirmed        boolean NOT NULL DEFAULT false,
  mailbox_quota_mb       integer NOT NULL,
  -- Emails sent through senders (apps, campaigns, automation) included per billing month. NULL: no cap.
  included_sends         integer,
  features               jsonb NOT NULL,
  self_serve             boolean NOT NULL DEFAULT true,
  sort                   integer NOT NULL DEFAULT 0
);
INSERT INTO plans (id, name, price_paise, mailbox_quota_mb, included_sends, features, self_serve, sort) VALUES
  ('starter',    'Starter',    9900,  10240, 0,     '{"transactional": false, "campaigns": false, "automation": false, "sharedInboxes": false}', true, 1),
  ('business',   'Business',   24900, 51200, 50000, '{"transactional": true,  "campaigns": true,  "automation": true,  "sharedInboxes": true}',  true, 2),
  ('enterprise', 'Enterprise', NULL,  102400, NULL, '{"transactional": true,  "campaigns": true,  "automation": true,  "sharedInboxes": true}',  false, 3);

CREATE TABLE subscriptions (
  org_id               uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  plan_id              text NOT NULL REFERENCES plans(id),
  -- trialing → (choose a plan) → active → past_due (invoice overdue) → suspended (14 days overdue); expired: trial over, no plan.
  status               text NOT NULL CHECK (status IN ('trialing', 'active', 'past_due', 'suspended', 'expired', 'cancelled')),
  seats                integer NOT NULL CHECK (seats BETWEEN 1 AND 100000),
  trial_ends_at        timestamptz,
  current_period_start timestamptz NOT NULL,
  current_period_end   timestamptz NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  -- Downgrades and fewer seats take effect when the period ends.
  pending_plan_id      text REFERENCES plans(id),
  pending_seats        integer,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE billing_profiles (
  org_id      uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  legal_name  text NOT NULL,
  gstin       text,
  address     text NOT NULL,
  -- GST state code (e.g. 07 Delhi, 27 Maharashtra): same state as the seller → CGST + SGST, else IGST.
  state_code  text NOT NULL CHECK (state_code ~ '^[0-9]{2}$'),
  email       citext NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE invoice_counters (
  fy   text PRIMARY KEY,
  last integer NOT NULL
);

CREATE TABLE invoices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  number         text NOT NULL UNIQUE,
  status         text NOT NULL CHECK (status IN ('open', 'paid', 'void')),
  -- What was billed and to whom, frozen at issue time (a later change of address doesn't rewrite old invoices).
  seller         jsonb NOT NULL,
  buyer          jsonb NOT NULL,
  lines          jsonb NOT NULL,
  subtotal_paise bigint NOT NULL,
  cgst_paise     bigint NOT NULL,
  sgst_paise     bigint NOT NULL,
  igst_paise     bigint NOT NULL,
  total_paise    bigint NOT NULL,
  period_start   timestamptz,
  period_end     timestamptz,
  issued_at      timestamptz NOT NULL DEFAULT now(),
  due_at         timestamptz NOT NULL,
  paid_at        timestamptz,
  payment_ref    text,
  void_reason    text
);
CREATE INDEX invoices_org_idx ON invoices (org_id, issued_at DESC);
CREATE INDEX invoices_open_idx ON invoices (due_at) WHERE status = 'open';
