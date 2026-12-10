-- Personal-data rights and retention (GDPR / India DPDP Act): how long each organisation keeps sent-mail records,
-- a log of export and erasure requests, and "erasure" as a suppression reason (so an erased person isn't emailed again).

ALTER TABLE organisations
  ADD COLUMN message_body_days   integer NOT NULL DEFAULT 90  CHECK (message_body_days BETWEEN 1 AND 3650),
  ADD COLUMN message_record_days integer NOT NULL DEFAULT 400 CHECK (message_record_days BETWEEN 30 AND 3650),
  ADD CONSTRAINT message_days_order CHECK (message_record_days >= message_body_days);

ALTER TABLE suppressions DROP CONSTRAINT suppressions_reason_check;
ALTER TABLE suppressions ADD CONSTRAINT suppressions_reason_check CHECK (reason IN ('hard_bounce', 'complaint', 'unsubscribe', 'manual', 'erasure'));

CREATE TABLE privacy_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid REFERENCES organisations(id) ON DELETE CASCADE,      -- NULL: a person's own account
  kind          text NOT NULL CHECK (kind IN ('export', 'erase', 'account_export', 'account_delete')),
  -- Never the address itself: SHA-256 of the lower-cased address, so the log proves the request without keeping the data.
  subject_hash  text NOT NULL,
  requested_by  uuid,                                                       -- no FK: survives the account's deletion
  summary       jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX privacy_requests_org_idx ON privacy_requests (org_id, created_at DESC);

-- The retention sweep looks for old messages by age.
CREATE INDEX messages_created_idx ON messages (created_at);
