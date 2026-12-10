/**
 * Permission matrix: every built-in organisation role against real API endpoints, one per permission probed.
 * A role that has the permission is never refused with 403; a role without it always is; people outside the
 * organisation get 404 everywhere (they can't even learn it exists). Run by the CI "security" job and the e2e suite.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { BUILT_IN_ROLES, type Permission } from "../../src/orgs/access.service.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const config: Config = {
  databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [], relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
};
let base = "", close: () => Promise<void>, db: pg.Client;
before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, new FakeDns());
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
const reg = async (email: string) => (await call("POST", "/auth/register", undefined, { email, name: email.split("@")[0], password: "a long enough passphrase" })).body.token as string;

/** One harmless request per permission. Bodies are valid, so a refusal can only come from the permission check. */
const probes = (o: string, d: string, m: string, who: string): { perm: Permission; method: string; path: string; body?: unknown }[] => [
  { perm: "org.view", method: "GET", path: `/orgs/${o}` },
  { perm: "org.settings", method: "PATCH", path: `/orgs/${o}`, body: { name: "Matrix Org" } },
  { perm: "audit.read", method: "GET", path: `/orgs/${o}/audit` },
  { perm: "security.manage", method: "GET", path: `/orgs/${o}/scim` },
  { perm: "domains.manage", method: "POST", path: `/orgs/${o}/domains/${d}/check` },
  { perm: "modules.manage", method: "PUT", path: `/orgs/${o}/modules/${m}/pool`, body: { poolId: null } },
  { perm: "servers.manage", method: "GET", path: `/orgs/${o}/servers` },
  { perm: "members.manage", method: "POST", path: `/orgs/${o}/roles`, body: { name: `Probe ${who}`, permissions: [] } },
];

test("every built-in role gets exactly what its permissions say", async () => {
  const owner = await reg("owner@matrix.example");
  const o = (await call("POST", "/orgs", owner, { name: "Matrix Org" })).body.id;
  const d = (await call("POST", `/orgs/${o}/domains`, owner, { name: "matrix.example" })).body.id;
  await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d]);
  const m = (await call("POST", `/orgs/${o}/modules`, owner, { slug: "probe", name: "Probe", fromName: "Probe", fromEmail: "probe@matrix.example", hourlyLimit: 10, dailyLimit: 10 })).body.id;
  assert.ok(m, "module created");

  const wrong: string[] = [];
  let checked = 0;
  for (const [role, def] of Object.entries(BUILT_IN_ROLES)) {
    const email = `${role.replace(/_/g, "-")}@matrix.example`;
    const tok = role === "owner" ? owner : await reg(email);
    if (role !== "owner") assert.equal((await call("POST", `/orgs/${o}/members`, owner, { email, role })).status, 201, `add ${role}`);
    for (const p of probes(o, d, m, role)) {
      const r = await call(p.method, p.path, tok, p.body);
      const allowed = def.permissions.includes(p.perm);
      checked++;
      if (allowed ? r.status === 403 : r.status !== 403) wrong.push(`${role} ${p.method} ${p.path} (${p.perm}): got ${r.status}, expected ${allowed ? "allowed" : "403"}`);
    }
  }
  assert.deepEqual(wrong, [], wrong.join("\n"));
  assert.equal(checked, Object.keys(BUILT_IN_ROLES).length * 8);

  const outsider = await reg("outsider@elsewhere.example");
  for (const p of probes(o, d, m, "outsider")) assert.equal((await call(p.method, p.path, outsider, p.body)).status, 404, `outsider ${p.method} ${p.path}`);
  for (const p of probes(o, d, m, "anon")) assert.equal((await call(p.method, p.path, undefined, p.body)).status, 401, `signed out ${p.method} ${p.path}`);
});
