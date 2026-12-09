-- Mailboxes and aliases on an organisation's verified domains, plus read-only views that Postfix and Dovecot query
-- directly (see docs/infrastructure/mail-servers.md). Passwords are SHA512-CRYPT, which Dovecot verifies itself.

CREATE TABLE mailboxes (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  domain_id           uuid NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  local_part          citext NOT NULL,
  address             citext NOT NULL UNIQUE,
  name                text NOT NULL,
  password_hash       text NOT NULL,
  quota_mb            integer NOT NULL CHECK (quota_mb BETWEEN 100 AND 1048576),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  password_changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mailboxes_org_idx ON mailboxes (org_id, address);

CREATE TABLE mail_aliases (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  domain_id    uuid NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  address      citext NOT NULL UNIQUE,
  destinations citext[] NOT NULL CHECK (cardinality(destinations) BETWEEN 1 AND 50),
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Postfix: virtual_mailbox_domains. Verified domains that have at least one mailbox or alias.
CREATE VIEW mail_domains AS
  SELECT d.name AS domain FROM domains d
   WHERE d.verified_at IS NOT NULL
     AND (EXISTS (SELECT 1 FROM mailboxes m WHERE m.domain_id = d.id) OR EXISTS (SELECT 1 FROM mail_aliases a WHERE a.domain_id = d.id));

-- Dovecot passdb/userdb and Postfix virtual_mailbox_maps. Suspended mailboxes, and mailboxes on domains that lost
-- verification, can't sign in or receive mail.
CREATE VIEW mail_users AS
  SELECT m.address::text AS username, m.password_hash AS password,
         d.name::text AS domain, m.local_part::text AS local_part,
         d.name || '/' || m.local_part || '/' AS maildir,
         '*:storage=' || m.quota_mb || 'M' AS quota_rule
    FROM mailboxes m JOIN domains d ON d.id = m.domain_id
   WHERE m.status = 'active' AND d.verified_at IS NOT NULL;

-- Postfix virtual_alias_maps: address → comma-separated destinations.
CREATE VIEW mail_alias_map AS
  SELECT a.address::text AS address, array_to_string(a.destinations, ',') AS destinations
    FROM mail_aliases a JOIN domains d ON d.id = a.domain_id
   WHERE d.verified_at IS NOT NULL;

-- Postfix smtpd_sender_login_maps: which signed-in mailbox may send as which address (itself, and aliases that
-- deliver to it).
CREATE VIEW mail_sender_logins AS
  SELECT username AS address, username AS login FROM mail_users
  UNION ALL
  SELECT a.address::text, m.address::text
    FROM mail_aliases a JOIN mailboxes m ON m.address = ANY (a.destinations) AND m.status = 'active'
    JOIN domains d ON d.id = a.domain_id WHERE d.verified_at IS NOT NULL;
