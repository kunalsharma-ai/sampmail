-- Per-mailbox webmail settings: signature, mail rules and the automatic reply. Rules and the automatic reply are
-- kept here as data and written to the mail server as one Sieve script (over ManageSieve) whenever they change.
CREATE TABLE mailbox_settings (
  mailbox_id        uuid PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE,
  signature         text NOT NULL DEFAULT '' CHECK (length(signature) <= 5000),
  signature_new     boolean NOT NULL DEFAULT true,
  signature_replies boolean NOT NULL DEFAULT true,
  rules             jsonb NOT NULL DEFAULT '[]',
  vacation          jsonb,
  sieve_saved_at    timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
