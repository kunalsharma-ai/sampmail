-- Security differentiators, part 3: confidential messages. The message stays on SampMail, encrypted with the
-- organisation's key; recipients get an email with a link and read it in the browser after proving who they are.
-- The sender can see every open, revoke access and set an expiry, after which the content is erased.

CREATE TABLE confidential_messages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mailbox_id    uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  sender        text NOT NULL,
  sender_name   text NOT NULL DEFAULT '',
  subject       text NOT NULL DEFAULT '',
  -- Encrypted JSON {text, attachments:[{filename, contentType, content(base64)}]}; NULL once erased.
  content       bytea,
  bytes         integer NOT NULL DEFAULT 0,
  files         integer NOT NULL DEFAULT 0,
  verify        text NOT NULL CHECK (verify IN ('email_code', 'passcode', 'link')),
  passcode_hash text,
  allow_reply   boolean NOT NULL DEFAULT true,
  allow_download boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  erased_at     timestamptz
);
CREATE INDEX confidential_messages_mb_idx ON confidential_messages (mailbox_id, created_at DESC);
CREATE INDEX confidential_messages_expiry_idx ON confidential_messages (expires_at) WHERE erased_at IS NULL;

CREATE TABLE confidential_recipients (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id    uuid NOT NULL REFERENCES confidential_messages(id) ON DELETE CASCADE,
  address       text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  code_hash     text,
  code_expires_at timestamptz,
  code_sent_at  timestamptz,
  failed_tries  integer NOT NULL DEFAULT 0,
  locked_at     timestamptz,
  -- After a correct code or passcode, a short-lived reading session (hash of its token).
  session_hash  text,
  session_until timestamptz,
  first_opened_at timestamptz,
  opens         integer NOT NULL DEFAULT 0,
  revoked_at    timestamptz
);
CREATE INDEX confidential_recipients_msg_idx ON confidential_recipients (message_id);

CREATE TABLE confidential_events (
  id            bigserial PRIMARY KEY,
  message_id    uuid NOT NULL REFERENCES confidential_messages(id) ON DELETE CASCADE,
  recipient_id  uuid REFERENCES confidential_recipients(id) ON DELETE CASCADE,
  action        text NOT NULL,
  ip            text,
  user_agent    text,
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX confidential_events_msg_idx ON confidential_events (message_id, at DESC);

CREATE TABLE confidential_replies (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id    uuid NOT NULL REFERENCES confidential_messages(id) ON DELETE CASCADE,
  recipient_id  uuid NOT NULL REFERENCES confidential_recipients(id) ON DELETE CASCADE,
  content       bytea,
  bytes         integer NOT NULL DEFAULT 0,
  delivered_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX confidential_replies_msg_idx ON confidential_replies (message_id, created_at);
