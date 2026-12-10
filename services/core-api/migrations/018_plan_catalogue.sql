-- Super admin controls: plans can be added, retired and given any mix of features, and every feature can be switched
-- off for the whole platform.

-- Retired plans stay with the customers already on them but can't be chosen any more.
ALTER TABLE plans ADD COLUMN active boolean NOT NULL DEFAULT true, ADD COLUMN description text;

-- Four more features a plan can include or leave out. Existing plans keep everything they could already use.
UPDATE plans SET features = '{"templates": true, "deliveryReports": true, "ai": true, "sso": true}'::jsonb || features;

-- Platform-wide switches. No row means on; turning a feature off stops it for every organisation at once.
CREATE TABLE platform_features (
  key        text PRIMARY KEY,
  enabled    boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);
