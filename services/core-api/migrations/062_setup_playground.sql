-- Safe Playground: practice organisations where people try mailboxes, campaigns, servers, workflows and AI agents
-- without touching real systems. Their domains are "practice" domains: reserved names (.example / .test), counted as
-- verified inside SampMail but never handed to Postfix or Dovecot, and their mail is captured instead of sent.
ALTER TABLE organisations ADD COLUMN playground boolean NOT NULL DEFAULT false;
ALTER TABLE organisations ADD COLUMN playground_of uuid REFERENCES organisations(id) ON DELETE SET NULL;
ALTER TABLE organisations ADD COLUMN playground_closed_at timestamptz;
ALTER TABLE domains ADD COLUMN practice boolean NOT NULL DEFAULT false;

CREATE FUNCTION domains_practice() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.practice := coalesce((SELECT playground FROM organisations WHERE id = NEW.org_id), false);
  ELSE
    NEW.practice := OLD.practice;
  END IF;
  -- In practice the DNS step is pretend: a practice domain always counts as verified.
  IF NEW.practice THEN
    NEW.verified_at := coalesce(NEW.verified_at, CASE WHEN TG_OP = 'UPDATE' THEN OLD.verified_at END, now());
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER domains_practice BEFORE INSERT OR UPDATE ON domains FOR EACH ROW EXECUTE FUNCTION domains_practice();

-- The mail servers' views leave practice domains out entirely.
CREATE OR REPLACE VIEW mail_domains AS
  SELECT d.name AS domain FROM domains d
   WHERE d.verified_at IS NOT NULL AND NOT d.practice
     AND (EXISTS (SELECT 1 FROM mailboxes m WHERE m.domain_id = d.id) OR EXISTS (SELECT 1 FROM mail_aliases a WHERE a.domain_id = d.id)
          OR EXISTS (SELECT 1 FROM shared_inboxes s WHERE s.domain_id = d.id));

CREATE OR REPLACE VIEW mail_users AS
  SELECT m.address::text AS username, m.password_hash AS password,
         d.name::text AS domain, m.local_part::text AS local_part,
         d.name || '/' || m.local_part || '/' AS maildir,
         '*:storage=' || m.quota_mb || 'M' AS quota_rule,
         CASE WHEN EXISTS (SELECT 1 FROM mailbox_holds h WHERE h.mailbox_id = m.id AND h.released_at IS NULL) THEN 'Legal Hold' END AS lazy_expunge
    FROM mailboxes m JOIN domains d ON d.id = m.domain_id
   WHERE m.status = 'active' AND d.verified_at IS NOT NULL AND NOT d.practice;

CREATE OR REPLACE VIEW mail_alias_map AS
  SELECT a.address::text AS address, array_to_string(a.destinations, ',') AS destinations
    FROM mail_aliases a JOIN domains d ON d.id = a.domain_id
   WHERE d.verified_at IS NOT NULL AND NOT d.practice;

CREATE OR REPLACE VIEW mail_sender_logins AS
  SELECT u.username AS address, u.username AS login
    FROM mail_users u JOIN mailboxes m ON m.address::text = u.username JOIN organisations o ON o.id = m.org_id
   WHERE o.suspended_at IS NULL
  UNION ALL
  SELECT a.address::text, m.address::text
    FROM mail_aliases a JOIN mailboxes m ON m.address = ANY (a.destinations) AND m.status = 'active'
    JOIN domains d ON d.id = a.domain_id JOIN organisations o ON o.id = m.org_id
   WHERE d.verified_at IS NOT NULL AND NOT d.practice AND o.suspended_at IS NULL;

CREATE OR REPLACE VIEW mail_shared_inboxes AS
  SELECT s.address::text AS address FROM shared_inboxes s JOIN domains d ON d.id = s.domain_id WHERE d.verified_at IS NOT NULL AND NOT d.practice;

-- Practice mail is kept as "captured": it went through every step except leaving SampMail.
ALTER TABLE messages DROP CONSTRAINT messages_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_status_check
  CHECK (status IN ('queued', 'sending', 'accepted', 'deferred', 'failed', 'expired', 'suppressed', 'bounced', 'complained', 'cancelled', 'captured'));

-- Industry workspace (from a Business Blueprint) and setup plans (Magic Setup and blueprints).
ALTER TABLE organisations ADD COLUMN industry text;
CREATE TABLE setup_plans (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  source      text NOT NULL CHECK (source IN ('magic', 'blueprint', 'playground')),
  request     text NOT NULL,
  blueprint   text,
  domain      text,
  steps       jsonb NOT NULL,
  notes       jsonb NOT NULL DEFAULT '[]',
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  last_run_at timestamptz
);
CREATE INDEX setup_plans_org_idx ON setup_plans (org_id, created_at DESC);
