-- MTA-STS (RFC 8461) per domain and TLS reports (RFC 8460) received for it.
ALTER TABLE domains
  ADD COLUMN mta_sts_mode text NOT NULL DEFAULT 'testing' CHECK (mta_sts_mode IN ('none', 'testing', 'enforce')),
  ADD COLUMN mta_sts_id text NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS'),
  ADD COLUMN mta_sts_max_age integer NOT NULL DEFAULT 604800 CHECK (mta_sts_max_age BETWEEN 86400 AND 31557600);

CREATE TABLE tls_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id uuid NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  reporter text NOT NULL,              -- organization-name, e.g. "Google Inc."
  report_id text NOT NULL,
  contact text,
  date_start timestamptz NOT NULL,
  date_end timestamptz NOT NULL,
  policy_type text NOT NULL,           -- sts | tlsa | no-policy-found
  mx_hosts text[] NOT NULL DEFAULT '{}',
  success_count bigint NOT NULL DEFAULT 0,
  failure_count bigint NOT NULL DEFAULT 0,
  failures jsonb NOT NULL DEFAULT '[]', -- failure-details, trimmed
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (domain_id, reporter, report_id, policy_type)
);
CREATE INDEX tls_reports_domain_idx ON tls_reports (domain_id, date_end DESC);
