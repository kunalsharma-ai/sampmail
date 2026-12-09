-- AI Centre on SampMail's own models. Requests are counted per organisation (for the monthly allowance and the usage
-- view) without keeping what was asked or answered. The knowledge base is searched with PostgreSQL full-text search,
-- so it works without a GPU; only writing needs the model server.

ALTER TABLE organisations ADD COLUMN ai_enabled boolean NOT NULL DEFAULT true;

CREATE TABLE ai_requests (
  id                bigserial PRIMARY KEY,
  org_id            uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id           uuid REFERENCES users(id) ON DELETE SET NULL,
  task              text NOT NULL,
  model             text NOT NULL,
  prompt_tokens     integer,
  completion_tokens integer,
  ms                integer NOT NULL,
  ok                boolean NOT NULL,
  error             text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_requests_org_idx ON ai_requests (org_id, created_at);

CREATE TABLE kb_articles (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  title      text NOT NULL,
  body       text NOT NULL,
  tags       text[] NOT NULL DEFAULT '{}',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  search     tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', body), 'B')) STORED
);
CREATE INDEX kb_articles_search_idx ON kb_articles USING gin (search);
CREATE INDEX kb_articles_org_idx ON kb_articles (org_id, updated_at DESC);
