/**
 * Workflow builder end to end: branches on opens, contact fields and forward jumps, setting a field, ending early,
 * the shape rules (branches only go forward), and drafting a workflow from a description on SampMail's own model
 * server (a stub here).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { AutomationWorker, parseWorkflow } from "../../src/automation/automation.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { startAiStub } from "../ai-stub.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false, onData(stream, _s, cb) { stream.resume(); stream.on("end", () => cb()); } });
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, worker: AutomationWorker, stub: Awaited<ReturnType<typeof startAiStub>>;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  stub = await startAiStub("qwen2.5-14b-instruct");
  const cfg: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 9), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1",
    ai: { baseUrl: stub.url, model: "qwen2.5-14b-instruct", apiKey: null, timeoutMs: 2000, monthlyRequests: 100 },
  } as Config;
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(AutomationWorker);
  close = () => app.close();
});
after(async () => { await close?.(); await stub?.close(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const due = () => db.query("UPDATE automation_runs SET next_at = now() - interval '1 second' WHERE status = 'active'");
const run = async (email: string) => (await db.query("SELECT r.step, r.status, r.stop_reason, (SELECT array_agg(detail ORDER BY id) FROM automation_events WHERE run_id = r.id) AS events FROM automation_runs r WHERE email = $1", [email])).rows[0];

test("setup", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "kunal@fr.example", name: "Kunal Sharma", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "news.fr.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "flows", name: "Flows", fromEmail: "hello@news.fr.example", fromName: "FR", hourlyLimit: 1000, dailyLimit: 10000 })).body.id;
  S.list = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Panel members" })).body.id;
});

const flow = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ name: "Welcome flow", moduleId: S.mod, trigger: { type: "list_joined", listId: S.list }, steps, ...extra });

test("shape rules: branches only go forward, open checks need an earlier email and counting on", async () => {
  const email = { type: "email", subject: "Welcome", html: "<p>Hi</p>" };
  let r = await call("POST", `/orgs/${S.org}/automations`, S.admin, flow([email, { type: "condition", check: "opened", yes: 0 }]));
  assert.equal(r.status, 400); assert.equal(r.body.fields[0].field, "steps.1.yes"); assert.match(r.body.message, /later step/);
  r = await call("POST", `/orgs/${S.org}/automations`, S.admin, flow([email, { type: "condition", check: "opened", no: 9 }]));
  assert.match(r.body.message, /doesn't exist/);
  r = await call("POST", `/orgs/${S.org}/automations`, S.admin, flow([{ type: "condition", check: "opened" }, email]));
  assert.match(r.body.message, /email to the person before/);
  r = await call("POST", `/orgs/${S.org}/automations`, S.admin, flow([email, { type: "condition", check: "clicked" }], { track: false }));
  assert.match(r.body.message, /Switch counting on/);
});

test("branching on opens: openers are tagged and skip the reminder; others get it and finish at the end step", async () => {
  const a = await call("POST", `/orgs/${S.org}/automations`, S.admin, flow([
    { type: "email", subject: "Welcome, {{first_name}}", html: "<p>Hi {{first_name}} from {{field_country}}</p><p><a href=\"https://panel.example/start\">Start</a></p>" },
    { type: "wait", amount: 2, unit: "days" },
    { type: "condition", check: "opened", yes: 5, no: "next" },
    { type: "email", subject: "Did you see our welcome?", html: "<p>Reminder</p>" },
    { type: "end" },
    { type: "set_field", field: "stage", value: "engaged" },
    { type: "condition", check: "field_equals", field: "country", value: "india", yes: "next", no: "end" },
    { type: "email", to: "team@fr.example", subject: "Engaged Indian panellist: {{email}}", html: "<p>{{email}}</p>" },
  ]));
  assert.equal(a.status, 201, JSON.stringify(a.body)); S.flow = a.body.id;
  assert.equal(a.body.steps[2].no, "next"); assert.equal(a.body.track, true);
  assert.equal((await call("POST", `/orgs/${S.org}/automations/${S.flow}/status`, S.admin, { status: "active" })).status, 200);
  const csv = "email,name,country\nanita@p.example,Anita,India\nravi@p.example,Ravi,India\njohn@p.example,John,USA\n";
  assert.equal((await call("POST", `/orgs/${S.org}/lists/${S.list}/import`, S.admin, { csv, fileName: "p.csv", consent: true })).body.automationsStarted, 3);
  await worker.tick();
  const welcome = (await db.query("SELECT to_email, html FROM messages WHERE automation_id = $1 ORDER BY to_email", [S.flow])).rows;
  assert.equal(welcome.length, 3);
  assert.match(welcome[0].html, /Hi Anita from India/); assert.match(welcome[0].html, /\/v1\/t\/c\/.*\/v1\/t\/o\//s, "links and pixel tracked");
  // Anita and John open it (John from the USA), Ravi doesn't.
  await db.query("UPDATE messages SET opened_at = now() WHERE automation_id = $1 AND to_email IN ('anita@p.example', 'john@p.example')", [S.flow]);
  await due(); await worker.tick();
  const [anita, ravi, john] = [await run("anita@p.example"), await run("ravi@p.example"), await run("john@p.example")];
  assert.equal(anita.status, "completed"); assert.ok(anita.events.includes("Yes: opened an email from this workflow, so go to step 6."));
  assert.ok(anita.events.includes("Set stage to “engaged”."));
  assert.equal(ravi.status, "completed"); assert.ok(ravi.events.includes("No: opened an email from this workflow, so carry on.")); assert.ok(ravi.events.includes("Reached the end."));
  assert.equal(john.status, "completed"); assert.ok(john.events.includes("Finished (branch)."));
  const subjects = (await db.query("SELECT to_email, subject FROM messages WHERE automation_id = $1 AND subject NOT LIKE 'Welcome%' ORDER BY to_email", [S.flow])).rows;
  assert.deepEqual(subjects, [{ to_email: "ravi@p.example", subject: "Did you see our welcome?" }, { to_email: "team@fr.example", subject: "Engaged Indian panellist: anita@p.example" }]);
  const attrs = (await db.query("SELECT email, attributes->>'stage' AS stage FROM contacts ORDER BY email")).rows;
  assert.deepEqual(attrs.map((x) => x.stage), ["engaged", "engaged", null]);
  const st = (await call("GET", `/orgs/${S.org}/automations/${S.flow}`, S.admin)).body.stats;
  assert.equal(st.opened, 2); assert.equal(st.reachedByStep["5"], 2); assert.equal(st.reachedByStep["3"], 1);
});

test("old workflows keep working: a failed check still stops the person", async () => {
  const a = (await call("POST", `/orgs/${S.org}/automations`, S.admin, { name: "Event flow", moduleId: S.mod, trigger: { type: "event", event: "order.paid" },
    steps: [{ type: "condition", check: "data_equals", field: "plan", value: "pro" }, { type: "email", subject: "Thanks", html: "<p>Thanks</p>" }] })).body;
  await call("POST", `/orgs/${S.org}/automations/${a.id}/status`, S.admin, { status: "active" });
  await call("POST", `/orgs/${S.org}/automations/${a.id}/enroll`, S.admin, { email: "free@p.example", data: { plan: "free" } });
  await worker.tick();
  const r = await run("free@p.example");
  assert.equal(r.status, "stopped"); assert.equal(r.stop_reason, "plan wasn't “pro”.");
});

test("from a description: the model's JSON is checked, lists matched by name, scripts removed; nothing is saved", async () => {
  const before = (await db.query("SELECT count(*)::int AS n FROM automations")).rows[0].n;
  const d = await call("POST", `/orgs/${S.org}/automations/from-text`, S.admin, { text: "When someone joins “panel members”, welcome them, wait 3 days, and remind them if they didn't open it." });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.body.trigger.listId, S.list); assert.equal(d.body.moduleId, S.mod); assert.equal(d.body.steps.length, 5);
  assert.ok(!d.body.steps[0].html.includes("<script")); assert.match(d.body.notes.at(-1), /Check every step/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM automations")).rows[0].n, before);
  assert.match(stub.requests.at(-1)!.messages[0].content, /"Panel members"/, "the model is told the list names");
  const saved = await call("POST", `/orgs/${S.org}/automations`, S.admin, d.body);
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const none = await call("POST", `/orgs/${S.org}/automations/from-text`, S.admin, { text: "When someone joins “Customers”, say hello to them." });
  assert.match(none.body.notes[0], /no list called “Customers”/);
  assert.equal((await call("POST", `/orgs/${S.org}/automations/from-text`, S.admin, { text: "nonsense nonsense nonsense" })).body.error, "ai_unclear");
  const loop = await call("POST", `/orgs/${S.org}/automations/from-text`, S.admin, { text: "make a loop that never ends" });
  assert.equal(loop.status, 422); assert.match(loop.body.message, /later step/);
  await db.query("UPDATE organisations SET ai_enabled = false");
  assert.equal((await call("POST", `/orgs/${S.org}/automations/from-text`, S.admin, { text: "When someone joins, welcome them." })).body.error, "ai_off");
});

test("parseWorkflow: answers without JSON or with bad steps are refused with a reason", () => {
  assert.deepEqual(parseWorkflow("no"), { ok: false, problem: "no workflow in the answer" });
  assert.equal(parseWorkflow("{bad json}").ok, false);
  const r = parseWorkflow(JSON.stringify({ name: "x", trigger: { type: "event", event: "a.b" }, steps: [{ type: "wait", amount: 0, unit: "days" }] }));
  assert.equal(r.ok, false); assert.match((r as { problem: string }).problem, /steps\.0\.amount/);
});
