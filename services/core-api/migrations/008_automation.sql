-- Automation: sequences of emails, waits and checks, started when someone joins a list or an application reports an event.

CREATE TABLE automations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name             text NOT NULL,
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused')),
  trigger_type     text NOT NULL CHECK (trigger_type IN ('list_joined', 'event')),
  list_id          uuid REFERENCES contact_lists(id) ON DELETE SET NULL,
  event_name       text,
  -- Every email step is sent through this module (its verified sender, DKIM and limits).
  module_id        uuid NOT NULL REFERENCES mail_modules(id) ON DELETE CASCADE,
  steps            jsonb NOT NULL,
  once_per_contact boolean NOT NULL DEFAULT true,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  activated_at     timestamptz,
  CHECK ((trigger_type = 'event') = (event_name IS NOT NULL))
);
CREATE INDEX automations_trigger_idx ON automations (org_id, trigger_type) WHERE status = 'active';

CREATE TABLE automation_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id uuid NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  org_id        uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  email         citext NOT NULL,
  name          text NOT NULL DEFAULT '',
  contact_id    uuid REFERENCES contacts(id) ON DELETE SET NULL,
  data          jsonb NOT NULL DEFAULT '{}',
  step          integer NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'stopped')),
  stop_reason   text,
  next_at       timestamptz NOT NULL DEFAULT now(),
  claimed_until timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX automation_runs_due_idx ON automation_runs (next_at) WHERE status = 'active';
CREATE INDEX automation_runs_lookup_idx ON automation_runs (automation_id, email);

CREATE TABLE automation_events (
  id      bigserial PRIMARY KEY,
  run_id  uuid NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  step    integer,
  type    text NOT NULL,
  detail  text NOT NULL,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX automation_events_run_idx ON automation_events (run_id, id);

-- People who used the unsubscribe link in an event-triggered automation's email.
CREATE TABLE automation_optouts (
  automation_id uuid NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  email         citext NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (automation_id, email)
);

ALTER TABLE messages ADD COLUMN automation_id uuid REFERENCES automations(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN run_id uuid REFERENCES automation_runs(id) ON DELETE SET NULL;
CREATE INDEX messages_automation_idx ON messages (automation_id) WHERE automation_id IS NOT NULL;
