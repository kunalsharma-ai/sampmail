-- Passkeys (WebAuthn): sign in with the device's screen lock or a security key instead of a password, or use one in
-- place of the authenticator code. Passkeys resist phishing, so a passkey sign-in counts as two-step sign-in.

CREATE TABLE passkeys (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id  text NOT NULL UNIQUE,
  public_key     bytea NOT NULL,
  counter        bigint NOT NULL DEFAULT 0,
  transports     text[] NOT NULL DEFAULT '{}',
  -- The web address (relying party) it was made for; a passkey only works there.
  rp_id          text NOT NULL,
  name           text NOT NULL,
  device_type    text,
  backed_up      boolean,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz
);
CREATE INDEX passkeys_user_idx ON passkeys (user_id);

-- One-time challenges, valid for 5 minutes.
CREATE TABLE webauthn_challenges (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid REFERENCES users(id) ON DELETE CASCADE,
  purpose    text NOT NULL CHECK (purpose IN ('register', 'signin', 'mfa')),
  challenge  text NOT NULL,
  rp_id      text NOT NULL,
  origin     text NOT NULL,
  expires_at timestamptz NOT NULL
);

-- How a session was signed in; passkey sessions count as two-step sign-in.
ALTER TABLE sessions ADD COLUMN auth_method text NOT NULL DEFAULT 'password' CHECK (auth_method IN ('password', 'passkey', 'sso'));
