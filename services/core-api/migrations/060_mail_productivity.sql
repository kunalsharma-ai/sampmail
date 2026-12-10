-- My Email extras: bookmarks (messages and links a person wants to find again) and the promise tracker
-- (sentences in mail that promise something, found by wording rules, which the person ticks off or dismisses).
CREATE TABLE mail_bookmarks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id  uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('message', 'link')),
  title       text NOT NULL,
  note        text NOT NULL DEFAULT '',
  -- A message is found again by its Message-ID (it survives moves between folders); folder and uid are where it was.
  message_id  text,
  folder      text,
  uid         integer,
  sender      text,
  sent_at     timestamptz,
  url         text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'message' AND message_id IS NOT NULL) OR (kind = 'link' AND url IS NOT NULL))
);
CREATE UNIQUE INDEX mail_bookmarks_message ON mail_bookmarks (mailbox_id, message_id) WHERE kind = 'message';
CREATE UNIQUE INDEX mail_bookmarks_link ON mail_bookmarks (mailbox_id, url) WHERE kind = 'link';
CREATE INDEX mail_bookmarks_recent ON mail_bookmarks (mailbox_id, created_at DESC);

CREATE TABLE mail_promises (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id    uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  -- mine: the mailbox's owner promised it (found in Sent); theirs: someone promised it to them (found in the inbox).
  direction     text NOT NULL CHECK (direction IN ('mine', 'theirs')),
  message_id    text NOT NULL,
  folder        text NOT NULL,
  uid           integer NOT NULL,
  subject       text NOT NULL DEFAULT '',
  counterpart   text NOT NULL,
  counterpart_name text NOT NULL DEFAULT '',
  sentence      text NOT NULL,
  due_on        date,
  message_at    timestamptz NOT NULL,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
  task_id       text,
  found_at      timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mailbox_id, message_id, sentence)
);
CREATE INDEX mail_promises_open ON mail_promises (mailbox_id, status, due_on);

CREATE TABLE mail_promise_scans (
  mailbox_id  uuid PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE,
  scanned_at  timestamptz NOT NULL DEFAULT now(),
  messages    integer NOT NULL DEFAULT 0,
  found       integer NOT NULL DEFAULT 0
);
