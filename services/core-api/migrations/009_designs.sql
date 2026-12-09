-- Template Studio: block-built email designs with a full version history.

CREATE TABLE design_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('marketing', 'transactional')),
  -- {subject, preheader, blocks[]} as packages/email-builder defines them.
  doc         jsonb NOT NULL,
  sample      jsonb NOT NULL DEFAULT '{}',
  version     integer NOT NULL DEFAULT 1,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX design_templates_name_idx ON design_templates (org_id, lower(name));

CREATE TABLE design_template_versions (
  template_id uuid NOT NULL REFERENCES design_templates(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  name        text NOT NULL,
  kind        text NOT NULL,
  doc         jsonb NOT NULL,
  sample      jsonb NOT NULL,
  note        text,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (template_id, version)
);
