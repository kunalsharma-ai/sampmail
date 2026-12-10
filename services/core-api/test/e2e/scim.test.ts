/**
 * SCIM 2.0 provisioning end to end, with the requests Microsoft Entra ID and Okta send: tokens, creating people,
 * finding them by userName, updating them, switching them off (signed out, out of the organisation, mailbox
 * suspended, single sign-on refused) and back on, groups that carry roles, deleting, and owners left alone.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { TestSamlIdp } from "../saml-idp.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const APP = "https://app.sampmail.example";
const idp = new TestSamlIdp();
let base = "", close: () => Promise<void>, db: pg.Client;

before(async () => {
  await idp.start();
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 4), port: 0, product: "core", sessionHours: 12, corsOrigins: [APP],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1", ssoAllowHttp: true,
  };
  const app = await createApp(config, new FakeDns());
  await app.listen(0, "127.0.0.1");
  const root = (await app.getUrl()).replace("[::1]", "127.0.0.1");
  config.publicApiUrl = root;
  base = root + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await idp.stop(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", origin: APP, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
/** A SCIM request, as an identity provider sends it. */
async function scim(method: string, path: string, token = S.scim as string, body?: unknown) {
  const res = await fetch(`${base}/scim/v2${path}`, { method, headers: { "content-type": "application/scim+json", accept: "application/scim+json", authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, type: res.headers.get("content-type") ?? "", body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const role = async (email: string) => (await db.query("SELECT m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND u.email = $2", [S.org, email])).rows[0]?.role ?? null;
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const USER = "urn:ietf:params:scim:schemas:core:2.0:User";

test("provisioning tokens: owners and admins make them, they're shown once, and only they open the SCIM API", async () => {
  S.owner = await reg("ravi@acme.example", "Ravi");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme" })).body.id;
  for (const d of ["acme.example", "acme-labs.example"]) await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: d });
  await db.query("UPDATE domains SET verified_at = now() WHERE name = 'acme.example'");
  S.member = await reg("meena@acme.example", "Meena");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "meena@acme.example", role: "member" });
  assert.equal((await call("POST", `/orgs/${S.org}/scim/tokens`, S.member, { name: "Entra ID" })).status, 403);

  const made = await call("POST", `/orgs/${S.org}/scim/tokens`, S.owner, { name: "Entra ID" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.match(made.body.token, /^scim_/); assert.equal(made.body.baseUrl, `${base}/scim/v2`);
  S.scim = made.body.token;
  const settings = (await call("GET", `/orgs/${S.org}/scim`, S.owner)).body;
  assert.equal(settings.tokens.length, 1); assert.equal(settings.defaultRole, "member");
  assert.equal(JSON.stringify(settings).includes(S.scim), false, "the token is shown once");
  const stored = (await db.query("SELECT token_hash FROM scim_tokens")).rows[0].token_hash as Buffer;
  assert.ok(!stored.toString("utf8").includes(S.scim), "stored hashed");

  const none = await scim("GET", "/Users", "");
  assert.equal(none.status, 401); assert.match(none.type, /application\/scim\+json/);
  assert.deepEqual(none.body.schemas, ["urn:ietf:params:scim:api:messages:2.0:Error"]);
  assert.equal((await scim("GET", "/Users", "scim_wrong")).status, 401);
  assert.equal((await scim("GET", "/Users", S.owner)).status, 401, "a session isn't a provisioning token");
  const spc = await scim("GET", "/ServiceProviderConfig");
  assert.equal(spc.status, 200); assert.equal(spc.body.patch.supported, true); assert.equal(spc.body.bulk.supported, false);
  assert.equal((await scim("GET", "/ResourceTypes")).body.totalResults, 2);
  assert.equal((await scim("GET", "/Schemas")).body.Resources[0].id, USER);
});

test("users: Entra-style create, look-up by userName, update and conflicts", async () => {
  // Entra first looks the person up, then creates them.
  assert.equal((await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "asha@acme.example"')}`)).body.totalResults, 0);
  const made = await scim("POST", "/Users", undefined, {
    schemas: [USER, "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"], externalId: "e-asha", userName: "Asha@acme.example", active: true,
    displayName: "Asha Iyer", name: { givenName: "Asha", familyName: "Iyer" }, emails: [{ primary: true, type: "work", value: "asha@acme.example" }],
    title: "Engineer", "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": { department: "R&D" },
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.userName, "asha@acme.example"); assert.equal(made.body.active, true); assert.equal(made.body.externalId, "e-asha");
  assert.equal(made.body.meta.location, `${base}/scim/v2/Users/${made.body.id}`);
  S.asha = made.body.id;
  assert.equal(await role("asha@acme.example"), "member");
  assert.equal((await db.query("SELECT password_hash FROM users WHERE id = $1", [S.asha])).rows[0].password_hash, "!sso", "no password");

  const found = await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "ASHA@acme.example"')}`);
  assert.equal(found.body.totalResults, 1); assert.equal(found.body.Resources[0].id, S.asha);
  assert.equal((await scim("GET", `/Users?filter=${encodeURIComponent('externalId eq "e-asha"')}`)).body.Resources[0].id, S.asha);
  assert.equal((await scim("GET", `/Users?filter=${encodeURIComponent('title co "x"')}`)).body.scimType, "invalidFilter");
  // Existing members on the domain are found too, so the provider links them instead of making duplicates.
  const meena = (await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "meena@acme.example"')}`)).body.Resources[0];
  assert.equal(meena.active, true); S.meena = meena.id;
  const all = await scim("GET", "/Users?startIndex=1&count=2");
  assert.equal(all.body.totalResults, 3); assert.equal(all.body.itemsPerPage, 2);

  assert.equal((await scim("POST", "/Users", undefined, { userName: "asha@acme.example" })).body.scimType, "uniqueness");
  assert.equal((await scim("POST", "/Users", undefined, { userName: "x@acme-labs.example" })).status, 400, "unverified domain");
  assert.equal((await scim("POST", "/Users", undefined, { userName: "x@gmail.com" })).status, 400, "someone else's domain");
  assert.equal((await scim("POST", "/Users", undefined, { userName: "not an email" })).status, 400);
  assert.equal((await scim("GET", "/Users/00000000-0000-4000-8000-000000000000")).status, 404);

  // Entra's PATCH: capitalised ops, names by path, attributes SampMail doesn't keep are ignored.
  const p = await scim("PATCH", `/Users/${S.asha}`, undefined, { schemas: [PATCH], Operations: [
    { op: "Replace", path: "displayName", value: "Asha I." }, { op: "Add", path: "title", value: "Lead" }, { op: "Replace", path: "externalId", value: "e-asha-2" }] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.displayName, "Asha I."); assert.equal(p.body.externalId, "e-asha-2");
  // Okta's PUT replaces the person.
  const put = await scim("PUT", `/Users/${S.asha}`, undefined, { schemas: [USER], userName: "asha.iyer@acme.example", name: { givenName: "Asha", familyName: "Iyer" }, active: true });
  assert.equal(put.body.userName, "asha.iyer@acme.example"); assert.equal(put.body.displayName, "Asha Iyer");
  assert.equal((await scim("PATCH", `/Users/${S.asha}`, undefined, { Operations: [{ op: "replace", path: "userName", value: "meena@acme.example" }] })).body.scimType, "uniqueness");
  assert.equal((await scim("PATCH", `/Users/${S.asha}`, undefined, { Operations: [{ op: "move", path: "active" }] })).status, 400);
  assert.equal((await scim("PATCH", `/Users/${S.asha}`, undefined, {})).status, 400);
});

test("switching people off and on: signed out, out of the organisation, mailbox suspended, no SSO; then back as before", async () => {
  // Meena has a mailbox and a session; SAML sign-in is on for the domain.
  const dom = (await db.query("SELECT id FROM domains WHERE name = 'acme.example'")).rows[0].id;
  await db.query("INSERT INTO mailboxes (org_id, domain_id, local_part, address, name, password_hash, quota_mb) VALUES ($1,$2,'meena','meena@acme.example','Meena','x',1024)", [S.org, dom]);
  await call("PATCH", `/orgs/${S.org}/members/${S.meena}`, S.owner, { role: "developer" });
  assert.equal((await call("PUT", `/orgs/${S.org}/sso`, S.owner, { protocol: "saml", metadataUrl: idp.metadataUrl, domains: ["acme.example"], enabled: true, joinRole: "member" })).status, 200);
  assert.equal((await call("GET", "/me", S.member)).status, 200);

  const off = await scim("PATCH", `/Users/${S.meena}`, undefined, { schemas: [PATCH], Operations: [{ op: "Replace", path: "active", value: "False" }] });
  assert.equal(off.status, 200, JSON.stringify(off.body)); assert.equal(off.body.active, false);
  assert.equal(await role("meena@acme.example"), null, "out of the organisation");
  assert.equal((await call("GET", "/me", S.member)).status, 401, "signed out everywhere");
  assert.equal((await db.query("SELECT status FROM mailboxes WHERE address = 'meena@acme.example'")).rows[0].status, "suspended");
  // Still visible to the provider, as switched off.
  assert.equal((await scim("GET", `/Users/${S.meena}`)).body.active, false);
  // Single sign-on doesn't let her back in (it would otherwise add her again with the join role).
  const s = await call("POST", "/auth/sso/start", undefined, { email: "meena@acme.example" });
  const r = idp.parseRequest(s.body.url);
  const back = await fetch(r.acs, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ SAMLResponse: idp.answer(r, { nameId: "meena@acme.example", email: "meena@acme.example" }) }).toString() });
  assert.equal(new URL(back.headers.get("location")!).hash, "#sso_error=disabled");

  // Okta style: path-less replace.
  const on = await scim("PATCH", `/Users/${S.meena}`, undefined, { schemas: [PATCH], Operations: [{ op: "replace", value: { active: true } }] });
  assert.equal(on.body.active, true);
  assert.equal(await role("meena@acme.example"), "developer", "back with the role she had");
  assert.equal((await db.query("SELECT status FROM mailboxes WHERE address = 'meena@acme.example'")).rows[0].status, "active");

  // Owners are never switched off, renamed away or deleted by provisioning.
  const ravi = (await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "ravi@acme.example"')}`)).body.Resources[0];
  const refused = await scim("PATCH", `/Users/${ravi.id}`, undefined, { Operations: [{ op: "replace", path: "active", value: false }] });
  assert.equal(refused.status, 400); assert.equal(refused.body.scimType, "mutability");
  assert.equal((await scim("DELETE", `/Users/${ravi.id}`)).status, 400);
  assert.equal((await scim("PATCH", `/Users/${ravi.id}`, undefined, { Operations: [{ op: "replace", path: "userName", value: "boss@acme.example" }] })).status, 400);
  assert.equal(await role("ravi@acme.example"), "owner");
  const actions = (await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action LIKE 'scim.%'", [S.org])).rows.map((x) => x.action);
  for (const a of ["scim.token_created", "scim.user_created", "scim.user_updated", "scim.user_deactivated", "scim.user_reactivated"]) assert.ok(actions.includes(a), a);
});

test("groups carry roles: the strongest wins; leaving the group goes back to the default; owners and hand-set roles stay", async () => {
  const g = await scim("POST", "/Groups", undefined, { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "SampMail Admins", externalId: "g-admins", members: [{ value: S.asha }] });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  S.admins = g.body.id;
  assert.equal(g.body.members[0].value, S.asha);
  assert.equal((await scim("POST", "/Groups", undefined, { displayName: "sampmail admins" })).body.scimType, "uniqueness");
  assert.equal((await scim("POST", "/Groups", undefined, { displayName: "X", members: [{ value: "00000000-0000-4000-8000-000000000000" }] })).status, 400, "only known people");
  assert.equal(await role("asha.iyer@acme.example"), "member", "a group without a role changes nothing");

  // Give the group a role in SampMail: members become admins at once.
  const set = await call("PUT", `/orgs/${S.org}/scim/groups/${S.admins}`, S.owner, { role: "admin" });
  assert.equal(set.status, 200, JSON.stringify(set.body)); assert.equal(set.body.groups[0].role, "admin");
  assert.equal(await role("asha.iyer@acme.example"), "admin");
  // Entra adds Meena (developer, set by hand) and the owner.
  const ravi = (await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "ravi@acme.example"')}`)).body.Resources[0].id;
  const add = await scim("PATCH", `/Groups/${S.admins}`, undefined, { schemas: [PATCH], Operations: [{ op: "Add", path: "members", value: [{ value: S.meena }, { value: ravi }] }] });
  assert.equal(add.status, 200, JSON.stringify(add.body)); assert.equal(add.body.members.length, 3);
  assert.equal(await role("meena@acme.example"), "admin"); assert.equal(await role("ravi@acme.example"), "owner", "owners stay owners");
  assert.equal((await scim("GET", `/Groups?filter=${encodeURIComponent('displayName eq "SampMail Admins"')}&excludedAttributes=members`)).body.Resources[0].members, undefined);
  assert.equal((await scim("GET", `/Users/${S.meena}`)).body.groups[0].display, "SampMail Admins");

  // Entra removes one member by filter; Okta replaces the list.
  await scim("PATCH", `/Groups/${S.admins}`, undefined, { schemas: [PATCH], Operations: [{ op: "Remove", path: `members[value eq "${S.meena}"]` }] });
  assert.equal(await role("meena@acme.example"), "member", "back to the default role once no group gives one");
  await scim("PUT", `/Groups/${S.admins}`, undefined, { displayName: "Admins", members: [{ value: S.meena }] });
  assert.equal(await role("meena@acme.example"), "admin"); assert.equal(await role("asha.iyer@acme.example"), "member");
  // A second group with a weaker role: the strongest wins.
  const devs = (await scim("POST", "/Groups", undefined, { displayName: "Developers", members: [{ value: S.meena }, { value: S.asha }] })).body.id;
  await call("PUT", `/orgs/${S.org}/scim/groups/${devs}`, S.owner, { role: "developer" });
  assert.equal(await role("meena@acme.example"), "admin"); assert.equal(await role("asha.iyer@acme.example"), "developer");
  // The default role for people the provider adds.
  await call("PUT", `/orgs/${S.org}/scim`, S.owner, { defaultRole: "billing" });
  assert.equal((await scim("DELETE", `/Groups/${S.admins}`)).status, 204);
  assert.equal(await role("meena@acme.example"), "developer");
  assert.equal((await scim("GET", `/Groups/${S.admins}`)).status, 404);
  assert.equal((await call("PUT", `/orgs/${S.org}/scim/groups/${devs}`, S.member, { role: "admin" })).status, 401, "Meena was signed out earlier");
});

test("deleting people, revoking tokens, and other organisations' tokens", async () => {
  const del = await scim("DELETE", `/Users/${S.asha}`);
  assert.equal(del.status, 204);
  assert.equal((await scim("GET", `/Users/${S.asha}`)).status, 404);
  assert.equal(await role("asha.iyer@acme.example"), null);
  assert.equal((await scim("DELETE", `/Users/${S.asha}`)).status, 404);

  // Another organisation's token sees only its own people.
  const bob = await reg("bob@globex.example", "Bob");
  const globex = (await call("POST", "/orgs", bob, { name: "Globex" })).body.id;
  await call("POST", `/orgs/${globex}/domains`, bob, { name: "globex.example" });
  await db.query("UPDATE domains SET verified_at = now() WHERE name = 'globex.example'");
  const theirs = (await call("POST", `/orgs/${globex}/scim/tokens`, bob, { name: "Okta" })).body.token;
  const seen = (await scim("GET", "/Users", theirs)).body.Resources.map((u: { userName: string }) => u.userName);
  assert.deepEqual(seen, ["bob@globex.example"]);
  assert.equal((await scim("GET", `/Users/${S.meena}`, theirs)).status, 404);
  assert.equal((await scim("PATCH", `/Users/${S.meena}`, theirs, { Operations: [{ op: "replace", path: "active", value: false }] })).status, 404);
  assert.equal((await scim("POST", "/Users", theirs, { userName: "new@acme.example" })).status, 400, "not their domain");

  const id = (await call("GET", `/orgs/${S.org}/scim`, S.owner)).body.tokens[0].id;
  assert.equal((await call("DELETE", `/orgs/${S.org}/scim/tokens/${id}`, S.owner)).status, 200);
  assert.equal((await scim("GET", "/Users")).status, 401, "revoked");

  // The platform team switches single sign-on off: provisioning and SAML stop too (switches are re-read every 5 s).
  await db.query("INSERT INTO platform_features (key, enabled) VALUES ('sso', false)");
  await new Promise((r) => setTimeout(r, 5_200));
  const off = await scim("GET", "/Users", theirs);
  assert.equal(off.status, 503); assert.deepEqual(off.body.schemas, ["urn:ietf:params:scim:api:messages:2.0:Error"]);
  assert.equal((await fetch(`${base}/auth/saml/${S.org}/metadata`)).status, 503);
  assert.equal((await call("GET", `/orgs/${S.org}/scim`, S.owner)).status, 503);
  await db.query("DELETE FROM platform_features");
});
