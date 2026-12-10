-- IP pools: named groups of sending addresses on SampMail's mail servers. The API marks each message with its
-- pool (X-SampMail-Pool) and hands it to a deployed server that has an address in that pool; Postfix there sends
-- from that address. Pools without a server fall back to SMTP_RELAY_HOST.
CREATE TABLE ip_pools (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid REFERENCES organisations(id) ON DELETE CASCADE,   -- NULL: a platform pool everyone shares
  name        text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9-]{1,30}$'),
  purpose     text NOT NULL CHECK (purpose IN ('otp', 'transactional', 'marketing', 'dedicated')),
  description text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pool_ips (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id         uuid NOT NULL REFERENCES ip_pools(id) ON DELETE CASCADE,
  server_id       uuid NOT NULL REFERENCES mail_servers(id) ON DELETE CASCADE,
  ip              inet NOT NULL UNIQUE,
  ehlo            citext NOT NULL,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'listed')),
  listed_on       text[] NOT NULL DEFAULT '{}',
  note            text,
  deployed_at     timestamptz,          -- set when a deploy of its server included it: only then does mail use it
  last_checked_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pool_id, server_id)
);

ALTER TABLE mail_modules ADD COLUMN pool_id uuid REFERENCES ip_pools(id) ON DELETE SET NULL;
ALTER TABLE mail_servers ADD COLUMN relay_port integer NOT NULL DEFAULT 2525 CHECK (relay_port BETWEEN 1 AND 65535);
ALTER TABLE messages ADD COLUMN pool text, ADD COLUMN relayed_via uuid REFERENCES mail_servers(id) ON DELETE SET NULL;

-- Relays that didn't answer are skipped for a while (failover), shared by every API server.
CREATE TABLE relay_health (
  target      text PRIMARY KEY,        -- server id, or 'env' for SMTP_RELAY_HOST
  down_until  timestamptz,
  failures    integer NOT NULL DEFAULT 0,
  last_error  text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
