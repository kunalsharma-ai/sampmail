-- Webmail sessions. The mailbox password is kept only to talk IMAP/SMTP for this session, encrypted with a key
-- derived from the session token, which is itself stored only as a hash: the database alone can't reveal it.
CREATE TABLE webmail_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id   uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  token_hash   bytea NOT NULL UNIQUE,
  secret_enc   text NOT NULL,
  ip           inet,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX webmail_sessions_mailbox_idx ON webmail_sessions (mailbox_id);
