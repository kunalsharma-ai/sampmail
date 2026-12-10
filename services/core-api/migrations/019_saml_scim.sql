-- SAML 2.0 as a second way for an organisation's single sign-on to talk to its identity provider (next to OpenID
-- Connect), and SCIM 2.0 so the provider can create, update and switch off people and groups on its own.

-- One connection per organisation, speaking either protocol. The OpenID Connect fields stay when an organisation
-- switches to SAML (and back), so nobody has to paste the client secret again.
ALTER TABLE sso_connections ADD COLUMN protocol text NOT NULL DEFAULT 'oidc' CHECK (protocol IN ('oidc', 'saml'));
ALTER TABLE sso_connections ALTER COLUMN issuer DROP NOT NULL;
ALTER TABLE sso_connections ALTER COLUMN client_id DROP NOT NULL;
ALTER TABLE sso_connections ALTER COLUMN client_secret_enc DROP NOT NULL;
-- The provider's entity ID (checked against every assertion's Issuer), its sign-in address (HTTP-Redirect binding),
-- its signing certificates (PEM; more than one while it rolls over to a new one), and where its metadata came from.
ALTER TABLE sso_connections ADD COLUMN saml_entity_id text;
ALTER TABLE sso_connections ADD COLUMN saml_sso_url text;
ALTER TABLE sso_connections ADD COLUMN saml_certs text[];
ALTER TABLE sso_connections ADD COLUMN saml_metadata_url text;
ALTER TABLE sso_connections ADD CONSTRAINT sso_connections_complete CHECK (
  (protocol = 'oidc' AND issuer IS NOT NULL AND client_id IS NOT NULL AND client_secret_enc IS NOT NULL) OR
  (protocol = 'saml' AND saml_entity_id IS NOT NULL AND saml_sso_url IS NOT NULL AND cardinality(saml_certs) > 0));

-- A SAML sign-in on its way through the provider. The id is the AuthnRequest's ID: the provider's answer must name it
-- (InResponseTo), and it can be used once. Unsolicited (IdP-initiated) answers are refused.
CREATE TABLE saml_requests (
  request_id text PRIMARY KEY,
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  web_origin text NOT NULL,
  login_hint citext,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

-- Assertion IDs already used, until the assertion itself expires, so the same signed assertion can't be used twice.
CREATE TABLE saml_seen_assertions (
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  assertion_id text NOT NULL,
  expires_at   timestamptz NOT NULL,
  PRIMARY KEY (org_id, assertion_id)
);
CREATE INDEX saml_seen_assertions_expiry ON saml_seen_assertions (expires_at);

-- SCIM: bearer tokens the identity provider uses (stored hashed; shown once), per organisation.
CREATE TABLE scim_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name         text NOT NULL,
  token_hash   bytea NOT NULL UNIQUE,
  prefix       text NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX scim_tokens_org ON scim_tokens (org_id);

-- Per organisation: the role people get when the provider adds them and none of their groups says otherwise.
CREATE TABLE scim_settings (
  org_id       uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  default_role text NOT NULL DEFAULT 'member' CHECK (default_role IN ('member', 'developer', 'billing')),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- People the provider manages in an organisation. Switched off (active = false): their membership is taken away and
-- remembered here (role), their sessions end and their mailbox here is suspended, until the provider switches them on.
CREATE TABLE scim_users (
  org_id            uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  external_id       text,
  active            boolean NOT NULL DEFAULT true,
  role              text NOT NULL CHECK (role IN ('admin', 'developer', 'billing', 'member', 'owner')),
  -- Their role came from a group's role, so it goes back to the default role when they leave every such group.
  role_from_group   boolean NOT NULL DEFAULT false,
  mailbox_suspended boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

-- Groups pushed by the provider. A group can carry a SampMail role (never owner): members get the strongest one.
CREATE TABLE scim_groups (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  display_name citext NOT NULL,
  external_id  text,
  role         text CHECK (role IN ('admin', 'developer', 'billing', 'member')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, display_name)
);
CREATE TABLE scim_group_members (
  group_id uuid NOT NULL REFERENCES scim_groups(id) ON DELETE CASCADE,
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);
