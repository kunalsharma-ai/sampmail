-- Campaigns: contacts in lists, campaigns sent to a list through a module's verified sender, one-click unsubscribe.

CREATE TABLE contacts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  email      citext NOT NULL,
  name       text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, email)
);

CREATE TABLE contact_lists (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);

CREATE TABLE list_members (
  list_id         uuid NOT NULL REFERENCES contact_lists(id) ON DELETE CASCADE,
  contact_id      uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  status          text NOT NULL DEFAULT 'subscribed' CHECK (status IN ('subscribed', 'unsubscribed')),
  -- Where the consent came from (import file name, "added by …"), kept for proof of consent.
  source          text NOT NULL,
  added_at        timestamptz NOT NULL DEFAULT now(),
  unsubscribed_at timestamptz,
  PRIMARY KEY (list_id, contact_id)
);
CREATE INDEX list_members_contact_idx ON list_members (contact_id);

CREATE TABLE campaigns (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name        text NOT NULL,
  module_id   uuid NOT NULL REFERENCES mail_modules(id) ON DELETE CASCADE,
  list_id     uuid REFERENCES contact_lists(id) ON DELETE SET NULL,
  subject     text NOT NULL,
  html        text NOT NULL,
  text_body   text NOT NULL,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'cancelled')),
  scheduled_at timestamptz,
  started_at  timestamptz,
  finished_at timestamptz,
  -- Last contact id queued, so sending resumes where it stopped (limits, restarts).
  cursor      uuid,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX campaigns_due_idx ON campaigns (scheduled_at) WHERE status IN ('scheduled', 'sending');

ALTER TABLE messages ADD COLUMN campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN contact_id uuid REFERENCES contacts(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN unsubscribe_url text;
CREATE INDEX messages_campaign_idx ON messages (campaign_id, status) WHERE campaign_id IS NOT NULL;

ALTER TABLE messages DROP CONSTRAINT messages_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_status_check
  CHECK (status IN ('queued', 'sending', 'accepted', 'deferred', 'failed', 'expired', 'suppressed', 'bounced', 'complained', 'cancelled'));
