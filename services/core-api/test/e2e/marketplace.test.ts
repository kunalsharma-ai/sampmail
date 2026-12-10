/**
 * Marketplace: browsing SampMail's catalogue, installing each kind as a real object (designs, draft automations,
 * AI apps, blueprint plans), reviews, and publishing an organisation's own design for others after the platform
 * team approves it.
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
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, platformAdmins: ["ops@sampmail.example"],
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
const register = async (email: string) => (await call("POST", "/auth/register", undefined, { email, name: email.split("@")[0], password: "a long enough passphrase" })).body.token;
const S: Record<string, any> = {};

test("browse the catalogue without signing in", async () => {
  const all = (await call("GET", "/marketplace")).body;
  const ids = all.items.map((i: any) => i.id);
  for (const id of ["design:welcome", "automation:abandoned-cart", "ai_app:reply-classifier", "blueprint:market-research"]) assert.ok(ids.includes(id), id);
  assert.ok(all.items.every((i: any) => i.publisher === "SampMail" && i.installs === 0));
  assert.ok((await call("GET", "/marketplace?kind=automation")).body.items.every((i: any) => i.kind === "automation"));
  const found = (await call("GET", "/marketplace?q=survey")).body.items.map((i: any) => i.id);
  for (const id of ["automation:survey-reminder", "design:survey-invite"]) assert.ok(found.includes(id), id);
  assert.ok(!found.includes("design:welcome"));
  assert.equal((await call("GET", "/marketplace/design:nope")).status, 404);
});

test("installing makes real copies: designs, draft automations, AI apps, blueprint plans", async () => {
  S.owner = await register("kunal@fr.example");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Frequent Research" })).body.id;
  const d1 = await call("POST", `/orgs/${S.org}/marketplace/design:welcome/install`, S.owner, {});
  assert.equal(d1.status, 201, JSON.stringify(d1.body)); assert.equal(d1.body.route, "templates");
  await call("POST", `/orgs/${S.org}/marketplace/design:welcome/install`, S.owner, {});
  assert.deepEqual((await db.query("SELECT name FROM design_templates WHERE org_id = $1 ORDER BY name", [S.org])).rows.map((r) => r.name), ["Welcome email", "Welcome email (2)"]);

  assert.equal((await call("POST", `/orgs/${S.org}/marketplace/automation:abandoned-cart/install`, S.owner, {})).body.error, "module_needed");
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "fr.example" })).body;
  await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.id]);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "shop", name: "Shop", fromEmail: "shop@fr.example", fromName: "FR", hourlyLimit: 100, dailyLimit: 1000 })).body.id;
  const a = await call("POST", `/orgs/${S.org}/marketplace/automation:abandoned-cart/install`, S.owner, { moduleId: S.mod });
  assert.equal(a.status, 201, JSON.stringify(a.body)); assert.match(a.body.note, /draft/);
  const row = (await db.query("SELECT status, event_name, jsonb_array_length(steps) AS n FROM automations WHERE id = $1", [a.body.id])).rows[0];
  assert.deepEqual(row, { status: "draft", event_name: "cart.abandoned", n: 5 });
  assert.equal((await call("POST", `/orgs/${S.org}/marketplace/automation:welcome-series/install`, S.owner, { moduleId: S.mod })).body.error, "list_needed");
  const list = (await call("POST", `/orgs/${S.org}/lists`, S.owner, { name: "Newsletter" })).body.id;
  assert.equal((await call("POST", `/orgs/${S.org}/marketplace/automation:welcome-series/install`, S.owner, { moduleId: S.mod, listId: list })).status, 201);

  const ai1 = await call("POST", `/orgs/${S.org}/marketplace/ai_app:reply-classifier/install`, S.owner, {});
  assert.equal(ai1.status, 201, JSON.stringify(ai1.body));
  const ai2 = await call("POST", `/orgs/${S.org}/marketplace/ai_app:reply-classifier/install`, S.owner, {});
  assert.equal(ai2.status, 201, JSON.stringify(ai2.body));
  assert.equal((await db.query("SELECT count(DISTINCT slug)::int AS n FROM ai_apps WHERE org_id = $1", [S.org])).rows[0].n, 2);

  const bp = await call("POST", `/orgs/${S.org}/marketplace/blueprint:market-research/install`, S.owner, { domain: "fr.example" });
  assert.equal(bp.status, 201, JSON.stringify(bp.body)); assert.equal(bp.body.route, "setup");
  assert.ok((await db.query("SELECT 1 FROM setup_plans WHERE id = $1", [bp.body.id])).rowCount);

  assert.equal((await call("GET", "/marketplace/design:welcome")).body.installs, 2);
  assert.equal((await call("GET", `/orgs/${S.org}/marketplace/installed`, S.owner)).body.length, 7);

  S.member = await register("ravi@fr.example");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "ravi@fr.example", role: "member" });
  assert.equal((await call("POST", `/orgs/${S.org}/marketplace/blueprint:ecommerce/install`, S.member, {})).status, 403, "blueprints change organisation settings");
});

test("reviews come from organisations that installed it", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/marketplace/design:otp/review`, S.owner, { rating: 5 })).body.error, "not_installed");
  const r = await call("POST", `/orgs/${S.org}/marketplace/design:welcome/review`, S.owner, { rating: 4, body: "Clean and simple." });
  assert.equal(r.status, 200); assert.equal(r.body.rating, 4); assert.equal(r.body.reviewList[0].body, "Clean and simple.");
  await call("POST", `/orgs/${S.org}/marketplace/design:welcome/review`, S.owner, { rating: 5 });
  assert.equal((await call("GET", "/marketplace/design:welcome")).body.reviews, 1, "one review a person, updated");
});

test("publishing: reviewed by the platform team, then installable by others", async () => {
  const design = (await db.query("SELECT id FROM design_templates WHERE org_id = $1 AND name = 'Welcome email (2)'", [S.org])).rows[0].id;
  const p = await call("POST", `/orgs/${S.org}/marketplace/publish`, S.owner, { kind: "design", sourceId: design, title: "FR panel welcome", summary: "How Frequent Research welcomes new panellists.", category: "Market research" });
  assert.equal(p.status, 201, JSON.stringify(p.body)); assert.equal(p.body.status, "pending");
  assert.ok(!(await call("GET", "/marketplace?q=FR panel")).body.items.length, "not visible before review");

  // An automation that emails the team at a fixed address can't be published.
  const auto = (await db.query("SELECT id FROM automations WHERE org_id = $1 LIMIT 1", [S.org])).rows[0].id;
  await db.query(`UPDATE automations SET steps = steps || '[{"type":"email","to":"team@fr.example","subject":"x","html":"<p>x</p>"}]'::jsonb WHERE id = $1`, [auto]);
  assert.equal((await call("POST", `/orgs/${S.org}/marketplace/publish`, S.owner, { kind: "automation", sourceId: auto, title: "Cart flow", summary: "Our abandoned cart flow.", category: "Ecommerce" })).body.error, "private_address");

  const ops = await register("ops@sampmail.example");
  assert.equal((await call("GET", "/platform/marketplace", ops)).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  assert.equal((await call("GET", "/platform/marketplace", S.owner)).status, 403);
  const q = (await call("GET", "/platform/marketplace", ops)).body;
  assert.equal(q.length, 1); assert.equal(q[0].publisher_name, "Frequent Research");
  assert.equal((await call("POST", `/platform/marketplace/${p.body.id}/decision`, ops, { approve: true })).body.status, "approved");
  assert.equal((await call("POST", `/platform/marketplace/${p.body.id}/decision`, ops, { approve: true })).status, 409);

  const listed = (await call("GET", "/marketplace?q=FR panel")).body.items;
  assert.equal(listed.length, 1); assert.equal(listed[0].publisher, "Frequent Research"); assert.equal(listed[0].builtIn, false);
  const other = await register("meena@health.example");
  const otherOrg = (await call("POST", "/orgs", other, { name: "HealthCo" })).body.id;
  assert.equal((await call("POST", `/orgs/${otherOrg}/marketplace/${p.body.id}/install`, other, {})).status, 201);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM design_templates WHERE org_id = $1 AND name = 'FR panel welcome'", [otherOrg])).rows[0].n, 1);
  const mine = (await call("GET", `/orgs/${S.org}/marketplace/listings`, S.owner)).body;
  assert.equal(mine[0].installs, 1); assert.equal(mine[0].status, "approved");
  assert.equal((await call("POST", `/orgs/${S.org}/marketplace/listings/${p.body.id}/withdraw`, S.owner)).body.withdrawn, true);
  assert.equal((await call("GET", `/marketplace/${p.body.id}`)).status, 404);
});
