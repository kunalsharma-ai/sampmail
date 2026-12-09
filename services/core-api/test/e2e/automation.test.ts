/**
 * Automation end to end: real API, PostgreSQL and an SMTP server as the relay. List-joined and event-triggered
 * automations, waits, checks, team notifications, unsubscribing, once-per-person, sender limits, pausing.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { simpleParser } from "mailparser";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import { AutomationWorker } from "../../src/automation/automation.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const received: { to: string; subject: string; raw: string }[] = [];
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, s, cb) {
    const c: Buffer[] = []; stream.on("data", (x) => c.push(x));
    stream.on("end", async () => { const raw = Buffer.concat(c); const m = await simpleParser(raw); received.push({ to: s.envelope.rcptTo[0].address, subject: m.subject ?? "", raw: raw.toString() }); cb(); });
  },
});
const dns = new FakeDns();
let base = "", root = "", close: () => Promise<void>, db: pg.Client, delivery: DeliveryWorker, worker: AutomationWorker;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 5), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1",
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  root = (await app.getUrl()).replace("[::1]", "127.0.0.1"); base = root + "/v1";
  delivery = app.get(DeliveryWorker); worker = app.get(AutomationWorker);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const settle = async () => { await worker.tick(); await new Promise((r) => setTimeout(r, 50)); while (await delivery.tick()); await new Promise((r) => setTimeout(r, 100)); };
const fastForward = (aid: string) => db.query("UPDATE automation_runs SET next_at = now() WHERE automation_id = $1 AND status = 'active'", [aid]);
const unsubLink = (raw: string) => /^List-Unsubscribe: <http:\/\/127\.0\.0\.1:1([^>]+)>/mi.exec(raw.split(/\r\n\r\n/)[0].replace(/\r\n[ \t]+/g, " "))![1];

test("setup: organisation, sender, list and an API key", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "kunal@fr.example", name: "Kunal", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "panel.fr.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "lifecycle", name: "Lifecycle", fromEmail: "hello@panel.fr.example", fromName: "Turn2Opinion", hourlyLimit: 1000, dailyLimit: 10000 })).body.id;
  S.key = (await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "T2O" })).body.key;
  S.list = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "New panellists" })).body.id;
});

const WELCOME = { name: "Welcome series", moduleId: "", trigger: { type: "list_joined", listId: "" }, steps: [
  { type: "email", subject: "Welcome, {{first_name}}", html: "<p>Glad you're here, {{first_name}}.</p>" },
  { type: "email", to: "ops@fr.example", subject: "New panellist: {{email}}", html: "<p>{{name}} joined.</p>" },
  { type: "wait", amount: 2, unit: "days" },
  { type: "condition", check: "subscribed" },
  { type: "email", subject: "Survey tips for you", html: "<p>Here are some tips.</p>" },
] };

test("validation: placeholders, checks that fit the trigger, at least one email", async () => {
  const w = { ...WELCOME, moduleId: S.mod, trigger: { type: "list_joined", listId: S.list } };
  assert.equal((await call("POST", `/orgs/${S.org}/automations`, S.admin, { ...w, steps: [{ type: "email", subject: "x", html: "{{code}}" }] })).body.error, "invalid_step");
  assert.equal((await call("POST", `/orgs/${S.org}/automations`, S.admin, { ...w, steps: [{ type: "wait", amount: 1, unit: "days" }] })).body.error, "no_email_step");
  assert.equal((await call("POST", `/orgs/${S.org}/automations`, S.admin, { ...w, trigger: { type: "event", event: "user.registered" }, steps: [{ type: "condition", check: "subscribed" }, { type: "email", subject: "x", html: "x" }] })).body.error, "invalid_step");
  assert.equal((await call("POST", `/orgs/${S.org}/automations`, S.admin, { ...w, trigger: { type: "event", event: "Bad Event!" } })).status, 400);
  const a = await call("POST", `/orgs/${S.org}/automations`, S.admin, w);
  assert.equal(a.status, 201, JSON.stringify(a.body)); assert.equal(a.body.status, "draft"); S.welcome = a.body.id;
});

test("list automation: starts when people join, emails, notifies the team, waits, checks, finishes", async () => {
  // Not switched on yet: joining starts nothing.
  assert.equal((await call("POST", `/orgs/${S.org}/lists/${S.list}/members`, S.admin, { email: "early@p.example", name: "Early", consent: true })).body.automationsStarted, 0);
  assert.equal((await call("POST", `/orgs/${S.org}/automations/${S.welcome}/status`, S.admin, { status: "active" })).body.status, "active");
  assert.equal((await call("PATCH", `/orgs/${S.org}/automations/${S.welcome}`, S.admin, { ...WELCOME, moduleId: S.mod, trigger: { type: "list_joined", listId: S.list } })).status, 409, "pause before editing");
  const imp = await call("POST", `/orgs/${S.org}/lists/${S.list}/import`, S.admin, { csv: "email,name\nanita@p.example,Anita Rao\nravi@p.example,Ravi Kumar\n", fileName: "new.csv", consent: true });
  assert.equal(imp.body.automationsStarted, 2);
  await settle();
  const toAnita = received.filter((r) => r.to === "anita@p.example");
  assert.deepEqual(toAnita.map((r) => r.subject), ["Welcome, Anita"]);
  assert.match(toAnita[0].raw, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click/m);
  assert.deepEqual(received.filter((r) => r.to === "ops@fr.example").map((r) => r.subject).sort(), ["New panellist: anita@p.example", "New panellist: ravi@p.example"]);
  assert.doesNotMatch(received.find((r) => r.to === "ops@fr.example")!.raw, /List-Unsubscribe/, "team notifications carry no unsubscribe link");
  let runs = (await call("GET", `/orgs/${S.org}/automations/${S.welcome}/runs`, S.admin)).body;
  assert.deepEqual(runs.map((r: any) => [r.status, r.step]), [["active", 3], ["active", 3]], "both waiting after the 2-day wait");

  // Ravi unsubscribes through the link in the welcome email: his run stops, and he's off the list.
  const ravi = received.find((r) => r.to === "ravi@p.example")!;
  const res = await fetch(root + unsubLink(ravi.raw), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
  assert.equal(res.status, 200); assert.match(await res.text(), /Turn2Opinion|New panellists/);

  await fastForward(S.welcome); await settle();
  assert.deepEqual(received.filter((r) => r.to === "anita@p.example").map((r) => r.subject), ["Welcome, Anita", "Survey tips for you"]);
  assert.deepEqual(received.filter((r) => r.to === "ravi@p.example").map((r) => r.subject), ["Welcome, Ravi"]);
  runs = (await call("GET", `/orgs/${S.org}/automations/${S.welcome}/runs`, S.admin)).body;
  const byEmail = Object.fromEntries(runs.map((r: any) => [r.email, r]));
  assert.equal(byEmail["anita@p.example"].status, "completed"); assert.equal(byEmail["ravi@p.example"].status, "stopped");
  const detail = (await call("GET", `/orgs/${S.org}/automations/${S.welcome}/runs/${byEmail["anita@p.example"].id}`, S.admin)).body;
  assert.deepEqual(detail.events.map((e: any) => e.type), ["started", "emailed", "emailed", "waiting", "checked", "emailed", "completed"]);
  const a = (await call("GET", `/orgs/${S.org}/automations/${S.welcome}`, S.admin)).body;
  assert.deepEqual([a.stats.completed, a.stats.stopped, a.stats.accepted], [1, 1, 5]);

  // Once per person: leaving and re-joining doesn't start it again.
  const anitaId = (await call("GET", `/orgs/${S.org}/lists/${S.list}/members?q=anita`, S.admin)).body.members[0].id;
  await call("DELETE", `/orgs/${S.org}/lists/${S.list}/members/${anitaId}`, S.admin);
  assert.equal((await call("POST", `/orgs/${S.org}/lists/${S.list}/members`, S.admin, { email: "anita@p.example", consent: true })).body.automationsStarted, 0);
});

test("event automation: apps start it with an API key; data in placeholders and checks; unsubscribe stops only this automation", async () => {
  const ev = await call("POST", `/orgs/${S.org}/automations`, S.admin, { name: "Registration", moduleId: S.mod, trigger: { type: "event", event: "user.registered" }, steps: [
    { type: "email", subject: "Your panel ID is {{panel_id}}", html: "<p>Hi {{first_name}}, your ID is {{panel_id}}.</p>" },
    { type: "condition", check: "data_equals", field: "country", value: "IN" },
    { type: "email", subject: "Rewards in India", html: "<p>Redeem in rupees.</p>" },
  ] });
  assert.equal(ev.status, 201, JSON.stringify(ev.body)); S.ev = ev.body.id;
  assert.equal((await call("POST", "/events", S.key, { event: "user.registered", email: "meera@p.example", name: "Meera" })).body.started, 0, "not active yet");
  await call("POST", `/orgs/${S.org}/automations/${S.ev}/status`, S.admin, { status: "active" });
  assert.equal((await call("POST", "/events", "smk_wrong", { event: "user.registered", email: "x@p.example" })).status, 401);
  assert.equal((await call("POST", "/events", S.admin, { event: "user.registered", email: "x@p.example" })).status, 401, "user sessions can't post events");
  const e1 = await call("POST", "/events", S.key, { event: "user.registered", email: "priya@p.example", name: "Priya S", data: { panel_id: "P-1001", country: "IN" } });
  assert.equal(e1.status, 202); assert.equal(e1.body.started, 1);
  await call("POST", "/events", S.key, { event: "user.registered", email: "john@p.example", name: "John", data: { panel_id: "P-1002", country: "US" } });
  await settle();
  // Sorted: the test SMTP server records messages after parsing them, so arrival order isn't fixed.
  assert.deepEqual(received.filter((r) => r.to === "priya@p.example").map((r) => r.subject).sort(), ["Rewards in India", "Your panel ID is P-1001"]);
  assert.deepEqual(received.filter((r) => r.to === "john@p.example").map((r) => r.subject), ["Your panel ID is P-1002"]);
  const runs = (await call("GET", `/orgs/${S.org}/automations/${S.ev}/runs`, S.admin)).body;
  assert.equal(runs.find((r: any) => r.email === "john@p.example").stop_reason, "country wasn't “IN”.");

  // John unsubscribes: only this automation stops for him; his transactional mail isn't suppressed.
  const john = received.find((r) => r.to === "john@p.example")!;
  const ask = await fetch(root + unsubLink(john.raw)); assert.match(await ask.text(), /“Registration”/);
  await fetch(root + unsubLink(john.raw), { method: "POST" });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM suppressions WHERE email = 'john@p.example'")).rows[0].n, 0);
  await call("POST", `/orgs/${S.org}/automations/${S.ev}/status`, S.admin, { status: "paused" });
  await call("PATCH", `/orgs/${S.org}/automations/${S.ev}`, S.admin, { name: "Registration", moduleId: S.mod, trigger: { type: "event", event: "user.registered" }, oncePerContact: false, steps: [{ type: "email", subject: "Hello {{name}}", html: "<p>Hello</p>" }] });
  await call("POST", `/orgs/${S.org}/automations/${S.ev}/status`, S.admin, { status: "active" });
  assert.equal((await call("POST", "/events", S.key, { event: "user.registered", email: "john@p.example" })).body.started, 0, "opted out");
  assert.equal((await call("POST", "/events", S.key, { event: "user.registered", email: "priya@p.example" })).body.started, 1, "repeats allowed now");
  // Manual start from the app, for trying it out.
  assert.equal((await call("POST", `/orgs/${S.org}/automations/${S.ev}/enroll`, S.admin, { email: "test@fr.example", name: "Tester" })).body.started, 1);
});

test("limits, pausing and stopping someone", async () => {
  // Sender out of room this hour: the email waits instead of being dropped.
  const used = (await db.query("SELECT count(*)::int AS n FROM messages WHERE module_id = $1", [S.mod])).rows[0].n;
  await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { hourlyLimit: used });
  await call("POST", "/events", S.key, { event: "user.registered", email: "late@p.example" });
  await settle();
  assert.ok(!received.some((r) => r.to === "late@p.example"));
  const late = (await call("GET", `/orgs/${S.org}/automations/${S.ev}/runs?status=active`, S.admin)).body.find((r: any) => r.email === "late@p.example");
  assert.equal(late.step, 0); assert.ok(new Date(late.next_at).getTime() > Date.now() + 60_000, "retried in a few minutes");
  await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { hourlyLimit: 1000 });

  // Paused: nobody moves on.
  await call("POST", `/orgs/${S.org}/automations/${S.ev}/status`, S.admin, { status: "paused" });
  await fastForward(S.ev); await settle();
  assert.ok(!received.some((r) => r.to === "late@p.example"));
  assert.equal((await call("POST", "/events", S.key, { event: "user.registered", email: "never@p.example" })).body.started, 0, "paused automations don't start");
  await call("POST", `/orgs/${S.org}/automations/${S.ev}/status`, S.admin, { status: "active" });
  assert.equal((await call("DELETE", `/orgs/${S.org}/automations/${S.ev}`, S.admin)).status, 409);
  const stop = await call("POST", `/orgs/${S.org}/automations/${S.ev}/runs/${late.id}/stop`, S.admin);
  assert.equal(stop.status, 200);
  await fastForward(S.ev); await settle();
  assert.ok(!received.some((r) => r.to === "late@p.example"), "stopped people get nothing");
});
