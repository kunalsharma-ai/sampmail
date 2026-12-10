-- Campaign targeting: contact fields and time zones, saved segments, open and click tracking, A/B tests and
-- sending at the same local time in every recipient's time zone.

ALTER TABLE contacts ADD COLUMN attributes jsonb NOT NULL DEFAULT '{}';
-- IANA name (Asia/Kolkata). Checked against PostgreSQL's own list before it's stored.
ALTER TABLE contacts ADD COLUMN timezone text;

CREATE TABLE segments (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name       text NOT NULL,
  match      text NOT NULL DEFAULT 'all' CHECK (match IN ('all', 'any')),
  rules      jsonb NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);

ALTER TABLE campaigns ADD COLUMN segment_id uuid REFERENCES segments(id) ON DELETE SET NULL;
-- The segment's rules as they were when the campaign was scheduled, so later edits don't change who gets it.
ALTER TABLE campaigns ADD COLUMN segment_rules jsonb;
ALTER TABLE campaigns ADD COLUMN track boolean NOT NULL DEFAULT true;
-- Time-zone sending: this wall-clock time in each recipient's zone (their own, or the fallback).
ALTER TABLE campaigns ADD COLUMN local_send_at timestamp;
ALTER TABLE campaigns ADD COLUMN fallback_timezone text;
-- A/B tests: other versions (B, C, D) of subject and content. Version A is the campaign's own.
ALTER TABLE campaigns ADD COLUMN variants jsonb;
ALTER TABLE campaigns ADD COLUMN ab_test_percent integer CHECK (ab_test_percent BETWEEN 5 AND 50);
ALTER TABLE campaigns ADD COLUMN ab_metric text CHECK (ab_metric IN ('opens', 'clicks'));
ALTER TABLE campaigns ADD COLUMN ab_wait_minutes integer CHECK (ab_wait_minutes BETWEEN 30 AND 10080);
ALTER TABLE campaigns ADD COLUMN ab_test_size integer;
ALTER TABLE campaigns ADD COLUMN ab_decide_at timestamptz;
ALTER TABLE campaigns ADD COLUMN winner text CHECK (winner IN ('A', 'B', 'C', 'D'));
ALTER TABLE campaigns ADD COLUMN ab_result jsonb;

ALTER TABLE messages ADD COLUMN variant text;
ALTER TABLE messages ADD COLUMN opened_at timestamptz;
ALTER TABLE messages ADD COLUMN clicked_at timestamptz;
CREATE INDEX messages_campaign_contact_idx ON messages (campaign_id, contact_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX messages_contact_idx ON messages (contact_id, created_at) WHERE contact_id IS NOT NULL;
