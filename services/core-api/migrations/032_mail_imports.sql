-- Copying a person's mail from another IMAP server into their SampMail mailbox, done in the background (through the
-- Dovecot master user) so it carries on after they sign out. The old server's password is kept encrypted with the
-- server key and wiped when the import ends.
CREATE TABLE mail_imports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id    uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  host          text NOT NULL,
  port          integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  tls           text NOT NULL CHECK (tls IN ('tls', 'starttls', 'none')),
  username      text NOT NULL,
  password_enc  text,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  -- Per folder: { source, target, uidValidity, lastUid, total, copied }
  folders       jsonb NOT NULL DEFAULT '[]',
  total         integer NOT NULL DEFAULT 0,
  copied        integer NOT NULL DEFAULT 0,
  skipped       integer NOT NULL DEFAULT 0,
  attempts      integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_until timestamptz,
  last_error    text,
  started_at    timestamptz,
  finished_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX mail_imports_one_active ON mail_imports (mailbox_id) WHERE status IN ('queued', 'running');
CREATE INDEX mail_imports_due_idx ON mail_imports (next_attempt_at) WHERE status IN ('queued', 'running');
