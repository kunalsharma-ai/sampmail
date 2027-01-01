-- Recovery email for mailboxes: where a person's "forgot my mailbox password" link goes, because they can't read mail in
-- the mailbox they're locked out of. An address counts only once someone has opened the link sent to it.
ALTER TABLE mailboxes
  ADD COLUMN recovery_email   citext,  -- confirmed; the only place reset links go
  ADD COLUMN recovery_pending citext;  -- typed in, waiting for its link to be opened

-- Links sent by email. Tokens are random and only their SHA-256 is stored.
CREATE TABLE mailbox_recovery_links (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id  uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('confirm', 'reset')),
  email       citext NOT NULL,         -- the address the link went to; the link dies if the mailbox's address changes
  token_hash  bytea NOT NULL UNIQUE,
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX mailbox_recovery_links_idx ON mailbox_recovery_links (mailbox_id, kind, created_at);
