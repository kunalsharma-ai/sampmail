-- Cross-channel messaging (SMS and WhatsApp) and the communication wallet that pays for it.

-- Channels an organisation sends through. Secrets (tokens, app secret) are sealed; the rest is shown in the app.
CREATE TABLE messaging_channels (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('sms', 'whatsapp')),
  provider    text NOT NULL CHECK (provider IN ('standin', 'whatsapp_cloud', 'http_sms')),
  name        text NOT NULL,
  config      jsonb NOT NULL DEFAULT '{}',
  secrets_enc text,
  is_default  boolean NOT NULL DEFAULT false,
  paused_at   timestamptz,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE UNIQUE INDEX messaging_channels_default ON messaging_channels (org_id, kind) WHERE is_default;

CREATE TABLE channel_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  channel_id      uuid NOT NULL REFERENCES messaging_channels(id) ON DELETE CASCADE,
  module_id       uuid REFERENCES mail_modules(id) ON DELETE SET NULL,
  to_phone        text NOT NULL,
  body            text,
  template        jsonb,
  idempotency_key text NOT NULL,
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'captured')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  provider_id     text,
  error           text,
  cost_minor      bigint NOT NULL DEFAULT 0,
  currency        text,
  source          text NOT NULL DEFAULT 'api',
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX channel_messages_queue ON channel_messages (next_attempt_at) WHERE status = 'queued';
CREATE INDEX channel_messages_org ON channel_messages (org_id, created_at DESC);
CREATE INDEX channel_messages_provider ON channel_messages (channel_id, provider_id);

-- What one message costs from the wallet, set by the platform team. Placeholder prices until agreed.
CREATE TABLE channel_prices (
  kind            text PRIMARY KEY CHECK (kind IN ('sms', 'whatsapp')),
  price_paise     bigint NOT NULL,
  price_usd_cents bigint NOT NULL,
  confirmed       boolean NOT NULL DEFAULT false,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
INSERT INTO channel_prices (kind, price_paise, price_usd_cents) VALUES ('sms', 25, 1), ('whatsapp', 90, 3);

-- The wallet is a ledger: the balance is the sum. Top-ups arrive when their invoice is paid.
CREATE TABLE wallet_ledger (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('topup', 'charge', 'refund', 'adjustment')),
  amount_minor bigint NOT NULL,
  currency     text NOT NULL CHECK (currency IN ('INR', 'USD')),
  description  text NOT NULL,
  channel      text,
  ref          text,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wallet_ledger_org ON wallet_ledger (org_id, created_at DESC);

CREATE TABLE wallet_topups (
  invoice_id   uuid PRIMARY KEY REFERENCES invoices(id) ON DELETE CASCADE,
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency     text NOT NULL,
  credited_at  timestamptz
);

CREATE TABLE wallet_settings (
  org_id            uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  low_balance_minor bigint NOT NULL DEFAULT 0,
  monthly_cap_minor bigint,
  low_alert_at      timestamptz
);
