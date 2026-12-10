-- S/MIME: each mailbox's own certificate (private key encrypted with a key made from the mailbox password), and the
-- certificates of people who sent it validly signed mail, for encrypting replies to them.
CREATE TABLE mailbox_smime (
  mailbox_id      uuid PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE,
  cert_pem        text NOT NULL,
  chain_pem       text NOT NULL DEFAULT '',
  key_enc         text NOT NULL,
  key_salt        text NOT NULL,
  sign_default    boolean NOT NULL DEFAULT true,
  encrypt_default boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE smime_peer_certs (
  mailbox_id  uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  address     citext NOT NULL,
  cert_pem    text NOT NULL,
  not_after   timestamptz NOT NULL,
  seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mailbox_id, address)
);
