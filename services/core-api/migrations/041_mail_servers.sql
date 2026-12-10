-- Mail servers SampMail provisions (master spec section 13): the server creation wizard's answers, the recommended
-- configuration (versioned, so a deploy can be rolled back), and every validation, deploy and health check run with
-- its full log. A server is only "deployed" after a deploy run succeeded and the checks that follow it passed.

CREATE TABLE mail_servers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL: one of SampMail's own servers (platform team). Otherwise an organisation's own server (customer VPS, on-premise).
  org_id           uuid REFERENCES organisations(id) ON DELETE CASCADE,
  name             text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('shared', 'dedicated', 'customer_vps', 'private', 'on_premise', 'hybrid', 'module')),
  hosting          text NOT NULL,
  region           text NOT NULL DEFAULT '',
  purpose          text NOT NULL CHECK (purpose IN ('mailboxes', 'transactional', 'marketing', 'all')),
  hostname         citext NOT NULL,
  ipv4             inet NOT NULL,
  ipv6             inet,
  ssh_port         int NOT NULL DEFAULT 22 CHECK (ssh_port BETWEEN 1 AND 65535),
  ssh_user         text NOT NULL CHECK (ssh_user ~ '^[a-z_][a-z0-9_-]{0,31}$'),
  ssh_public_key   text NOT NULL,
  ssh_private_enc  text NOT NULL,
  -- Pinned on the first successful contact; a different key later stops everything (possible interception).
  ssh_host_key     text,
  sizing           jsonb NOT NULL,
  domains          text[] NOT NULL DEFAULT '{}',
  security         jsonb NOT NULL,
  config           jsonb NOT NULL,
  config_version   int NOT NULL DEFAULT 1,
  deployed_version int,
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'validating', 'validated', 'invalid', 'deploying', 'deployed', 'failed', 'degraded')),
  last_validation  jsonb,
  validated_at     timestamptz,
  last_health      jsonb,
  last_health_at   timestamptz,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deployed_at      timestamptz,
  UNIQUE (hostname)
);
CREATE INDEX mail_servers_org ON mail_servers (org_id);

CREATE TABLE server_config_versions (
  server_id  uuid NOT NULL REFERENCES mail_servers(id) ON DELETE CASCADE,
  version    int NOT NULL,
  config     jsonb NOT NULL,
  note       text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, version)
);

CREATE TABLE server_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id      uuid NOT NULL REFERENCES mail_servers(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('validate', 'deploy', 'rollback', 'health')),
  status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  config_version int,
  checks         jsonb NOT NULL DEFAULT '[]',
  log            text NOT NULL DEFAULT '',
  -- A run whose API server died is noticed and closed as failed.
  heartbeat_at   timestamptz NOT NULL DEFAULT now(),
  started_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz
);
CREATE INDEX server_runs_server ON server_runs (server_id, started_at DESC);
-- One deploy at a time per server.
CREATE UNIQUE INDEX server_runs_one_deploy ON server_runs (server_id) WHERE status = 'running' AND kind IN ('deploy', 'rollback');
