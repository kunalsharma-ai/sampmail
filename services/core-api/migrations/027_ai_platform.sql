-- AI platform: a registry of SampMail's own model servers (chat, embedding, vision) with evaluation runs, knowledge
-- search by meaning, AI employees working in shared inboxes, and AI Studio apps built without code.

-- pgvector makes meaning search fast. Without it (it needs installing on the database server), SampMail compares
-- vectors with the plain SQL function below: correct, just slower for very large knowledge bases.
DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pgvector is not available; meaning search uses sm_dot()';
END $$;

-- Embeddings are stored normalised, so the dot product is the cosine similarity.
CREATE FUNCTION sm_dot(a real[], b real[]) RETURNS double precision
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$ SELECT sum(x * y) FROM unnest(a, b) AS t(x, y) $$;

CREATE TABLE ai_models (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('chat', 'embedding', 'vision')),
  base_url          text NOT NULL,
  served_model      text NOT NULL,
  api_key_enc       text,
  enabled           boolean NOT NULL DEFAULT true,
  is_default        boolean NOT NULL DEFAULT false,
  context_tokens    integer,
  notes             text NOT NULL DEFAULT '',
  last_check_at     timestamptz,
  last_check_ok     boolean,
  last_check_detail text,
  created_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ai_models_one_default ON ai_models (kind) WHERE is_default;

ALTER TABLE ai_requests ADD COLUMN model_id uuid REFERENCES ai_models(id) ON DELETE SET NULL;

CREATE TABLE kb_chunks (
  id           bigserial PRIMARY KEY,
  article_id   uuid NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  seq          integer NOT NULL,
  text         text NOT NULL,
  embedding    real[],
  embed_model  text,
  embedded_at  timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  next_try_at  timestamptz NOT NULL DEFAULT now(),
  error        text,
  UNIQUE (article_id, seq)
);
CREATE INDEX kb_chunks_org_idx ON kb_chunks (org_id, embed_model);
CREATE INDEX kb_chunks_due_idx ON kb_chunks (next_try_at);

CREATE TABLE ai_eval_suites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('chat', 'embedding')),
  description text NOT NULL DEFAULT '',
  cases       jsonb NOT NULL,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_eval_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id      uuid REFERENCES ai_models(id) ON DELETE SET NULL,
  model_label   text NOT NULL,
  model_kind    text NOT NULL,
  suite_name    text NOT NULL,
  cases         jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  next_case     integer NOT NULL DEFAULT 0,
  total         integer NOT NULL,
  passed        integer NOT NULL DEFAULT 0,
  failed        integer NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  error         text,
  started_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE INDEX ai_eval_runs_due_idx ON ai_eval_runs (created_at) WHERE status IN ('queued', 'running');

CREATE TABLE ai_eval_results (
  run_id            uuid NOT NULL REFERENCES ai_eval_runs(id) ON DELETE CASCADE,
  case_index        integer NOT NULL,
  name              text NOT NULL,
  output            text,
  passed            boolean NOT NULL,
  checks            jsonb NOT NULL DEFAULT '[]',
  ms                integer,
  prompt_tokens     integer,
  completion_tokens integer,
  error             text,
  PRIMARY KEY (run_id, case_index)
);

CREATE TABLE ai_employees (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name             text NOT NULL,
  job_title        text NOT NULL DEFAULT '',
  colour           text NOT NULL DEFAULT '#875CFF',
  instructions     text NOT NULL DEFAULT '',
  inbox_ids        uuid[] NOT NULL DEFAULT '{}',
  kb_tags          text[] NOT NULL DEFAULT '{}',
  language         text,
  mode             text NOT NULL DEFAULT 'suggest' CHECK (mode IN ('suggest', 'auto')),
  triage           boolean NOT NULL DEFAULT true,
  daily_auto_limit integer NOT NULL DEFAULT 50,
  model_id         uuid REFERENCES ai_models(id) ON DELETE SET NULL,
  enabled          boolean NOT NULL DEFAULT true,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_employees_org_idx ON ai_employees (org_id);

ALTER TABLE conversation_messages ADD COLUMN ai_employee_id uuid REFERENCES ai_employees(id) ON DELETE SET NULL;

CREATE TABLE ai_employee_jobs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  employee_id         uuid NOT NULL REFERENCES ai_employees(id) ON DELETE CASCADE,
  conversation_id     uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  inbound_message_id  uuid NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
  status              text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'drafted', 'sent', 'approved', 'discarded', 'failed', 'skipped')),
  attempts            integer NOT NULL DEFAULT 0,
  next_try_at         timestamptz NOT NULL DEFAULT now(),
  claimed_until       timestamptz,
  category            text,
  priority            text,
  sentiment           text,
  summary             text,
  draft               text,
  answered            boolean,
  sources             jsonb NOT NULL DEFAULT '[]',
  note                text,
  decided_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, inbound_message_id)
);
CREATE INDEX ai_employee_jobs_due_idx ON ai_employee_jobs (next_try_at) WHERE status = 'queued';
CREATE INDEX ai_employee_jobs_conv_idx ON ai_employee_jobs (conversation_id);
CREATE INDEX ai_employee_jobs_emp_idx ON ai_employee_jobs (employee_id, created_at DESC);

CREATE TABLE ai_apps (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name          text NOT NULL,
  slug          text NOT NULL,
  description   text NOT NULL DEFAULT '',
  colour        text NOT NULL DEFAULT '#315CF5',
  inputs        jsonb NOT NULL DEFAULT '[]',
  instructions  text NOT NULL,
  output        jsonb NOT NULL DEFAULT '{"type":"text","fields":[]}',
  use_knowledge boolean NOT NULL DEFAULT false,
  kb_tags       text[] NOT NULL DEFAULT '{}',
  model_id      uuid REFERENCES ai_models(id) ON DELETE SET NULL,
  temperature   real NOT NULL DEFAULT 0.3,
  version       integer NOT NULL DEFAULT 0,
  published     jsonb,
  published_at  timestamptz,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

CREATE TABLE ai_app_runs (
  id         bigserial PRIMARY KEY,
  app_id     uuid NOT NULL REFERENCES ai_apps(id) ON DELETE CASCADE,
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  version    integer NOT NULL,
  source     text NOT NULL CHECK (source IN ('studio', 'app', 'api')),
  ok         boolean NOT NULL,
  ms         integer NOT NULL,
  error      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_app_runs_app_idx ON ai_app_runs (app_id, created_at DESC);
