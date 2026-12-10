/**
 * Roles end to end (master spec section 28): the built-in organisation roles each get exactly their permissions;
 * custom roles; nobody can hand out a permission they lack; scopes limit a member to particular modules, domains
 * and mailboxes; platform staff roles (super admin, finance, support, infrastructure ...) with MFA. Every change is
 * in the audit log.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client;

before(async () => {
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 4), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1",
    platformAdmins: ["root@sampmail.example"],
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const verify = async (org: string, token: string, name: string) => {
  const d = (await call("POST", `/orgs/${org}/domains`, token, { name })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${org}/domains/${d.id}/check`, token);
  return d.id as string;
};

test("built-in roles: 15 organisation roles plus custom, each with its permissions", async () => {
  S.owner = await reg("owner@acme.example", "Owner");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme" })).body.id;
  const cat = (await call("GET", `/orgs/${S.org}/roles`, S.owner)).body;
  assert.deepEqual(cat.builtIn.map((r: any) => r.label), ["Owner", "Organisation Admin", "Finance Admin", "Developer", "Employee", "Module Admin", "Domain Admin", "Mailbox Admin",
    "Campaign Manager", "AI Administrator", "Security Administrator", "Compliance Officer", "Support Executive", "Infrastructure Admin", "Reseller Admin"]);
  assert.ok(cat.permissions.length >= 20);
  assert.deepEqual(cat.scopeTypes, ["module", "domain", "mailbox", "campaign", "workflow", "server"]);

  S.domain = await verify(S.org, S.owner, "acme.example");
  S.domain2 = await verify(S.org, S.owner, "acme-mail.example");
  for (const [role, email] of [["domain_admin", "dns@acme.example"], ["campaign_manager", "mkt@acme.example"], ["support_executive", "help@acme.example"],
    ["compliance_officer", "audit@acme.example"], ["security_admin", "sec@acme.example"], ["module_admin", "mods@acme.example"], ["mailbox_admin", "mbx@acme.example"]] as const) {
    S[role] = await reg(email, role);
    const r = await call("POST", `/orgs/${S.org}/members`, S.owner, { email, role });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const me = (await call("GET", "/me", S.domain_admin)).body.organisations[0];
  assert.equal(me.roleLabel, "Domain Admin");
  assert.deepEqual(me.permissions, ["org.view", "domains.manage", "domains.delete"]);
});

test("each role can do its own job and nothing else", async () => {
  // Domain admin: domains yes, campaigns and members no.
  assert.equal((await call("POST", `/orgs/${S.org}/domains`, S.domain_admin, { name: "dns-only.example" })).status, 201);
  const no = await call("POST", `/orgs/${S.org}/lists`, S.domain_admin, { name: "Newsletter" });
  assert.equal(no.status, 403); assert.match(no.body.message, /Domain Admin/); assert.match(no.body.message, /Contact lists and campaigns/);
  assert.equal((await call("POST", `/orgs/${S.org}/members`, S.domain_admin, { email: "mkt@acme.example", role: "admin" })).status, 403);
  // Campaign manager: lists yes, domains no.
  assert.equal((await call("POST", `/orgs/${S.org}/lists`, S.campaign_manager, { name: "Newsletter" })).status, 201);
  assert.equal((await call("POST", `/orgs/${S.org}/domains`, S.campaign_manager, { name: "nope.example" })).status, 403);
  // Compliance officer reads the audit log; support executive doesn't.
  assert.equal((await call("GET", `/orgs/${S.org}/audit`, S.compliance_officer)).status, 200);
  assert.equal((await call("GET", `/orgs/${S.org}/audit`, S.support_executive)).status, 403);
  // Security administrator: single sign-on and provisioning settings, but can't rename the organisation.
  assert.equal((await call("GET", `/orgs/${S.org}/scim`, S.security_admin)).status, 200);
  assert.equal((await call("GET", `/orgs/${S.org}/scim`, S.campaign_manager)).status, 403);
  assert.equal((await call("PATCH", `/orgs/${S.org}`, S.security_admin, { name: "Renamed" })).status, 403);
  assert.equal((await call("PATCH", `/orgs/${S.org}`, S.owner, { name: "Acme Ltd" })).status, 200);
  // Mailbox admin creates mailboxes; module admin can't.
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.mailbox_admin, { domainId: S.domain, localPart: "anita", name: "Anita", quotaMb: 1024 })).status, 201);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.module_admin, { domainId: S.domain, localPart: "ravi", name: "Ravi", quotaMb: 1024 })).status, 403);
  // Only domain admins (and owners, admins) remove domains; developers can add but not remove.
  S.dev = await reg("dev@acme.example", "Dev");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "dev@acme.example", role: "developer" });
  assert.equal((await call("DELETE", `/orgs/${S.org}/domains/${S.domain2}`, S.dev)).status, 403);
});

test("custom roles: made from permissions, assigned, and can't be used to climb", async () => {
  const bad = await call("POST", `/orgs/${S.org}/roles`, S.owner, { name: "Weird", permissions: ["root.everything"] });
  assert.equal(bad.status, 400);
  assert.equal((await call("POST", `/orgs/${S.org}/roles`, S.owner, { name: "Developer", permissions: [] })).status, 409, "built-in names are taken");
  const r = await call("POST", `/orgs/${S.org}/roles`, S.owner, { name: "Deliverability desk", description: "Watches bounces", permissions: ["modules.manage", "suppressions.remove", "audit.read"] });
  assert.equal(r.status, 201, JSON.stringify(r.body)); S.custom = r.body.id;
  assert.deepEqual(r.body.permissions, ["org.view", "modules.manage", "suppressions.remove", "audit.read"]);
  S.desk = await reg("desk@acme.example", "Desk");
  assert.equal((await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "desk@acme.example", role: "custom" })).status, 400, "which custom role is required");
  assert.equal((await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "desk@acme.example", role: "custom", customRoleId: S.custom })).status, 201);
  const me = (await call("GET", "/me", S.desk)).body.organisations[0];
  assert.equal(me.role, "custom"); assert.equal(me.roleLabel, "Deliverability desk");
  assert.equal((await call("GET", `/orgs/${S.org}/audit`, S.desk)).status, 200);
  assert.equal((await call("POST", `/orgs/${S.org}/lists`, S.desk, { name: "x" })).status, 403);

  // A people manager (custom role with members.manage only) can't create or hand out a role with more than they have.
  const hr = (await call("POST", `/orgs/${S.org}/roles`, S.owner, { name: "People team", permissions: ["members.manage"] })).body;
  S.hr = await reg("hr@acme.example", "HR");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "hr@acme.example", role: "custom", customRoleId: hr.id });
  const climb = await call("POST", `/orgs/${S.org}/roles`, S.hr, { name: "Mine", permissions: ["billing.manage"] });
  assert.equal(climb.status, 403); assert.match(climb.body.message, /permissions you don't have/);
  const users = (await call("GET", `/orgs/${S.org}/members`, S.owner)).body;
  const deskId = users.find((u: any) => u.email === "desk@acme.example").id;
  assert.equal((await call("PATCH", `/orgs/${S.org}/members/${deskId}`, S.hr, { role: "custom", customRoleId: S.custom })).status, 403, "can't assign a role with modules.manage");
  assert.equal((await call("PATCH", `/orgs/${S.org}/members/${deskId}`, S.hr, { role: "admin" })).status, 200, "built-in roles are still theirs to give");
  await call("PATCH", `/orgs/${S.org}/members/${deskId}`, S.owner, { role: "custom", customRoleId: S.custom });

  // Editing a role changes what its people can do at once; a role in use can't be deleted.
  assert.equal((await call("PUT", `/orgs/${S.org}/roles/${S.custom}`, S.owner, { name: "Deliverability desk", permissions: ["modules.manage"] })).status, 200);
  assert.equal((await call("GET", `/orgs/${S.org}/audit`, S.desk)).status, 403);
  assert.equal((await call("DELETE", `/orgs/${S.org}/roles/${S.custom}`, S.owner)).body.error, "role_in_use");
  const list = (await call("GET", `/orgs/${S.org}/members`, S.owner)).body;
  assert.equal(list.find((u: any) => u.email === "desk@acme.example").role_label, "Deliverability desk");

  // Invitations can carry a custom role.
  const inv = await call("POST", `/orgs/${S.org}/invitations`, S.owner, { email: "new@acme.example", role: "custom", customRoleId: S.custom });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  const token = new URL(inv.body.link, "https://x.example").hash.replace("#invite=", "");
  const newbie = await reg("new@acme.example", "New");
  assert.equal((await call("POST", "/invitations/accept", newbie, { token: decodeURIComponent(token) })).status, 200);
  assert.equal((await call("GET", "/me", newbie)).body.organisations[0].roleLabel, "Deliverability desk");
});

test("scopes: a module admin limited to one module, a mailbox admin to one mailbox", async () => {
  const a = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "shop", name: "Shop", fromEmail: "orders@acme.example", fromName: "Acme", hourlyLimit: 100, dailyLimit: 100 })).body;
  const b = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "crm", name: "CRM", fromEmail: "crm@acme.example", fromName: "Acme", hourlyLimit: 100, dailyLimit: 100 })).body;
  const members = (await call("GET", `/orgs/${S.org}/members`, S.owner)).body;
  const idOf = (email: string) => members.find((m: any) => m.email === email).id;
  assert.equal((await call("PUT", `/orgs/${S.org}/members/${idOf("owner@acme.example")}/scopes`, S.owner, { scopes: [{ type: "module", id: a.id }] })).body.error, "not_limitable");
  const other = (await call("POST", "/orgs", S.owner, { name: "Elsewhere" })).body.id;
  void other;
  assert.equal((await call("PUT", `/orgs/${S.org}/members/${idOf("mods@acme.example")}/scopes`, S.owner, { scopes: [{ type: "module", id: "00000000-0000-4000-8000-000000000000" }] })).body.error, "bad_scope");
  const set = await call("PUT", `/orgs/${S.org}/members/${idOf("mods@acme.example")}/scopes`, S.owner, { scopes: [{ type: "module", id: a.id }] });
  assert.equal(set.status, 200); assert.deepEqual(set.body, [{ type: "module", id: a.id, name: "Shop" }]);
  assert.equal((await call("POST", `/orgs/${S.org}/modules/${a.id}/keys`, S.module_admin, { name: "k" })).status, 201);
  const out = await call("POST", `/orgs/${S.org}/modules/${b.id}/keys`, S.module_admin, { name: "k" });
  assert.equal(out.status, 403); assert.match(out.body.message, /limited to particular modules/);
  assert.equal((await call("GET", `/orgs/${S.org}/modules/${b.id}/keys`, S.module_admin)).status, 200, "reading isn't limited");

  const mbx = (await call("GET", `/orgs/${S.org}/mailboxes`, S.owner)).body;
  const ravi = (await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: "ravi", name: "Ravi", quotaMb: 1024 })).body;
  await call("PUT", `/orgs/${S.org}/members/${idOf("mbx@acme.example")}/scopes`, S.owner, { scopes: [{ type: "mailbox", id: mbx[0].id }] });
  assert.equal((await call("PATCH", `/orgs/${S.org}/mailboxes/${mbx[0].id}`, S.mailbox_admin, { status: "suspended" })).status, 200);
  assert.equal((await call("PATCH", `/orgs/${S.org}/mailboxes/${ravi.id}`, S.mailbox_admin, { status: "suspended" })).status, 403);
  // Promoting someone to admin clears their limits.
  await call("PATCH", `/orgs/${S.org}/members/${idOf("mbx@acme.example")}`, S.owner, { role: "admin" });
  assert.deepEqual((await call("GET", `/orgs/${S.org}/members/${idOf("mbx@acme.example")}/scopes`, S.owner)).body, []);
  const audit = (await call("GET", `/orgs/${S.org}/audit`, S.owner)).body.map((e: any) => e.action);
  for (const a2 of ["role.created", "role.updated", "member.scopes_set", "member.role_changed"]) assert.ok(audit.includes(a2), a2);
  assert.deepEqual((await call("GET", `/orgs/${S.org}/audit/verify`, S.owner)).body, { intact: true });
});

test("platform staff: super admins add finance, support and infrastructure staff; each sees only their part", async () => {
  S.root = await reg("root@sampmail.example", "Root");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'root@sampmail.example'");
  const st = (await call("GET", "/platform/staff", S.root)).body;
  assert.equal(st.roles[0].label, "Core Super Admin");
  assert.deepEqual(st.staff.map((s: any) => [s.email, s.role, s.bootstrap]), [["root@sampmail.example", "super_admin", true]]);
  S.fin = await reg("fin@sampmail.example", "Fin"); S.sup = await reg("sup@sampmail.example", "Sup");
  assert.equal((await call("PUT", "/platform/staff", S.owner, { email: "fin@sampmail.example", role: "finance_admin" })).status, 403);
  assert.equal((await call("PUT", "/platform/staff", S.root, { email: "fin@sampmail.example", role: "finance_admin" })).status, 200);
  assert.equal((await call("PUT", "/platform/staff", S.root, { email: "sup@sampmail.example", role: "support_executive" })).status, 200);
  assert.equal((await call("PUT", "/platform/staff", S.root, { email: "nobody@sampmail.example", role: "support_executive" })).body.error, "no_account");

  assert.equal((await call("GET", "/platform/overview", S.sup)).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email IN ('fin@sampmail.example', 'sup@sampmail.example')");
  const me = (await call("GET", "/me", S.sup)).body;
  assert.equal(me.platformAdmin, true); assert.equal(me.platformRole, "support_executive"); assert.deepEqual(me.platformPermissions, ["platform.view"]);
  assert.equal((await call("GET", "/platform/overview", S.sup)).status, 200);
  assert.equal((await call("GET", `/platform/orgs/${S.org}`, S.sup)).status, 200);
  const sus = await call("POST", `/platform/orgs/${S.org}/suspension`, S.sup, { suspend: true, reason: "test" });
  assert.equal(sus.status, 403); assert.match(sus.body.message, /Support Executive/);
  assert.equal((await call("PUT", "/platform/features/campaigns", S.fin, { enabled: false })).status, 403);
  assert.equal((await call("PUT", "/platform/staff", S.fin, { email: "sup@sampmail.example", role: "super_admin" })).status, 403, "staff can't promote themselves or others");

  const supId = (await call("GET", "/platform/staff", S.root)).body.staff.find((s: any) => s.email === "sup@sampmail.example").id;
  assert.equal((await call("DELETE", `/platform/staff/${supId}`, S.root)).status, 200);
  assert.equal((await call("GET", "/platform/overview", S.sup)).status, 403);
  const platformAudit = (await db.query("SELECT action FROM audit_events WHERE org_id IS NULL ORDER BY id")).rows.map((r) => r.action);
  assert.ok(platformAudit.includes("platform.staff_set") && platformAudit.includes("platform.staff_removed"));
});
