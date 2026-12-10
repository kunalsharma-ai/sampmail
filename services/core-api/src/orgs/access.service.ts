import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import type { AuthUser } from "../common/auth.js";

/**
 * Permissions inside an organisation. Every check in the API asks for one of these; roles are only bundles of them.
 * Section 28 of the master spec: built-in roles, custom roles, and permissions limited to particular things.
 */
export const PERMISSIONS = {
  "org.view": "See the organisation and its work",
  "org.settings": "Rename the organisation",
  "members.manage": "Invite, remove and change the roles of people; define custom roles",
  "security.manage": "Single sign-on, provisioning (SCIM) and the two-step sign-in rule",
  "audit.read": "Read the audit log",
  "domains.manage": "Connect domains and check their DNS",
  "domains.delete": "Remove domains",
  "modules.manage": "Sending modules, API keys, app templates and webhooks",
  "suppressions.remove": "Take addresses off the suppression list",
  "mailboxes.manage": "Create, suspend and delete mailboxes and aliases",
  "inboxes.manage": "Create shared inboxes and choose who answers them",
  "inbox.work": "Answer shared inbox conversations",
  "campaigns.manage": "Contact lists and campaigns",
  "automation.manage": "Automations",
  "templates.manage": "Template Studio designs",
  "ai.use": "Writing help and suggested replies",
  "ai.manage": "Turn AI on or off and see its usage",
  "knowledge.manage": "Write and remove knowledge base articles",
  "billing.manage": "Plan, billing details and invoices",
  "reseller.manage": "Reseller programme, clients and branding",
  "servers.manage": "The organisation's own mail servers and IP pools",
  "compliance.manage": "Retention rules, legal holds and eDiscovery search across everyone's mail",
  "data.export": "Download a full copy of the organisation's data (portability and backup)",
        "threats.manage": "Threat protection: lookalike and impersonation rules, attachment checks, the quarantine and releasing held mail",
        "backups.manage": "Mailbox backups: schedule, restore, ransomware recovery and its alerts",
} as const;
export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

/** Built-in organisation roles. "custom" means the member has one of the organisation's own roles. */
export type Role = "owner" | "admin" | "billing" | "developer" | "member" | "module_admin" | "domain_admin" | "mailbox_admin" | "campaign_manager"
  | "ai_admin" | "security_admin" | "compliance_officer" | "support_executive" | "infrastructure_admin" | "reseller_admin" | "custom";

const WORK: Permission[] = ["org.view", "campaigns.manage", "automation.manage", "templates.manage", "inbox.work", "ai.use", "knowledge.manage"];

export const BUILT_IN_ROLES: Record<Exclude<Role, "custom">, { label: string; description: string; permissions: Permission[] }> = {
  owner: { label: "Owner", description: "Everything, including other owners", permissions: ALL_PERMISSIONS },
  admin: { label: "Organisation Admin", description: "Everything except changing owners", permissions: ALL_PERMISSIONS },
  billing: { label: "Finance Admin", description: "Plan, billing details and invoices", permissions: ["org.view", "billing.manage", "audit.read"] },
  developer: { label: "Developer", description: "Domains, sending modules, API keys, templates", permissions: [...WORK, "domains.manage", "modules.manage"] },
  member: { label: "Employee", description: "Their own mail, campaigns and shared inboxes", permissions: WORK },
  module_admin: { label: "Module Admin", description: "Sending modules, their keys, templates and suppressions", permissions: ["org.view", "modules.manage", "suppressions.remove", "templates.manage", "ai.use"] },
  domain_admin: { label: "Domain Admin", description: "Connect, check and remove domains", permissions: ["org.view", "domains.manage", "domains.delete"] },
  mailbox_admin: { label: "Mailbox Admin", description: "Mailboxes, aliases and shared inboxes", permissions: ["org.view", "mailboxes.manage", "inboxes.manage", "inbox.work", "backups.manage"] },
  campaign_manager: { label: "Campaign Manager", description: "Lists, campaigns, automations and templates", permissions: ["org.view", "campaigns.manage", "automation.manage", "templates.manage", "ai.use"] },
  ai_admin: { label: "AI Administrator", description: "AI settings, knowledge base and usage", permissions: ["org.view", "ai.manage", "ai.use", "knowledge.manage"] },
  security_admin: { label: "Security Administrator", description: "Single sign-on, provisioning, MFA rule and the audit log", permissions: ["org.view", "security.manage", "audit.read"] },
  compliance_officer: { label: "Compliance Officer", description: "Audit log, retention, legal holds, eDiscovery and data exports", permissions: ["org.view", "audit.read", "compliance.manage", "data.export"] },
        MFA rule, audit log, threat protection and the quarantine", "threats.manage"] },
        legal holds and eDiscovery", "compliance.manage"] },
        "threats.manage", "backups.manage"] },
  support_executive: { label: "Support Executive", description: "Answers shared inboxes", permissions: ["org.view", "inbox.work", "ai.use"] },
  infrastructure_admin: { label: "Infrastructure Admin", description: "Own mail servers, IP pools and domains", permissions: ["org.view", "servers.manage", "domains.manage"] },
  reseller_admin: { label: "Reseller Admin", description: "Reseller clients and branding; admin in client organisations", permissions: ["org.view", "reseller.manage", "billing.manage"] },
};
export const ROLES = [...Object.keys(BUILT_IN_ROLES), "custom"] as Role[];

