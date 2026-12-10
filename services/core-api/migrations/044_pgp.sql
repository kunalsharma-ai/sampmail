-- OpenPGP (PGP/MIME): each mailbox's own key (private part sealed with a key made from the mailbox password), and other
-- people's public keys, learnt from Autocrypt headers or added by hand.
CREATE TABLE mailbox_pgp (
  mailbox_id      uuid PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE,
  public_armored  text NOT NULL,
  fingerprint     text NOT NULL,
  key_enc         text NOT NULL,
  key_salt        text NOT NULL,
  sign_default    boolean NOT NULL DEFAULT false,
  encrypt_default boolean NOT NULL DEFAULT false,
  autocrypt       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pgp_peer_keys (
  mailbox_id      uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  address         citext NOT NULL,
  public_armored  text NOT NULL,
  fingerprint     text NOT NULL,
  source          text NOT NULL CHECK (source IN ('autocrypt', 'manual')),
  seen_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mailbox_id, address)
);
