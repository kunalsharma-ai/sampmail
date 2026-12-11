-- Marketplace: SampMail's own catalogue lives in code; organisations can publish their own designs, automation
-- recipes and AI apps here for others, after the platform team approves them.
CREATE TABLE marketplace_listings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL CHECK (kind IN ('design', 'automation', 'ai_app')),
  title            text NOT NULL,
  summary          text NOT NULL,
  category         text NOT NULL,
  payload          jsonb NOT NULL,
  publisher_org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  publisher_name   text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  reject_reason    text,
  decided_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at       timestamptz,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX marketplace_listings_status ON marketplace_listings (status, created_at DESC);

-- listing: a built-in id like "design:welcome" or a community listing's uuid.
CREATE TABLE marketplace_installs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing      text NOT NULL,
  org_id       uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  installed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  target_id    text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX marketplace_installs_listing ON marketplace_installs (listing);
CREATE INDEX marketplace_installs_org ON marketplace_installs (org_id, created_at DESC);

CREATE TABLE marketplace_reviews (
  listing    text NOT NULL,
  org_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating     int NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body       text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (listing, user_id)
);
