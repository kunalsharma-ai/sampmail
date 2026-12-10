# Roles and permissions

Section 28 of the master spec. Every check in the API asks for a **permission**; roles are bundles of permissions
(`services/core-api/src/orgs/access.service.ts`).

## Organisation roles

| Role | Can |
|---|---|
| Owner | Everything, including other owners |
| Organisation Admin | Everything except changing owners |
| Finance Admin | Plan, billing details, invoices; audit log |
| Developer | Domains, sending modules, API keys, templates, campaigns, automations, shared inboxes |
| Employee | Campaigns, automations, templates, shared inboxes, AI writing help |
| Module Admin | Sending modules, keys, app templates, webhooks, suppressions |
| Domain Admin | Connect, check and remove domains |
| Mailbox Admin | Mailboxes, aliases, shared inboxes |
| Campaign Manager | Lists, campaigns, automations, templates |
| AI Administrator | AI on/off, usage, knowledge base |
| Security Administrator | Single sign-on, SCIM, the MFA rule, audit log |
| Compliance Officer | Read-only plus the audit log |
| Support Executive | Answers shared inboxes |
| Infrastructure Admin | The organisation's own mail servers and IP pools, domains |
| Reseller Admin | Reseller programme and branding; admin in the reseller's client organisations |
| Custom roles | Any set of permissions, defined per organisation (Settings → Team → Roles) |

Nobody except an owner can create or give a role with a permission they don't have themselves.

**Limits (scopes).** A member who isn't an owner or admin can be limited to particular modules, domains, mailboxes,
campaigns, automations or mail servers. Once someone has a limit of a type, their changes to that type of thing apply
only to the ones listed; seeing things isn't limited. API: `PUT /v1/orgs/:org/members/:user/scopes`.

## Platform roles (SampMail's own team)

People in `PLATFORM_ADMIN_EMAILS` are super admins (Cloud Super Admin or Core Super Admin) and can add staff in
Super Admin → Platform team: Infrastructure Admin, Finance Admin, Support Executive (look up only), Security
Administrator, Compliance Officer. Every platform action needs MFA. Both kinds of change are in the audit log.

Tests: `services/core-api/test/e2e/roles.test.ts`; browser: `apps/cloud-web/e2e/live-roles.mjs`.
