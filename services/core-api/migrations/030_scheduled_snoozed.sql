-- Webmail messages scheduled to send later, and messages snoozed until a time. Both are finished by a background
-- worker after the person has signed out. A scheduled message is kept encrypted with the server key until it's sent.
CREATE TABLE webmail_scheduled (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id      uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  send_at         timestamptz NOT NULL,
  recipients      citext[] NOT NULL CHECK (cardinality(recipients) BETWEEN 1 AND 300),
  subject         text NOT NULL,
  to_summary      text NOT NULL,
  raw_enc         text NOT NULL,
  status          text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'sending', 'sent', 'failed', 'cancelled')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_until   timestamptz,
  last_error      text,
  saved_to_sent   boolean,
  sent_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webmail_scheduled_due_idx ON webmail_scheduled (send_at) WHERE status IN ('scheduled', 'sending');
CREATE INDEX webmail_scheduled_mailbox_idx ON webmail_scheduled (mailbox_id, send_at);

CREATE TABLE webmail_snoozed (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id    uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  message_id    text NOT NULL,
  subject       text NOT NULL,
  from_summary  text NOT NULL,
  folder        text NOT NULL,
  until         timestamptz NOT NULL,
  status        text NOT NULL DEFAULT 'snoozed' CHECK (status IN ('snoozed', 'returned')),
  claimed_until timestamptz,
  last_error    text,
  returned_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webmail_snoozed_due_idx ON webmail_snoozed (until) WHERE status = 'snoozed';
CREATE INDEX webmail_snoozed_mailbox_idx ON webmail_snoozed (mailbox_id, until);
