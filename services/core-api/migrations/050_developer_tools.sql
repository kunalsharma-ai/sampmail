-- Developer tools: where each message came from (for the end-to-end trace), sandbox keys and the transactional
-- simulator, every webhook attempt (for replay), and service level objectives.

-- Where a message came from. NULL for messages from before this migration.
ALTER TABLE messages ADD COLUMN source text CHECK (source IN ('api', 'smtp', 'web_test', 'campaign', 'automation', 'inbox', 'system', 'studio'));
ALTER TABLE messages ADD COLUMN api_key_id uuid REFERENCES api_keys(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN source_ip inet;
-- How many times someone sent a failed message again (failed-event replay).
ALTER TABLE messages ADD COLUMN replays integer NOT NULL DEFAULT 0;
CREATE INDEX messages_idem_idx ON messages (org_id, idempotency_key);

-- Sandbox keys (smk_test_…) go through the same checks as live keys but never hand anything to a mail server.
ALTER TABLE api_keys ADD COLUMN sandbox boolean NOT NULL DEFAULT false;

-- Simulated messages live apart from real ones, so no report, bill or SLA can ever count them as sent.
CREATE TABLE sandbox_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  module_id       uuid NOT NULL REFERENCES mail_modules(id) ON DELETE CASCADE,
  api_key_id      uuid REFERENCES api_keys(id) ON DELETE SET NULL,
  idempotency_key text NOT NULL,
  to_email        citext NOT NULL,
  template_slug   text NOT NULL,
  subject         text NOT NULL,
  html            text NOT NULL,
  text_body       text NOT NULL,
  scenario        text NOT NULL,
  status          text NOT NULL,
  -- The outcomes still to play out: [{ afterMs, type, status, detail, hook }]
  steps           jsonb NOT NULL,
  next_step       integer NOT NULL DEFAULT 0,
  next_at         timestamptz,
  expires_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (module_id, idempotency_key)
);
CREATE INDEX sandbox_due_idx ON sandbox_messages (next_at) WHERE next_at IS NOT NULL;
CREATE INDEX sandbox_module_idx ON sandbox_messages (module_id, created_at DESC);

CREATE TABLE sandbox_events (
  id         bigserial PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES sandbox_messages(id) ON DELETE CASCADE,
  type       text NOT NULL,
  detail     text,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sandbox_events_msg_idx ON sandbox_events (message_id, id);

-- Webhook calls about simulated messages carry no real message id.
ALTER TABLE webhook_deliveries ADD COLUMN sandbox_message_id uuid REFERENCES sandbox_messages(id) ON DELETE CASCADE;
ALTER TABLE webhook_deliveries ADD COLUMN replays integer NOT NULL DEFAULT 0;
CREATE INDEX webhook_deliveries_module_idx ON webhook_deliveries (module_id, id DESC);
CREATE INDEX webhook_deliveries_msg_idx ON webhook_deliveries (message_id) WHERE message_id IS NOT NULL;

-- Every attempt at a webhook call, not only the last one.
CREATE TABLE webhook_attempts (
  id          bigserial PRIMARY KEY,
  delivery_id bigint NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  attempt     integer NOT NULL,
  http_status integer,
  response    text NOT NULL,
  ms          integer NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_attempts_delivery_idx ON webhook_attempts (delivery_id, id);

-- Service level objectives, checked every minute from SampMail's own records.
CREATE TABLE sla_objectives (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  -- NULL: every module of the organisation.
  module_id      uuid REFERENCES mail_modules(id) ON DELETE CASCADE,
  name           text NOT NULL,
  -- handoff_time: target% of messages handed to a mail server within threshold_seconds.
  -- acceptance: target% of finished messages accepted (not failed, bounced or expired).
  -- webhook_success: target% of finished webhook calls answered with 2xx.
  -- webhook_time: target% of webhook events delivered within threshold_seconds of being raised.
  metric         text NOT NULL CHECK (metric IN ('handoff_time', 'acceptance', 'webhook_success', 'webhook_time')),
  target         numeric(6,3) NOT NULL CHECK (target > 0 AND target <= 100),
  threshold_seconds integer CHECK (threshold_seconds IS NULL OR threshold_seconds BETWEEN 1 AND 86400),
  window_minutes integer NOT NULL CHECK (window_minutes BETWEEN 5 AND 10080),
  min_samples    integer NOT NULL DEFAULT 20 CHECK (min_samples BETWEEN 1 AND 100000),
  alert_emails   text[] NOT NULL DEFAULT '{}',
  state          text NOT NULL DEFAULT 'no_data' CHECK (state IN ('ok', 'breached', 'no_data')),
  state_since    timestamptz NOT NULL DEFAULT now(),
  last_value     numeric(7,3),
  last_samples   integer,
  last_checked_at timestamptz,
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sla_objectives_org_idx ON sla_objectives (org_id);

CREATE TABLE sla_checks (
  id           bigserial PRIMARY KEY,
  objective_id uuid NOT NULL REFERENCES sla_objectives(id) ON DELETE CASCADE,
  at           timestamptz NOT NULL DEFAULT now(),
  value        numeric(7,3),
  samples      integer NOT NULL,
  state        text NOT NULL CHECK (state IN ('ok', 'breached', 'no_data'))
);
CREATE INDEX sla_checks_obj_idx ON sla_checks (objective_id, at DESC);

CREATE TABLE sla_incidents (
  id           bigserial PRIMARY KEY,
  objective_id uuid NOT NULL REFERENCES sla_objectives(id) ON DELETE CASCADE,
  started_at   timestamptz NOT NULL DEFAULT now(),
  ended_at     timestamptz,
  worst_value  numeric(7,3),
  alerted      text[] NOT NULL DEFAULT '{}'
);
CREATE INDEX sla_incidents_obj_idx ON sla_incidents (objective_id, started_at DESC);
