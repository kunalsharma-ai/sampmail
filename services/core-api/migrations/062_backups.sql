-- Security differentiators, part 2: mailbox backups (incremental, encrypted with the organisation's key, locked against
-- deletion for a while), restore by people and admins, and ransomware recovery (mass-change alerts, point-in-time restore).

CREATE TABLE backup_policies (
  org_id          uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT true,
  every_hours     integer NOT NULL DEFAULT 24 CHECK (every_hours BETWEEN 1 AND 168),
  keep_days       integer NOT NULL DEFAULT 30 CHECK (keep_days BETWEEN 1 AND 3650),
  -- Nobody, not even an owner, can delete a backup younger than this (protects against an attacker with admin access).
  immutable_days  integer NOT NULL DEFAULT 7 CHECK (immutable_days BETWEEN 0 AND 365),
  alert_delete_pct integer NOT NULL DEFAULT 30 CHECK (alert_delete_pct BETWEEN 5 AND 100),
  last_pruned_at  timestamptz,
  updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mailbox_snapshots (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mailbox_id    uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('scheduled', 'manual', 'self', 'before_restore')),
  status        text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  folders       integer NOT NULL DEFAULT 0,
  messages      integer NOT NULL DEFAULT 0,
  bytes         bigint NOT NULL DEFAULT 0,
  new_messages  integer NOT NULL DEFAULT 0,
  manifest      text,
  locked_until  timestamptz,
  error         text,
  changes       jsonb,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX mailbox_snapshots_mb_idx ON mailbox_snapshots (mailbox_id, started_at DESC);
CREATE INDEX mailbox_snapshots_org_idx ON mailbox_snapshots (org_id, started_at DESC);
CREATE UNIQUE INDEX mailbox_snapshots_one_running ON mailbox_snapshots (mailbox_id) WHERE status = 'running';

CREATE TABLE restore_jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mailbox_id   uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  snapshot_id  uuid NOT NULL REFERENCES mailbox_snapshots(id) ON DELETE CASCADE,
  target       text NOT NULL CHECK (target IN ('original', 'folder')),
  folders      text[],
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  restored     integer NOT NULL DEFAULT 0,
  skipped      integer NOT NULL DEFAULT 0,
  target_folder text,
  error        text,
  recovery_id  uuid,
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  by_owner     boolean NOT NULL DEFAULT false,
  claimed_until timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX restore_jobs_queue_idx ON restore_jobs (status, created_at);
CREATE INDEX restore_jobs_org_idx ON restore_jobs (org_id, created_at DESC);

-- Signs of ransomware or account takeover found when comparing a backup with the one before.
CREATE TABLE security_alerts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mailbox_id  uuid REFERENCES mailboxes(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('mass_deletion', 'mass_rewrite')),
  detail      jsonb NOT NULL,
  snapshot_id uuid REFERENCES mailbox_snapshots(id) ON DELETE SET NULL,
  good_snapshot_id uuid REFERENCES mailbox_snapshots(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  resolution  text
);
CREATE INDEX security_alerts_org_idx ON security_alerts (org_id, created_at DESC);
