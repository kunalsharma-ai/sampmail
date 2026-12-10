-- Retention rules, legal holds and eDiscovery (Phase 4).

-- An organisation's retention rules: mail older than N days in a kind of folder is deleted, except in mailboxes on hold.
CREATE TABLE retention_policies (
  org_id       uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  rules        jsonb NOT NULL DEFAULT '[]',
  updated_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  last_run_at  timestamptz,
  last_result  jsonb,
  claimed_until timestamptz
);

-- Legal holds. While a mailbox is held, nothing deleted from it is lost: Dovecot keeps deleted mail in a read-only
-- "Legal Hold" folder (lazy_expunge, switched on per mailbox through the mail_users view), retention skips it, and
-- the mailbox can't be deleted.
CREATE TABLE mailbox_holds (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mailbox_id   uuid NOT NULL REFERENCES mailboxes(id) ON DELETE RESTRICT,
  reason       text NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  released_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  released_at  timestamptz
);
CREATE UNIQUE INDEX mailbox_holds_one_active ON mailbox_holds (mailbox_id) WHERE released_at IS NULL;
CREATE INDEX mailbox_holds_org_idx ON mailbox_holds (org_id, created_at DESC);

-- Dovecot reads lazy_expunge from the user lookup: set only for held mailboxes.
CREATE OR REPLACE VIEW mail_users AS
  SELECT m.address::text AS username, m.password_hash AS password,
         d.name::text AS domain, m.local_part::text AS local_part,
         d.name || '/' || m.local_part || '/' AS maildir,
         '*:storage=' || m.quota_mb || 'M' AS quota_rule,
         CASE WHEN EXISTS (SELECT 1 FROM mailbox_holds h WHERE h.mailbox_id = m.id AND h.released_at IS NULL) THEN 'Legal Hold' END AS lazy_expunge
    FROM mailboxes m JOIN domains d ON d.id = m.domain_id
   WHERE m.status = 'active' AND d.verified_at IS NOT NULL;
