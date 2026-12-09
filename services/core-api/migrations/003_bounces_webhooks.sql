-- Bounce and complaint tracking, and signed webhooks back to modules.

ALTER TABLE messages DROP CONSTRAINT messages_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_status_check
  CHECK (status IN ('queued', 'sending', 'accepted', 'deferred', 'failed', 'expired', 'suppressed', 'bounced', 'complained'));

ALTER TABLE mail_modules ADD COLUMN webhook_url text;
-- HMAC secret for signing webhook requests, encrypted with the server key.
ALTER TABLE mail_modules ADD COLUMN webhook_secret_enc text;

CREATE TABLE webhook_deliveries (
  id              bigserial PRIMARY KEY,
  module_id       uuid NOT NULL REFERENCES mail_modules(id) ON DELETE CASCADE,
  message_id      uuid REFERENCES messages(id) ON DELETE CASCADE,
  event           text NOT NULL,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_until   timestamptz,
  last_response   text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_due_idx ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
