-- SampMail Core: identity, organisations, domains, audit.
-- One database per product (Core and Cloud never share a database).

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text NOT NULL,
  -- TOTP secret, encrypted with the server key (AES-256-GCM). NULL until MFA is set up.
  totp_secret_enc text,
  totp_enabled  boolean NOT NULL DEFAULT false,
  totp_last_step bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  disabled_at   timestamptz
);

-- Session tokens are random; only their SHA-256 hash is stored.
CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   bytea NOT NULL UNIQUE,
  -- 'mfa_pending' sessions can only call the MFA verify endpoint.
  state        text NOT NULL CHECK (state IN ('active', 'mfa_pending')),
  user_agent   text,
  ip           inet,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE organisations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  slug       text NOT NULL UNIQUE,
  require_mfa boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('owner', 'admin', 'billing', 'developer', 'member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE domains (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name               citext NOT NULL UNIQUE,
  verification_token text NOT NULL,
  dkim_selector      text NOT NULL,
  dkim_public_key    text NOT NULL,
  -- DKIM private key, encrypted with the server key. Never returned by the API.
  dkim_private_enc   text NOT NULL,
  verified_at        timestamptz,
  last_check         jsonb,
  last_checked_at    timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX domains_org_idx ON domains (org_id);

-- Append-only audit log. Each row stores the hash of the previous row in its organisation,
-- so any edit or deletion breaks the chain and is detectable.
CREATE TABLE audit_events (
  id         bigserial PRIMARY KEY,
  org_id     uuid,
  actor_id   uuid,
  action     text NOT NULL,
  target     text,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip         inet,
  at         timestamptz NOT NULL DEFAULT now(),
  prev_hash  bytea,
  hash       bytea NOT NULL
);
CREATE INDEX audit_org_idx ON audit_events (org_id, id);

CREATE FUNCTION audit_events_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_events_no_update BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_immutable();
