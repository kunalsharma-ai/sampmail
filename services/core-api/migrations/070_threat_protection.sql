-- Security differentiators, part 1: organisation encryption keys (SampMail-held or customer-held),
-- the identity firewall (lookalike senders), attachment inspection and the quarantine.

-- How an organisation's data keys are protected. provider 'sampmail': wrapped with the server key.
-- provider 'vault': wrapped by the customer's own HashiCorp Vault / OpenBao Transit key, which SampMail can only
-- use while the customer lets it (they can revoke the token or the key at any time).
CREATE TABLE org_key_settings (
  org_id        uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  provider      text NOT NULL DEFAULT 'sampmail' CHECK (provider IN ('sampmail', 'vault')),
  vault_url     text,
  vault_key     text,
  vault_namespace text,
  vault_token_enc text,
  last_ok_at    timestamptz,
  last_error    text,
  last_error_at timestamptz,
  updated_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (provider = 'sampmail' OR (vault_url IS NOT NULL AND vault_key IS NOT NULL AND vault_token_enc IS NOT NULL))
);

-- Data encryption keys, one row per version. New data uses the newest; older versions stay to read older data.
CREATE TABLE org_data_keys (
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  version    integer NOT NULL,
  provider   text NOT NULL CHECK (provider IN ('sampmail', 'vault')),
  wrapped    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, version)
);

CREATE TABLE threat_settings (
  org_id            uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  lookalike_action  text NOT NULL DEFAULT 'quarantine' CHECK (lookalike_action IN ('off', 'warn', 'quarantine')),
  impersonation_action text NOT NULL DEFAULT 'warn' CHECK (impersonation_action IN ('off', 'warn', 'quarantine')),
  attachment_action text NOT NULL DEFAULT 'quarantine' CHECK (attachment_action IN ('off', 'warn', 'quarantine')),
  -- People most often impersonated (directors, finance): [{ "name": "Kunal Sharma", "addresses": ["kunal@..."] }]
  vips              jsonb NOT NULL DEFAULT '[]',
  -- Partner domains to protect like the organisation's own (a client, a bank), and senders never to flag.
  protected_domains text[] NOT NULL DEFAULT '{}',
  trusted_senders   text[] NOT NULL DEFAULT '{}',
  quarantine_days   integer NOT NULL DEFAULT 30 CHECK (quarantine_days BETWEEN 1 AND 365),
  updated_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE threat_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mailbox_id   uuid REFERENCES mailboxes(id) ON DELETE SET NULL,
  recipient    citext NOT NULL,
  from_address text NOT NULL,
  from_name    text,
  subject      text NOT NULL DEFAULT '',
  message_id   text,
  kinds        text[] NOT NULL,
  action       text NOT NULL CHECK (action IN ('warn', 'quarantine')),
  score        integer NOT NULL,
  reasons      jsonb NOT NULL,
  quarantine_id uuid,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX threat_events_org_idx ON threat_events (org_id, created_at DESC);

CREATE TABLE quarantine (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mailbox_id   uuid REFERENCES mailboxes(id) ON DELETE CASCADE,
  recipient    citext NOT NULL,
  from_address text NOT NULL,
  subject      text NOT NULL DEFAULT '',
  reasons      jsonb NOT NULL,
  size         integer NOT NULL,
  -- The original message, encrypted with the organisation's data key (org_data_keys).
  content      bytea,
  status       text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'deleted', 'expired')),
  release_requested_at timestamptz,
  decided_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at   timestamptz,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quarantine_org_idx ON quarantine (org_id, status, created_at DESC);
CREATE INDEX quarantine_mailbox_idx ON quarantine (mailbox_id, created_at DESC);

-- Registered domains that look like the organisation's own (found by the lookalike watch).
CREATE TABLE lookalike_domains (
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  domain      citext NOT NULL,
  lookalike   citext NOT NULL,
  technique   text NOT NULL,
  has_mx      boolean NOT NULL DEFAULT false,
  addresses   text[] NOT NULL DEFAULT '{}',
  first_seen  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  dismissed   boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, lookalike)
);
CREATE TABLE lookalike_scans (
  org_id      uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  last_run_at timestamptz,
  checked     integer NOT NULL DEFAULT 0,
  claimed_until timestamptz
);
