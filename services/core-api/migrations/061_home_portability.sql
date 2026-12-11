-- Portability centre: each full export of an organisation's data (the Setup Passport's backup step reads the latest).
CREATE TABLE org_exports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  tables      integer NOT NULL,
  rows        integer NOT NULL,
  bytes       bigint NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX org_exports_org_idx ON org_exports (org_id, created_at DESC);
