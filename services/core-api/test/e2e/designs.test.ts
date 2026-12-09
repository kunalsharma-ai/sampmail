/**
 * Template Studio storage end to end: create, validate, save versions, conflicting saves, restore, duplicate, delete,
 * and who may do what.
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
let base = "", close: () => Promise<void>, db: pg.Client;

before(async () => {
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 7), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  };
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
const S: Record<string, any> = {};
const DOC = { subject: "{{first_name}}, a new survey", preheader: "About 15 minutes", blocks: [
  { id: "h", type: "header", brand: "Turn2Opinion", color: "#875CFF" },
  { id: "s", type: "survey", title: "{{survey_title}}", minutes: 15, reward: "150 points", url: "{{survey_url}}" },
  { id: "p", type: "image", alt: "Panel", caption: "", src: "https://cdn.example/p.png" },
  { id: "f", type: "footer", text: "You joined the panel.", unsubscribe: true },
] };

test("setup: owner, member, viewer", async () => {
  S.owner = (await call("POST", "/auth/register", undefined, { email: "kunal@fr.example", name: "Kunal", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.owner, { name: "Frequent Research" })).body.id;
  for (const [k, role] of [["meera", "member"], ["vik", "billing"]] as const) {
    S[k] = (await call("POST", "/auth/register", undefined, { email: `${k}@fr.example`, name: k[0].toUpperCase() + k.slice(1), password: "a long enough passphrase" })).body.token;
    const me = (await call("GET", "/me", S[k])).body;
    await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [S.org, me.id, role]);
  }
});

test("create checks the blocks", async () => {
  const bad = async (doc: unknown) => (await call("POST", `/orgs/${S.org}/designs`, S.owner, { name: "x", kind: "marketing", doc })).status;
  assert.equal(await bad({ ...DOC, blocks: [{ id: "b", type: "button", label: "Go", url: "javascript:alert(1)", color: "#000000" }] }), 400);
  assert.equal(await bad({ ...DOC, blocks: [{ id: "h", type: "header", brand: "x", color: "red;position:fixed" }] }), 400);
  assert.equal(await bad({ ...DOC, blocks: [{ id: "h", type: "script", src: "x" }] }), 400);
  assert.equal(await bad({ ...DOC, blocks: [DOC.blocks[0], DOC.blocks[0]] }), 400, "duplicate ids");
  assert.equal(await bad({ ...DOC, blocks: [{ id: "i", type: "image", alt: "", caption: "", src: "http://x.example/a.png" }] }), 400);

  assert.equal((await call("POST", `/orgs/${S.org}/designs`, S.vik, { name: "Survey invite", kind: "marketing", doc: DOC })).status, 403, "billing-only members can't create");
  const d = await call("POST", `/orgs/${S.org}/designs`, S.meera, { name: "Survey invite", kind: "marketing", doc: DOC, sample: { first_name: "Neha" } });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal(d.body.version, 1); assert.deepEqual(d.body.doc, DOC); assert.equal(d.body.versions.length, 1); assert.equal(d.body.versions[0].created_by, "Meera");
  S.d = d.body.id;
  assert.equal((await call("POST", `/orgs/${S.org}/designs`, S.owner, { name: "survey INVITE", kind: "marketing", doc: DOC })).status, 409, "names are unique per organisation");
  const list = (await call("GET", `/orgs/${S.org}/designs`, S.vik)).body;
  assert.deepEqual(list.map((x: any) => [x.name, x.subject, x.blocks, x.version]), [["Survey invite", DOC.subject, 4, 1]]);
});

test("saving keeps versions; unchanged saves add nothing; stale saves are refused", async () => {
  const same = await call("PUT", `/orgs/${S.org}/designs/${S.d}`, S.owner, { name: "Survey invite", kind: "marketing", doc: DOC, sample: { first_name: "Neha" }, baseVersion: 1 });
  assert.equal(same.status, 200); assert.equal(same.body.changed, false); assert.equal(same.body.version, 1);

  const doc2 = { ...DOC, subject: "New survey, {{first_name}}" };
  const v2 = await call("PUT", `/orgs/${S.org}/designs/${S.d}`, S.owner, { name: "Survey invite", kind: "marketing", doc: doc2, sample: { first_name: "Neha" }, note: "Shorter subject", baseVersion: 1 });
  assert.equal(v2.body.version, 2); assert.equal(v2.body.changed, true);
  assert.deepEqual(v2.body.versions.map((v: any) => [v.version, v.note, v.created_by]), [[2, "Shorter subject", "Kunal"], [1, "Created", "Meera"]]);

  const stale = await call("PUT", `/orgs/${S.org}/designs/${S.d}`, S.meera, { name: "Survey invite", kind: "marketing", doc: DOC, baseVersion: 1 });
  assert.equal(stale.status, 409); assert.equal(stale.body.error, "changed"); assert.match(stale.body.message, /Kunal saved version 2/);
  assert.equal((await call("PUT", `/orgs/${S.org}/designs/${S.d}`, S.vik, { name: "Survey invite", kind: "marketing", doc: DOC, baseVersion: 2 })).status, 403);

  const old = (await call("GET", `/orgs/${S.org}/designs/${S.d}/versions/1`, S.vik)).body;
  assert.equal(old.doc.subject, DOC.subject);
  const restored = await call("POST", `/orgs/${S.org}/designs/${S.d}/versions/1/restore`, S.meera);
  assert.equal(restored.body.version, 3); assert.equal(restored.body.doc.subject, DOC.subject); assert.equal(restored.body.versions[0].note, "Restored version 1");
  assert.equal((await call("GET", `/orgs/${S.org}/designs/${S.d}/versions/99`, S.owner)).status, 404);
});

test("duplicate, delete, and other organisations", async () => {
  const c1 = await call("POST", `/orgs/${S.org}/designs/${S.d}/duplicate`, S.owner);
  assert.equal(c1.status, 201); assert.equal(c1.body.name, "Survey invite (copy)"); assert.equal(c1.body.version, 1);
  assert.match(c1.body.versions[0].note, /Copied from “Survey invite” version 3/);
  assert.equal((await call("POST", `/orgs/${S.org}/designs/${S.d}/duplicate`, S.owner)).body.name, "Survey invite (copy 2)");

  const stranger = (await call("POST", "/auth/register", undefined, { email: "x@other.example", name: "X", password: "a long enough passphrase" })).body.token;
  const other = (await call("POST", "/orgs", stranger, { name: "Other" })).body.id;
  assert.equal((await call("GET", `/orgs/${other}/designs/${S.d}`, stranger)).status, 404, "ids from another organisation aren't found");
  assert.ok([403, 404].includes((await call("GET", `/orgs/${S.org}/designs/${S.d}`, stranger)).status));

  assert.equal((await call("DELETE", `/orgs/${S.org}/designs/${c1.body.id}`, S.vik)).status, 403);
  assert.equal((await call("DELETE", `/orgs/${S.org}/designs/${c1.body.id}`, S.meera)).status, 200);
  assert.equal((await db.query("SELECT count(*)::int n FROM design_template_versions WHERE template_id = $1", [c1.body.id])).rows[0].n, 0);
  const audit = (await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action LIKE 'design.%' ORDER BY id", [S.org])).rows.map((r) => r.action);
  assert.deepEqual(audit, ["design.created", "design.saved", "design.saved", "design.created", "design.created", "design.deleted"]);
});
