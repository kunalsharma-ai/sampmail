-- Shared inboxes: an address on a verified domain (support@, help@) whose mail the team answers together in SampMail.
-- Postfix hands mail for these addresses to the API (docs/infrastructure/mail-servers.md §6); replies go out through
-- the same delivery worker as everything else, DKIM-signed for the inbox's domain.

CREATE TABLE shared_inboxes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  domain_id    uuid NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  local_part   citext NOT NULL,
  address      citext NOT NULL UNIQUE,
  name         text NOT NULL,
  signature    text NOT NULL DEFAULT '',
  hourly_limit integer NOT NULL DEFAULT 200 CHECK (hourly_limit BETWEEN 1 AND 100000),
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shared_inboxes_org_idx ON shared_inboxes (org_id);

CREATE TABLE conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  inbox_id        uuid NOT NULL REFERENCES shared_inboxes(id) ON DELETE CASCADE,
  subject         text NOT NULL,
  customer_email  citext NOT NULL,
  customer_name   text NOT NULL DEFAULT '',
  -- open: needs the team; pending: waiting for the customer; closed: done; spam: kept out of the way.
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'closed', 'spam')),
  assignee_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  tags            text[] NOT NULL DEFAULT '{}',
  last_message_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_inbox_idx ON conversations (inbox_id, status, last_message_at DESC);
CREATE INDEX conversations_customer_idx ON conversations (inbox_id, customer_email);

ALTER TABLE messages ALTER COLUMN module_id DROP NOT NULL;
ALTER TABLE messages ADD COLUMN shared_inbox_id uuid REFERENCES shared_inboxes(id) ON DELETE CASCADE;
-- Message-ID / In-Reply-To / References for replies, so mail apps thread them.
ALTER TABLE messages ADD COLUMN thread_headers jsonb;
ALTER TABLE messages ADD CONSTRAINT messages_sender_check CHECK (module_id IS NOT NULL OR shared_inbox_id IS NOT NULL);
CREATE INDEX messages_shared_inbox_idx ON messages (shared_inbox_id, created_at) WHERE shared_inbox_id IS NOT NULL;

CREATE TABLE conversation_messages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id   uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('inbound', 'reply', 'note')),
  author_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  from_email        citext,
  from_name         text NOT NULL DEFAULT '',
  to_email          text NOT NULL DEFAULT '',
  cc                text NOT NULL DEFAULT '',
  subject           text NOT NULL DEFAULT '',
  text_body         text NOT NULL DEFAULT '',
  html              text,
  header_message_id text,
  in_reply_to       text,
  refs              text,
  auto_submitted    boolean NOT NULL DEFAULT false,
  spam_flag         boolean NOT NULL DEFAULT false,
  -- For replies: the outgoing message, whose status shows whether the relay took it.
  message_id        uuid REFERENCES messages(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_messages_conv_idx ON conversation_messages (conversation_id, created_at);
CREATE INDEX conversation_messages_header_idx ON conversation_messages (header_message_id) WHERE header_message_id IS NOT NULL;

CREATE TABLE conversation_attachments (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_message_id uuid NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  filename                text NOT NULL,
  content_type            text NOT NULL,
  size                    integer NOT NULL,
  data                    bytea NOT NULL
);
CREATE INDEX conversation_attachments_msg_idx ON conversation_attachments (conversation_message_id);

-- Postfix: domains with a shared inbox receive mail too.
CREATE OR REPLACE VIEW mail_domains AS
  SELECT d.name AS domain FROM domains d
   WHERE d.verified_at IS NOT NULL
     AND (EXISTS (SELECT 1 FROM mailboxes m WHERE m.domain_id = d.id) OR EXISTS (SELECT 1 FROM mail_aliases a WHERE a.domain_id = d.id)
          OR EXISTS (SELECT 1 FROM shared_inboxes s WHERE s.domain_id = d.id));

-- Postfix: virtual_mailbox_maps (accept the address) and transport_maps (hand it to the API instead of Dovecot).
CREATE VIEW mail_shared_inboxes AS
  SELECT s.address::text AS address FROM shared_inboxes s JOIN domains d ON d.id = s.domain_id WHERE d.verified_at IS NOT NULL;
