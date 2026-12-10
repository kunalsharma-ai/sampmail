-- Infrastructure: cloud accounts and the machines SampMail creates in them (multi-cloud management), auto-scaling
-- policies and their actions, self-healing actions.

CREATE TABLE cloud_accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  provider    text NOT NULL CHECK (provider IN ('hetzner', 'digitalocean', 'vultr')),
  -- API token, encrypted with the server key. Never returned by the API.
  token_enc   text NOT NULL,
  -- Provider API base URL; only set for tests or a provider-compatible private cloud.
  api_url     text,
  default_region text NOT NULL,
  default_size   text NOT NULL,
  image       text NOT NULL,
  -- Whether the provider has lifted its outgoing port 25 block for this account (most block it on new accounts).
  port25_open boolean NOT NULL DEFAULT false,
  last_ok_at  timestamptz,
  last_error  text,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name)
);

-- A machine created in a cloud account, from request until it is a registered SampMail server (and until removed).
CREATE TABLE cloud_machines (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES cloud_accounts(id) ON DELETE RESTRICT,
  provider_id     text,
  name            text NOT NULL,
  hostname        citext NOT NULL,
  region          text NOT NULL,
  size            text NOT NULL,
  purpose         text NOT NULL CHECK (purpose IN ('mailboxes', 'transactional', 'marketing', 'all')),
  emails_per_day  integer NOT NULL,
  pool_id         uuid REFERENCES ip_pools(id) ON DELETE SET NULL,
  ssh_public_key  text NOT NULL,
  ssh_private_enc text NOT NULL,
  -- creating: asked the provider; booting: it exists, waiting for an address; registered: a SampMail server now;
  -- failed: the provider refused or it never came up; removing / removed: deleted at the provider.
  status          text NOT NULL DEFAULT 'creating' CHECK (status IN ('creating', 'booting', 'registered', 'failed', 'removing', 'removed')),
  ipv4            inet,
  ipv6            inet,
  server_id       uuid REFERENCES mail_servers(id) ON DELETE SET NULL,
  policy_id       uuid,
  -- Deploy without a person once its DNS is right (auto-scaling), or leave checks and deploy to the platform team.
  auto_deploy     boolean NOT NULL DEFAULT false,
  log             text NOT NULL DEFAULT '',
  error           text,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cloud_machines_status ON cloud_machines (status);

-- Auto-scaling: keep enough sending capacity for a pool (or all sending servers).
CREATE TABLE scaling_policies (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL UNIQUE,
  purpose          text NOT NULL CHECK (purpose IN ('transactional', 'marketing', 'all')),
  pool_id          uuid REFERENCES ip_pools(id) ON DELETE CASCADE,
  account_id       uuid NOT NULL REFERENCES cloud_accounts(id) ON DELETE RESTRICT,
  region           text,
  size             text,
  hostname_pattern text NOT NULL CHECK (hostname_pattern LIKE '%{n}%'),
  emails_per_day   integer NOT NULL CHECK (emails_per_day > 0),   -- capacity each new server is planned for
  min_servers      integer NOT NULL DEFAULT 1 CHECK (min_servers >= 0),
  max_servers      integer NOT NULL CHECK (max_servers >= 1),
  scale_up_pct     integer NOT NULL DEFAULT 75 CHECK (scale_up_pct BETWEEN 10 AND 100),
  scale_down_pct   integer NOT NULL DEFAULT 25 CHECK (scale_down_pct BETWEEN 0 AND 90),
  backlog_minutes  integer NOT NULL DEFAULT 10 CHECK (backlog_minutes BETWEEN 1 AND 1440),
  cooldown_minutes integer NOT NULL DEFAULT 30 CHECK (cooldown_minutes BETWEEN 5 AND 1440),
  -- recommend: record what should happen for a person to approve; automatic: do it.
  mode             text NOT NULL DEFAULT 'recommend' CHECK (mode IN ('recommend', 'automatic')),
  enabled          boolean NOT NULL DEFAULT true,
  last_eval        jsonb,
  last_eval_at     timestamptz,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (max_servers >= min_servers), CHECK (scale_down_pct < scale_up_pct)
);
ALTER TABLE cloud_machines ADD CONSTRAINT cloud_machines_policy FOREIGN KEY (policy_id) REFERENCES scaling_policies(id) ON DELETE SET NULL;

CREATE TABLE scaling_actions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id   uuid NOT NULL REFERENCES scaling_policies(id) ON DELETE CASCADE,
  direction   text NOT NULL CHECK (direction IN ('up', 'down')),
  -- proposed: waiting for a person (recommend mode); approved/running: being carried out; done; dismissed; failed.
  status      text NOT NULL CHECK (status IN ('proposed', 'running', 'done', 'dismissed', 'failed')),
  reason      text NOT NULL,
  metrics     jsonb NOT NULL,
  machine_id  uuid REFERENCES cloud_machines(id) ON DELETE SET NULL,
  server_id   uuid REFERENCES mail_servers(id) ON DELETE SET NULL,
  detail      text,
  decided_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scaling_actions_policy ON scaling_actions (policy_id, created_at DESC);

-- Self-healing.
ALTER TABLE mail_servers ADD COLUMN auto_heal boolean NOT NULL DEFAULT true;
ALTER TABLE mail_servers ADD COLUMN healed_through timestamptz;
ALTER TABLE mail_servers ADD COLUMN cloud_machine_id uuid REFERENCES cloud_machines(id) ON DELETE SET NULL;
-- Draining: no new mail is routed to it (scale-down), it finishes what it has.
ALTER TABLE mail_servers ADD COLUMN draining_since timestamptz;

CREATE TABLE healing_actions (
  id          bigserial PRIMARY KEY,
  server_id   uuid NOT NULL REFERENCES mail_servers(id) ON DELETE CASCADE,
  problem     text NOT NULL,
  action      text NOT NULL,
  -- done: it worked (the next check passed); failed: it ran but the problem is still there; escalated: too many tries,
  -- a person must look; isolated: traffic moved off the server; restored: traffic back after it recovered.
  outcome     text NOT NULL CHECK (outcome IN ('done', 'failed', 'escalated', 'isolated', 'restored', 'skipped')),
  output      text NOT NULL DEFAULT '',
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX healing_actions_server ON healing_actions (server_id, at DESC);

-- Pool addresses self-healing took out of use, so it only puts back what it paused itself.
ALTER TABLE pool_ips ADD COLUMN paused_by_healing boolean NOT NULL DEFAULT false;
