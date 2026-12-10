/**
 * Sampledge products end to end: connect each product, starter templates, restore, enhanced privacy, and the
 * Node, Python and PHP clients sending through the real API to a real SMTP server.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { SAMPLEDGE } from "../../src/mailer/sampledge.catalogue.js";

const run = promisify(execFile);
const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const ROOT = resolve(process.cwd(), "../..");

const received: { to: string[]; raw: string }[] = [];
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, session, cb) {
    const chunks: Buffer[] = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => { received.push({ to: session.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(chunks).toString() }); cb(null, "2.0.0 Ok: queued as SDG" as any); });
  },
});

const dns = new FakeDns();
let base = "", apiRoot = "", close: () => Promise<void>, db: pg.Client, worker: DeliveryWorker;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const config: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: true,
  };
  db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  apiRoot = (await app.getUrl()).replace("[::1]", "127.0.0.1");
  base = apiRoot + "/v1";
  worker = app.get(DeliveryWorker);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const S: Record<string, any> = {};

test("setup: admin, organisation, a verified domain and a member who can only view", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "admin@fr.example", name: "Admin", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "sampledge.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin)).body.verified, true);
  S.viewer = (await call("POST", "/auth/register", undefined, { email: "viewer@fr.example", name: "Viewer", password: "a long enough passphrase" })).body.token;
  const viewerId = (await db.query("SELECT id FROM users WHERE email = 'viewer@fr.example'")).rows[0].id;
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')", [S.org, viewerId]);
});

test("the catalogue lists every product, none connected yet, with each template's variables", async () => {
  const r = await call("GET", `/orgs/${S.org}/sampledge`, S.admin);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.map((p: any) => p.id), SAMPLEDGE.map((p) => p.id));
  assert.equal(r.body.length, 13);
  assert.ok(r.body.every((p: any) => p.module === null && p.templates.every((t: any) => t.state === "missing")));
  const mho = r.body.find((p: any) => p.id === "myhealthopinions");
  assert.equal(mho.enhancedPrivacy, true);
  const verify = r.body[0].templates.find((t: any) => t.slug === "verify-email");
  assert.deepEqual(verify.variables, ["code", "minutes", "name"]);
  assert.equal(verify.kind, "otp");

  const s = await call("GET", `/orgs/${S.org}/sampledge/talk2tax/starters/invoice-issued`, S.admin);
  assert.equal(s.status, 200);
  assert.match(s.body.html, /href="\{\{invoice_url\}\}"/);
  assert.match(s.body.text, /View and pay: \{\{invoice_url\}\}/);
  assert.equal((await call("GET", `/orgs/${S.org}/sampledge/nope/starters/x`, S.admin)).status, 404);
});

test("starter templates are valid: OTPs carry the code, health mail names no topic", () => {
  for (const p of SAMPLEDGE) for (const t of p.templates) {
    if (t.kind === "otp") assert.ok(t.code, `${p.id}/${t.slug} shows the code`);
    if (t.button) assert.match(t.button.url, /_url$/, `${p.id}/${t.slug} button points at a URL variable`);
  }
  const mho = SAMPLEDGE.find((p) => p.id === "myhealthopinions")!;
  for (const t of mho.templates) assert.doesNotMatch(t.subject + t.body.join(" "), /\{\{(survey_topic|study_name|condition)\}\}/);
});

test("connecting needs a manager role and a verified sending domain", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/sampledge/samptrek/connect`, S.viewer, { fromEmail: "projects@sampledge.example" })).status, 403);
  assert.equal((await call("POST", `/orgs/${S.org}/sampledge/samptrek/connect`, S.admin, { fromEmail: "projects@elsewhere.example" })).body.error, "unknown_domain");
  assert.equal((await call("POST", `/orgs/${S.org}/sampledge/samptrek/connect`, S.admin, { fromEmail: "projects@sampledge.example", webhookUrl: "ftp://x" })).status, 400);
  assert.equal((await call("GET", `/orgs/${S.org}/modules`, S.admin)).body.length, 0, "a refused webhook leaves nothing behind");
});

test("connect creates the module, installs every starter template, and hands out a key once", async () => {
  const r = await call("POST", `/orgs/${S.org}/sampledge/samptrek/connect`, S.admin, { fromEmail: "projects@sampledge.example", key: { allowedIps: ["127.0.0.1/32"] } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.module.slug, "samptrek");
  assert.deepEqual(r.body.installedTemplates, SAMPLEDGE.find((p) => p.id === "samptrek")!.templates.map((t) => t.slug));
  assert.match(r.body.key.key, /^smk_/);
  S.trekKey = r.body.key.key; S.trekModule = r.body.module.id;

  const again = await call("POST", `/orgs/${S.org}/sampledge/samptrek/connect`, S.admin, { fromEmail: "projects@sampledge.example" });
  assert.equal(again.status, 409); assert.equal(again.body.error, "already_connected");

  const list = (await call("GET", `/orgs/${S.org}/sampledge`, S.admin)).body;
  const trek = list.find((p: any) => p.id === "samptrek");
  assert.equal(trek.module.active_keys, 1);
  assert.ok(trek.templates.every((t: any) => t.state === "current"));
  const mods = (await call("GET", `/orgs/${S.org}/modules`, S.admin)).body;
  assert.equal(mods[0].product, "samptrek");

  const audit = await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action = 'sampledge.connected'", [S.org]);
  assert.equal(audit.rowCount, 1);
});

test("an edited template shows as customised and Restore brings the catalogue version back", async () => {
  const t = (await call("GET", `/orgs/${S.org}/modules/${S.trekModule}/templates`, S.admin)).body.find((x: any) => x.slug === "task-assigned");
  await call("PUT", `/orgs/${S.org}/modules/${S.trekModule}/templates/task-assigned`, S.admin, { kind: t.kind, subject: "Task: {{task_title}}", html: t.html, text: t.text });
  await db.query("DELETE FROM mail_templates WHERE module_id = $1 AND slug = 'project-completed'", [S.trekModule]);
  let trek = (await call("GET", `/orgs/${S.org}/sampledge`, S.admin)).body.find((p: any) => p.id === "samptrek");
  assert.equal(trek.templates.find((x: any) => x.slug === "task-assigned").state, "customised");
  assert.equal(trek.templates.find((x: any) => x.slug === "project-completed").state, "missing");

  const keep = await call("POST", `/orgs/${S.org}/sampledge/samptrek/templates/sync`, S.admin, {});
  assert.deepEqual(keep.body.changed, ["project-completed"], "sync adds missing templates but keeps edits");
  const restored = await call("POST", `/orgs/${S.org}/sampledge/samptrek/templates/sync`, S.admin, { restore: ["task-assigned"] });
  assert.deepEqual(restored.body.changed, ["task-assigned"]);
  assert.ok(restored.body.templates.every((x: any) => x.state === "current"));
  assert.equal((await call("POST", `/orgs/${S.org}/sampledge/samptrek/templates/sync`, S.admin, { restore: ["nope"] })).status, 400);
  assert.equal((await call("POST", `/orgs/${S.org}/sampledge/talk2tax/templates/sync`, S.admin, {})).body.error, "not_connected");
});

test("an existing module, like the MyFrequentRewards OTP pilot, can be adopted without losing its templates", async () => {
  const pilot = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "mfr-otp", name: "MyFrequentRewards OTP", fromEmail: "verify@sampledge.example", fromName: "My Frequent Rewards", hourlyLimit: 100, dailyLimit: 1000 })).body;
  await call("PUT", `/orgs/${S.org}/modules/${pilot.id}/templates/verify-email`, S.admin, { kind: "otp", subject: "Code {{code}}", html: "<p>{{code}}</p>", text: "{{code}}" });
  const r = await call("POST", `/orgs/${S.org}/sampledge/myfrequentrewards/connect`, S.admin, { fromEmail: "verify@sampledge.example", existingModuleId: pilot.id });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.module.slug, "mfr-otp");
  assert.ok(!r.body.installedTemplates.includes("verify-email"), "the pilot's own template is kept");
  assert.ok(r.body.installedTemplates.includes("reward-credited"));
  assert.equal(r.body.key, null);
  assert.equal((await call("POST", `/orgs/${S.org}/sampledge/samptrek/connect`, S.admin, { fromEmail: "x@sampledge.example", existingModuleId: pilot.id })).status, 409);
});

test("sends through a starter template reach the relay with the product's branding", async () => {
  received.length = 0;
  const s = await call("POST", "/send", S.trekKey, { to: "pm@client.example", template: "task-assigned", idempotency_key: "trek-task-0001",
    vars: { name: "Ravi", assigned_by: "Meera", task_title: "Check quotas <today>", project_name: "Brand Health W3", due_date: "12 Dec", task_url: "https://samptrek.example/t/42" } });
  assert.equal(s.status, 202, JSON.stringify(s.body));
  await worker.tick();
  assert.equal(received.length, 1);
  assert.match(received[0].raw, /^Subject: New task: Check quotas <today>/m);
  assert.doesNotMatch(received[0].raw, /^List-Unsubscribe/m, "one-to-one mail has no unsubscribe header");
  const stored = (await db.query("SELECT html, text_body FROM messages WHERE id = $1", [s.body.id])).rows[0];
  assert.match(stored.html, /Check quotas &lt;today&gt;/, "values are escaped in HTML");
  assert.match(stored.html, /href="https:\/\/samptrek\.example\/t\/42"/);
  assert.match(stored.text_body, /View the task: https:\/\/samptrek\.example\/t\/42/);
});

test("MyHealthOpinions: bodies are erased once a message is finished, including suppressed ones", async () => {
  const r = await call("POST", `/orgs/${S.org}/sampledge/myhealthopinions/connect`, S.admin, { fromEmail: "panel@sampledge.example", key: { allowedIps: [] } });
  assert.equal(r.status, 201); assert.equal(r.body.module.redact_bodies, true);
  const key = r.body.key.key;
  const vars = { name: "Asha", minutes: "15", reward: "₹150", study_url: "https://mho.example/s/9", unsubscribe_url: "https://mho.example/u/x" };
  const s = await call("POST", "/send", key, { to: "asha@patient.example", template: "study-invitation", vars, idempotency_key: "mho-inv-0001" });
  const before = (await db.query("SELECT length(html) AS n FROM messages WHERE id = $1", [s.body.id])).rows[0];
  assert.ok(before.n > 100, "kept until it's sent");
  received.length = 0;
  await worker.tick();
  assert.equal(received.length, 1);
  const after = (await db.query("SELECT html, text_body, status FROM messages WHERE id = $1", [s.body.id])).rows[0];
  assert.deepEqual([after.status, after.html, after.text_body], ["accepted", "", ""]);
  assert.match(received[0].raw, /^List-Unsubscribe: <https:\/\/mho\.example\/u\/x>/m, "invitations get a one-click unsubscribe");
  assert.match(received[0].raw, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click/m);

  await call("POST", `/orgs/${S.org}/suppressions`, S.admin, { email: "gone@patient.example" });
  const sup = await call("POST", "/send", key, { to: "gone@patient.example", template: "study-invitation", vars, idempotency_key: "mho-inv-0002" });
  assert.equal(sup.body.status, "suppressed");
  assert.equal((await db.query("SELECT html FROM messages WHERE id = $1", [sup.body.id])).rows[0].html, "");

  const trek = (await db.query("SELECT length(html) AS n FROM messages WHERE template_slug = 'task-assigned'")).rows[0];
  assert.ok(trek.n > 100, "other products keep their bodies");
});

async function client(cmd: string, args: string[], key: string) {
  try {
    const { stdout } = await run(cmd, args, { env: { ...process.env, SAMPMAIL_API_URL: apiRoot, SAMPMAIL_API_KEY: key }, timeout: 30_000 });
    return JSON.parse(stdout.trim().split("\n").pop()!);
  } catch (e: any) {
    if (e.stdout) return JSON.parse(String(e.stdout).trim().split("\n").pop()!);
    throw e;
  }
}
const has = async (bin: string) => run(bin, ["--version"]).then(() => true, () => false);

test("the Node, Python and PHP clients send through the real API", async () => {
  const r = await call("POST", `/orgs/${S.org}/sampledge/talk2tax/connect`, S.admin, { fromEmail: "billing@sampledge.example", key: {} });
  const key = r.body.key.key;
  const vars = JSON.stringify({ name: "Kiran", code: "", minutes: "10" });
  const clients: [string, string, string[]][] = [
    ["node", process.execPath, ["--experimental-strip-types", "--no-warnings", resolve(ROOT, "packages/sampmail-node/examples/send.ts")]],
    ["python", "python3", [resolve(ROOT, "packages/sampmail-python/sampmail.py")]],
    ["php", "php", [resolve(ROOT, "packages/sampmail-php/src/SampMail.php")]],
  ];
  let ran = 0;
  for (const [name, bin, args] of clients) {
    if (bin !== process.execPath && !(await has(bin))) { console.log(`# ${name} isn't installed here; skipped`); continue; }
    assert.ok(existsSync(args[args.length - 1]));
    const v = vars.replace('"code":""', `"code":"${name.length}${name.length}4913"`);
    const ok = await client(bin, [...args, `${name}@client.example`, "verify-email", v], key);
    assert.equal(ok.status, "queued", `${name}: ${JSON.stringify(ok)}`);
    assert.equal(ok.duplicate, false);
    const dup = await client(bin, [...args, `${name}@client.example`, "verify-email", v], key);
    assert.equal(dup.id, ok.id, `${name}: the same code isn't sent twice`);
    const bad = await client(bin, [...args, `${name}@client.example`, "verify-email", "{}"], key);
    assert.deepEqual([bad.error, bad.canFallBack], ["missing_variables", false], `${name}: ${JSON.stringify(bad)}`);
    const paused = await client(bin, [...args, `${name}@client.example`, "verify-email", v], "smk_not_a_real_key");
    assert.deepEqual([paused.error, paused.canFallBack], ["unauthenticated", false]);
    ran++;
  }
  assert.ok(ran >= 1);
  received.length = 0;
  await worker.tick();
  assert.equal(received.length, ran);
});

test("Cloud servers don't offer Sampledge products", async () => {
  const cloud = await createApp({ databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "cloud", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" }, relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: true } as Config, dns);
  await cloud.listen(0, "127.0.0.1");
  try {
    const u = (await cloud.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
    const login = await (await fetch(u + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@fr.example", password: "a long enough passphrase" }) })).json();
    const r = await fetch(`${u}/orgs/${S.org}/sampledge`, { headers: { authorization: `Bearer ${login.token}` } });
    assert.equal(r.status, 404);
  } finally { await cloud.close(); }
});

test("the setup script connects a product and prints its settings once", async () => {
  const env = { ...process.env, SAMPMAIL_API: apiRoot, ADMIN_EMAIL: "admin@fr.example", ADMIN_PASSWORD: "a long enough passphrase", ORG: S.org };
  const script = resolve(process.cwd(), "scripts/sampledge-setup.mjs");
  const list = await run(process.execPath, [script], { env: { ...env, PRODUCT: "list" } });
  assert.match(list.stdout, /samptrek\s+connected \(samptrek, projects@sampledge\.example\)/);
  assert.match(list.stdout, /sampcode\s+not connected/);

  const first = await run(process.execPath, [script], { env: { ...env, PRODUCT: "sampcode", FROM_EMAIL: "qa@sampledge.example", KEY_ALLOWED_IPS: "127.0.0.1/32" } });
  assert.match(first.stdout, /Connected Sampcode as module sampcode\. Templates added: verify-email, password-reset, test-request, qa-report, technical-alert\./);
  const key1 = /SAMPMAIL_API_KEY=(smk_\S+)/.exec(first.stdout)![1];
  assert.equal((await call("POST", "/send", key1, { to: "qa@client.example", template: "qa-report", idempotency_key: "qa-report-0001", vars: { name: "R", project_name: "P", issues_found: "0", report_url: "https://x.example/r" } })).status, 202, "the new key works");

  const again = await run(process.execPath, [script], { env: { ...env, PRODUCT: "sampcode", FROM_EMAIL: "qa@sampledge.example" } });
  assert.match(again.stdout, /already connected as module sampcode; creating a new key/);
  assert.notEqual(/SAMPMAIL_API_KEY=(smk_\S+)/.exec(again.stdout)![1], key1);
});
