-- SampMail Core module mailer: each Sampledge module (Samptrek, Supply360, MyFrequentRewards, ...)
-- sends through its own identity, limits and keys.

CREATE TABLE mail_modules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  slug         text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  name         text NOT NULL,
  from_email   citext NOT NULL,
  from_name    text NOT NULL,
  -- The sender's domain must belong to the organisation and have proved ownership.
  domain_id    uuid NOT NULL REFERENCES domains(id) ON DELETE RESTRICT,
  hourly_limit integer NOT NULL CHECK (hourly_limit > 0),
  daily_limit  integer NOT NULL CHECK (daily_limit > 0),
  paused_at    timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

-- API keys: only a SHA-256 hash is stored; the full key is shown once at creation.
CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  module_id    uuid NOT NULL REFERENCES mail_modules(id) ON DELETE CASCADE,
  name         text NOT NULL,
  last4        text NOT NULL,
  key_hash     bytea NOT NULL UNIQUE,
  -- Empty array means any address may use the key.
  allowed_ips  cidr[] NOT NULL DEFAULT '{}',
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

CREATE TABLE mail_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  module_id   uuid NOT NULL REFERENCES mail_modules(id) ON DELETE CASCADE,
  slug        text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,60}$'),
  kind        text NOT NULL CHECK (kind IN ('transactional', 'otp')),
  subject     text NOT NULL,
  html        text NOT NULL,
  text_body   text NOT NULL,
  -- Variables the template needs; sends missing any of them are refused.
  variables   text[] NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (module_id, slug)
);

CREATE TABLE suppressions (
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  email      citext NOT NULL,
  reason     text NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'unsubscribe', 'manual')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, email)
);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  module_id       uuid NOT NULL REFERENCES mail_modules(id) ON DELETE CASCADE,
  template_slug   text NOT NULL,
  to_email        citext NOT NULL,
  subject         text NOT NULL,
  html            text NOT NULL,
  text_body       text NOT NULL,
  idempotency_key text NOT NULL,
  -- queued: waiting; sending: claimed by a worker; accepted: the relay took it;
  -- deferred: will retry; failed: gave up; expired: too late to be useful (OTP); suppressed: not sent on purpose.
  status          text NOT NULL CHECK (status IN ('queued', 'sending', 'accepted', 'deferred', 'failed', 'expired', 'suppressed')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz,
  claimed_until   timestamptz,
  relay_response  text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (module_id, idempotency_key)
);
CREATE INDEX messages_due_idx ON messages (next_attempt_at) WHERE status IN ('queued', 'deferred');
CREATE INDEX messages_module_time_idx ON messages (module_id, created_at);

CREATE TABLE message_events (
  id         bigserial PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  type       text NOT NULL,
  detail     text,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX message_events_msg_idx ON message_events (message_id, id);
