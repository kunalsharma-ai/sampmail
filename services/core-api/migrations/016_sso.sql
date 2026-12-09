-- Single sign-on (OpenID Connect) per organisation. People whose email is on one of the organisation's verified domains
-- sign in through the organisation's identity provider (Microsoft Entra ID, Google Workspace, Okta, Keycloak…).
CREATE TABLE sso_connections (
  org_id            uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  issuer            text NOT NULL,
  client_id         text NOT NULL,
  -- Encrypted with the server key, bound to the organisation. Never returned by the API.
  client_secret_enc text NOT NULL,
  domains           citext[] NOT NULL,
  enabled           boolean NOT NULL DEFAULT false,
  -- Password and passkey sign-in refused for these domains (owners keep password sign-in, in case the provider is down).
  enforce           boolean NOT NULL DEFAULT false,
  -- The organisation says its provider asks for a second step, so SSO sessions count as MFA in this organisation.
  idp_mfa           boolean NOT NULL DEFAULT false,
  -- New people from these domains join the organisation with this role on their first SSO sign-in. Null: invitation needed.
  join_role         text CHECK (join_role IN ('member', 'developer', 'billing')),
  last_tested_at    timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- One sign-in on its way through the provider: state (hashed), nonce and PKCE verifier, for 10 minutes.
CREATE TABLE sso_logins (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash        text NOT NULL UNIQUE,
  org_id            uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  nonce             text NOT NULL,
  code_verifier_enc text NOT NULL,
  web_origin        text NOT NULL,
  login_hint        citext,
  expires_at        timestamptz NOT NULL
);

-- After the provider: a one-time code the web app swaps for a session, so session tokens never appear in addresses.
CREATE TABLE sso_handoffs (
  code_hash  text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mfa        boolean NOT NULL,
  expires_at timestamptz NOT NULL
);

-- For SSO sessions: the organisation whose provider signed the person in, and whether it vouched for a second step.
ALTER TABLE sessions ADD COLUMN sso_org_id uuid REFERENCES organisations(id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN sso_mfa boolean NOT NULL DEFAULT false;