/** Who can do what inside an organisation. Kept as named checks so each call site says what it guards. */
export const CAN = {
  view: "org.view",
  manageMembers: "members.manage",
  manageSettings: "org.settings",
  manageSecurity: "security.manage",
  manageDomains: "domains.manage",
  deleteDomains: "domains.delete",
  readAudit: "audit.read",
  manageModules: "modules.manage",
  removeSuppressions: "suppressions.remove",
  manageMail: "mailboxes.manage",
  manageInboxes: "inboxes.manage",
  workInbox: "inbox.work",
  manageCampaigns: "campaigns.manage",
  manageAutomation: "automation.manage",
  manageTemplates: "templates.manage",
  useAi: "ai.use",
  manageAi: "ai.manage",
  manageKnowledge: "knowledge.manage",
  manageBilling: "billing.manage",
  manageReseller: "reseller.manage",
  manageServers: "servers.manage",
  manageCompliance: "compliance.manage",
  exportData: "data.export",
        manageThreats: "threats.manage",
        manageBackups: "backups.manage",
} as const satisfies Record<string, Permission>;

export type ScopeType = "module" | "domain" | "mailbox" | "campaign" | "workflow" | "server" | "app" | "agent";
export const SCOPE_TYPES: ScopeType[] = ["module", "domain", "mailbox", "campaign", "workflow", "server", "app", "agent"];

export interface Membership { role: Role; customRoleId: string | null; customRoleName: string | null; permissions: Permission[]; scopes: Partial<Record<ScopeType, string[]>> }

export function permissionsOf(role: Role, custom: string[] | null): Permission[] {
  if (role === "custom") return [...new Set(["org.view", ...(custom ?? [])])].filter((p): p is Permission => p in PERMISSIONS);
  return BUILT_IN_ROLES[role]?.permissions ?? [];
}

/** SQL condition: membership row `alias` has a role with this permission. Parameters: built-in roles, then the permission. */
export function rolesWith(permission: Permission): string[] {
  return Object.entries(BUILT_IN_ROLES).filter(([, r]) => r.permissions.includes(permission)).map(([id]) => id);
}

export function roleLabel(role: Role, customName?: string | null) {
  return role === "custom" ? (customName ?? "Custom role") : BUILT_IN_ROLES[role]?.label ?? role;
}

@Injectable()
export class AccessService {
  constructor(private db: Db) {}

