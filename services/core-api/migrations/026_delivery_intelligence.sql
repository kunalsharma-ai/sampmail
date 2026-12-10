-- Delivery intelligence: campaigns held by the safety checks, receiving domains slowed down for a while,
-- warm-up mode for new senders, and a log of what the checks did and why.

ALTER TABLE campaigns ADD COLUMN held_at timestamptz;
ALTER TABLE campaigns ADD COLUMN held_reason text;

-- Warm-up: a new sender's campaign and automation mail is capped per day on a rising schedule.
ALTER TABLE mail_modules ADD COLUMN warmup boolean NOT NULL DEFAULT false;

-- A receiving domain that's bouncing or refusing a sender's bulk mail is skipped for a while.
CREATE TABLE delivery_throttles (
  module_id  uuid NOT NULL REFERENCES mail_modules(id) ON DELETE CASCADE,
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  domain     citext NOT NULL,
  until      timestamptz NOT NULL,
  reason     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (module_id, domain)
);

CREATE TABLE delivery_actions (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  module_id   uuid REFERENCES mail_modules(id) ON DELETE CASCADE,
  campaign_id uuid REFERENCES campaigns(id) ON DELETE CASCADE,
  automation_id uuid REFERENCES automations(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  detail      text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delivery_actions_org_idx ON delivery_actions (org_id, at DESC);
CREATE INDEX message_events_type_time_idx ON message_events (type, at) WHERE type = 'deferred';
