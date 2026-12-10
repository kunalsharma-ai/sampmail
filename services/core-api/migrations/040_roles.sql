-- Roles from section 28 of the master spec: more built-in organisation roles, custom roles per organisation,
-- permissions limited to particular modules, domains, mailboxes, campaigns, workflows, servers, apps or AI agents,
-- and roles for SampMail's own platform team.

ALTER TABLE memberships DROP CONSTRAINT IF EXISTS memberships_role_check;
ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_role_check;
ALTER TABLE scim_users DROP CONSTRAINT IF EXISTS scim_users_role_check;

-- Roles an organisation defines itself: a name and a set of permissions.
CREATE TABLE org_roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name        citext NOT NULL,
  description text NOT NULL DEFAULT '',
  permissions text[] NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);

ALTER TABLE memberships ADD COLUMN custom_role_id uuid REFERENCES org_roles(id) ON DELETE RESTRICT;
ALTER TABLE invitations ADD COLUMN custom_role_id uuid REFERENCES org_roles(id) ON DELETE CASCADE;
ALTER TABLE scim_users ADD COLUMN custom_role_id uuid REFERENCES org_roles(id) ON DELETE SET NULL;

ALTER TABLE memberships ADD CONSTRAINT memberships_role_check CHECK (role IN ('owner', 'admin', 'billing', 'developer', 'member',
  'module_admin', 'domain_admin', 'mailbox_admin', 'campaign_manager', 'ai_admin', 'security_admin', 'compliance_officer',
  'support_executive', 'infrastructure_admin', 'reseller_admin', 'custom'));
ALTER TABLE memberships ADD CONSTRAINT memberships_custom_role CHECK ((role = 'custom') = (custom_role_id IS NOT NULL));
ALTER TABLE invitations ADD CONSTRAINT invitations_role_check CHECK (role IN ('owner', 'admin', 'billing', 'developer', 'member',
  'module_admin', 'domain_admin', 'mailbox_admin', 'campaign_manager', 'ai_admin', 'security_admin', 'compliance_officer',
  'support_executive', 'infrastructure_admin', 'reseller_admin', 'custom'));
ALTER TABLE invitations ADD CONSTRAINT invitations_custom_role CHECK ((role = 'custom') = (custom_role_id IS NOT NULL));
ALTER TABLE scim_users ADD CONSTRAINT scim_users_role_check CHECK (role IN ('owner', 'admin', 'billing', 'developer', 'member',
  'module_admin', 'domain_admin', 'mailbox_admin', 'campaign_manager', 'ai_admin', 'security_admin', 'compliance_officer',
  'support_executive', 'infrastructure_admin', 'reseller_admin', 'custom'));

-- A member limited to particular things: once someone has any scope of a type, permissions about that type of thing
-- apply only to the ones listed (a Module Admin for the MFR module only, a Mailbox Admin for two mailboxes, ...).
CREATE TABLE membership_scopes (
  org_id     uuid NOT NULL,
  user_id    uuid NOT NULL,
  scope_type text NOT NULL CHECK (scope_type IN ('module', 'domain', 'mailbox', 'campaign', 'workflow', 'server', 'app', 'agent')),
  scope_id   uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id, scope_type, scope_id),
  FOREIGN KEY (org_id, user_id) REFERENCES memberships(org_id, user_id) ON DELETE CASCADE
);

-- SampMail's own platform team beyond the bootstrap super admins in PLATFORM_ADMIN_EMAILS.
CREATE TABLE platform_staff (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('super_admin', 'infrastructure_admin', 'finance_admin', 'support_executive', 'security_admin', 'compliance_officer')),
  added_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