  /** The caller's membership with its permissions and scopes, or null when they aren't a member. */
  async membership(userId: string, orgId: string): Promise<(Membership & { requireMfa: boolean }) | null> {
    const m = await this.db.one(
      `SELECT m.role, m.custom_role_id, r.name AS custom_name, r.permissions AS custom_permissions, o.require_mfa,
              (SELECT json_object_agg(t, ids) FROM (SELECT scope_type AS t, array_agg(scope_id) AS ids FROM membership_scopes s
                 WHERE s.org_id = m.org_id AND s.user_id = m.user_id GROUP BY scope_type) x) AS scopes
         FROM memberships m JOIN organisations o ON o.id = m.org_id LEFT JOIN org_roles r ON r.id = m.custom_role_id
        WHERE m.org_id = $1 AND m.user_id = $2`, [orgId, userId])
      // A reseller's owners, admins and reseller admins look after its clients' organisations as admins.
      ?? await this.db.one(
        `SELECT 'admin' AS role, NULL AS custom_role_id, NULL AS custom_name, NULL AS custom_permissions, o.require_mfa, NULL AS scopes
           FROM organisations o JOIN resellers r ON r.org_id = o.reseller_org_id
           JOIN memberships rm ON rm.org_id = o.reseller_org_id AND rm.user_id = $2 AND rm.role IN ('owner', 'admin', 'reseller_admin') WHERE o.id = $1`, [orgId, userId]);
    if (!m) return null;
    return { role: m.role, customRoleId: m.custom_role_id, customRoleName: m.custom_name, permissions: permissionsOf(m.role, m.custom_permissions), scopes: m.scopes ?? {}, requireMfa: m.require_mfa };
  }

  /**
   * Returns the caller's role, or throws. Non-members get 404 so organisation ids can't be probed.
   * Organisations that require MFA refuse members who haven't turned it on.
   */
  async require(user: AuthUser, orgId: string, permission: Permission): Promise<Role> {
    return (await this.check(user, orgId, permission)).role;
  }

  /**
   * Like require, for one particular thing: a member limited to some modules (or domains, mailboxes, ...) can only act
   * on those. Members without scopes of that type aren't limited.
   */
  async requireOn(user: AuthUser, orgId: string, permission: Permission, scope: { type: ScopeType; id: string }): Promise<Role> {
    const m = await this.check(user, orgId, permission);
    const allowed = m.scopes[scope.type];
    if (allowed && !allowed.includes(scope.id)) throw new ForbiddenException({ error: "forbidden", message: `Your access is limited to particular ${scope.type}s, and this isn't one of them.` });
    return m.role;
  }

  /** Ids the caller is limited to for a type of thing, or null when they aren't limited. */
  async scopeOf(user: AuthUser, orgId: string, type: ScopeType): Promise<string[] | null> {
    const m = await this.membership(user.id, orgId);
    return m?.scopes[type] ?? null;
  }

  /** Checks a role choice: a custom role must be one of this organisation's, and only owners hand out permissions they lack. */
  async checkRoleChoice(user: AuthUser, orgId: string, role: Role, customRoleId: string | null | undefined) {
    if (role !== "custom") return null;
    if (!customRoleId) throw new BadRequestException({ error: "invalid_request", message: "Choose which custom role.", fields: [{ field: "customRoleId", problem: "Required for a custom role." }] });
    const r = (await this.db.query("SELECT id, permissions FROM org_roles WHERE id = $1 AND org_id = $2", [customRoleId, orgId])).rows[0];
    if (!r) throw new BadRequestException({ error: "invalid_request", message: "That custom role doesn't exist in this organisation." });
    const me = await this.membership(user.id, orgId);
    const missing = me?.role === "owner" ? [] : (r.permissions as string[]).filter((p) => !me?.permissions.includes(p as never));
    if (missing.length) throw new ForbiddenException({ error: "forbidden", message: "You can't give someone a role with permissions you don't have yourself." });
    return r.id as string;
  }

  private async check(user: AuthUser, orgId: string, permission: Permission) {
    const m = await this.membership(user.id, orgId);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    if (m.requireMfa && !user.totpEnabled && user.ssoMfaOrgId !== orgId) throw new ForbiddenException({ error: "mfa_required_by_org", message: "This organisation requires MFA. Turn it on in your security settings first." });
    if (!m.permissions.includes(permission)) {
      throw new ForbiddenException({ error: "forbidden", message: `Your role (${roleLabel(m.role, m.customRoleName)}) can't do this: it needs “${PERMISSIONS[permission]}”. Ask an owner or admin.` });
    }
    return m;
  }
}
