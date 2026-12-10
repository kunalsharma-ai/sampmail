/**
 * Developer tools end to end: sandbox keys and the transactional simulator, the end-to-end trace, failed-event replay
 * for messages and webhooks, the preflight scanner (with a stand-in Rspamd and real link checks) and SLA monitoring.
 * Real API, real PostgreSQL, a real SMTP server as the relay and a real HTTP server as the module's webhook.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:http";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import { WebhookService } from "../../src/mailer/webhooks.js";
import { SimulatorWorker } from "../../src/devtools/simulator.js";
import { SlaWorker } from "../../src/devtools/sla.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

let rejectAll = false;
const received: string[] = [];
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onRcptTo(addr, _s, cb) {
    if (addr.address.startsWith("nobody@")) { const e: any = new Error("5.1.1 User unknown"); e.responseCode = 550; return cb(e); }
    if (rejectAll) { const e: any = new Error("5.7.1 Relaying temporarily refused by policy"); e.responseCode = 554; return cb(e); }
    cb();
  },
  onData(stream, session, cb) { stream.on("data", () => {}); stream.on("end", () => { received.push(session.envelope.rcptTo[0].address); cb(); }); },
});

let hookStatus = 200;
const hookHits: any[] = [];
const hookServer: Server = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => { hookHits.push(JSON.parse(body)); res.statusCode = hookStatus; res.end("ok"); });
});
// Stand-in for Rspamd's controller and for the web pages an email links to.
const rspamdCalls: string[] = [];
const web: Server = createServer((req, res) => {
  if (req.url === "/checkv2") {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      rspamdCalls.push(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ score: 7.4, required_score: 15, action: "add header", symbols: { URL_SHORTENER: { score: 3.5, description: "Message contains a URL shortener" }, MIME_GOOD: { score: -0.1 } } }));
    });
    return;
  }
  if (req.url === "/moved") { res.statusCode = 301; res.setHeader("location", "/ok"); return res.end(); }
  res.statusCode = req.url === "/ok" ? 200 : 404; res.end();
});

const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, worker: DeliveryWorker, hooks: WebhookService, sim: SimulatorWorker, sla: SlaWorker, webBase = "";

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  webBase = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  const config: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: "bounce.mail.example.com", relayInboundToken: null, allowPrivateWebhooks: true,
    rspamd: { url: webBase, password: null },
  };
  db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(DeliveryWorker); hooks = app.get(WebhookService); sim = app.get(SimulatorWorker); sla = app.get(SlaWorker);
  close = () => app.close();
});
after(async () => { hookServer.close(); web.close(); await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const S: Record<string, any> = {};

test("setup: organisation, verified domain, module with template and webhook", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "dev@fr.example", name: "Dev", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Devtools Org" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "apps.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin)).body.verified, true);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "app", name: "App", fromEmail: "hello@apps.example", fromName: "App", hourlyLimit: 1000, dailyLimit: 10000 })).body.id;
  assert.equal((await call("PUT", `/orgs/${S.org}/modules/${S.mod}/templates/otp`, S.admin, { kind: "otp", subject: "Code {{code}}", html: "<p>Your code is {{code}}</p>", text: "Your code is {{code}}" })).status, 200);
  assert.equal((await call("PUT", `/orgs/${S.org}/modules/${S.mod}/webhook`, S.admin, { url: `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook` })).status, 200);
  S.live = (await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "Live" })).body.key;
});

test("sandbox keys: same checks as live, scripted outcomes, signed webhooks, nothing delivered", async () => {
  const k = await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "Tests", sandbox: true });
  assert.equal(k.status, 201); assert.match(k.body.key, /^smk_test_/); assert.equal(k.body.sandbox, true);
  S.sandbox = k.body.key;
  assert.equal((await call("GET", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin)).body.find((x: any) => x.id === k.body.id).sandbox, true);

  const bad = await call("POST", "/send", S.sandbox, { to: "bounce@x.example", template: "otp", vars: {}, idempotency_key: "sb-missing-1" });
  assert.equal(bad.status, 400); assert.equal(bad.body.error, "missing_variables", "a sandbox key fails the same way a live key would");

  const s = await call("POST", "/send", S.sandbox, { to: "bounce+7@x.example", template: "otp", vars: { code: "123456" }, idempotency_key: "sb-bounce-1" });
  assert.equal(s.status, 202); assert.equal(s.body.sandbox, true); assert.equal(s.body.scenario, "bounce");
  assert.equal((await call("POST", "/send", S.sandbox, { to: "bounce+7@x.example", template: "otp", vars: { code: "123456" }, idempotency_key: "sb-bounce-1" })).body.duplicate, true);
  await sleep(2700);
  assert.equal(await sim.tick(), 2, "both steps that came due play out, in order");
  const st = await call("GET", `/messages/${s.body.id}`, S.sandbox);
  assert.equal(st.body.status, "bounced"); assert.equal(st.body.sandbox, true);
  assert.deepEqual(st.body.events.map((e: any) => e.type), ["queued", "accepted", "bounced"]);
  assert.ok(st.body.events.slice(1).every((e: any) => e.detail.startsWith("Simulated")));
  // A live key can't read a sandbox message and vice versa.
  assert.equal((await call("GET", `/messages/${s.body.id}`, S.live)).status, 404);

  await hooks.tick();
  const events = hookHits.filter((h) => h.message_id === s.body.id).map((h) => h.event);
  assert.deepEqual(events, ["message.accepted", "message.bounced"]);
  assert.ok(hookHits.every((h) => h.sandbox === true));

  assert.equal(await worker.tick(), 0, "nothing for the delivery worker");
  assert.equal(received.length, 0, "nothing reached the relay");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM messages")).rows[0].n, 0, "no real message row, so no report or bill counts it");
  assert.equal((await call("POST", "/events", S.sandbox, { event: "signed_up", email: "a@b.example" })).status, 403, "sandbox keys can't start automations");

  // The web app's simulator: several at once, chosen scenario.
  const run = await call("POST", `/orgs/${S.org}/modules/${S.mod}/simulate`, S.admin, { scenario: "defer", template: "otp", vars: { code: "1" }, count: 2 });
  assert.equal(run.status, 202); assert.equal(run.body.messages.length, 2); assert.ok(run.body.messages.every((m: any) => m.scenario === "defer"));
  await sleep(900); await sim.tick();
  const list = (await call("GET", `/orgs/${S.org}/modules/${S.mod}/simulated`, S.admin)).body;
  assert.equal(list.length, 3);
  assert.ok(list.filter((m: any) => m.scenario === "defer").every((m: any) => m.status === "deferred" && m.playing));
  assert.ok((await call("GET", `/orgs/${S.org}/simulator/scenarios`, S.admin)).body.some((x: any) => x.id === "outage"));
});

test("trace: one message's journey from request to webhook, found by key, address or id", async () => {
  const s = await call("POST", "/send", S.live, { to: "anita@example.net", template: "otp", vars: { code: "482913" }, idempotency_key: "trace-me-0001" });
  await worker.tick(); await hooks.tick();
  S.traced = s.body.id;
  const found = (await call("GET", `/orgs/${S.org}/trace?q=trace-me-0001`, S.admin)).body;
  assert.equal(found[0].id, s.body.id); assert.equal(found[0].source, "api");
  assert.equal((await call("GET", `/orgs/${S.org}/trace?q=anita@example.net`, S.admin)).body.length, 1);
  assert.equal((await call("GET", `/orgs/${S.org}/trace?q=ab`, S.admin)).status, 400);
  const t = (await call("GET", `/orgs/${S.org}/trace/${s.body.id}`, S.admin)).body;
  const stage = (id: string) => t.stages.find((x: any) => x.id === id);
  assert.match(stage("request").detail, /REST API with key “Live”/);
  assert.match(stage("request").detail, /127\.0\.0\.1/);
  assert.equal(stage("checks").state, "done");
  assert.equal(stage("handoff").state, "done");
  assert.equal(stage("webhooks").state, "done");
  assert.ok(t.timings.handoffMs >= 0);
  assert.equal(t.webhooks[0].event, "message.accepted"); assert.equal(t.webhooks[0].log[0].http_status, 200);
  assert.equal(t.replay.possible, false);
  assert.ok(t.authentication.checks.some((c: any) => c.id === "dkim"));
});

test("failed-event replay: messages after the cause is fixed, and webhook calls after the endpoint is fixed", async () => {
  rejectAll = true;
  const s = await call("POST", "/send", S.live, { to: "ravi@example.net", template: "otp", vars: { code: "1" }, idempotency_key: "replay-me-0001" });
  await call("POST", "/send", S.live, { to: "nobody@example.net", template: "otp", vars: { code: "1" }, idempotency_key: "replay-nobody-1" });
  await worker.tick();
  rejectAll = false;
  let t = (await call("GET", `/orgs/${S.org}/trace/${s.body.id}`, S.admin)).body;
  assert.equal(t.stages.find((x: any) => x.id === "handoff").state, "failed");
  assert.equal(t.replay.possible, true);

  const r = await call("POST", `/orgs/${S.org}/messages/replay`, S.admin, { moduleId: S.mod, from: new Date(Date.now() - 3600_000).toISOString() });
  assert.equal(r.status, 200);
  assert.equal(r.body.requeued, 1); assert.equal(r.body.skipped.suppressed, 1, "the address that doesn't exist stays suppressed");
  await worker.tick();
  t = (await call("GET", `/orgs/${S.org}/trace/${s.body.id}`, S.admin)).body;
  assert.equal(t.message.status, "accepted"); assert.equal(t.message.replays, 1);
  assert.ok(t.events.some((e: any) => e.type === "replayed"));
  assert.ok(received.includes("ravi@example.net"));

  // Webhook endpoint down: calls fail; once it's back, replay them.
  hookStatus = 500;
  await hooks.tick();
  await db.query("UPDATE webhook_deliveries SET status = 'failed' WHERE status = 'pending'");
  const failed = (await call("GET", `/orgs/${S.org}/modules/${S.mod}/webhook-calls?status=failed`, S.admin)).body;
  assert.ok(failed.length >= 1);
  hookStatus = 200;
  const before = hookHits.length;
  const rr = await call("POST", `/orgs/${S.org}/modules/${S.mod}/webhook-calls/replay`, S.admin, { from: new Date(Date.now() - 3600_000).toISOString() });
  assert.equal(rr.body.requeued, failed.length);
  await hooks.tick();
  assert.equal(hookHits.length - before, failed.length);
  assert.ok(hookHits.slice(before).every((h) => h.replay === 1 && !("replay_base" in h)));
  const one = (await call("GET", `/orgs/${S.org}/modules/${S.mod}/webhook-calls/${failed[0].id}`, S.admin)).body;
  assert.deepEqual(one.attempts.map((a: any) => a.http_status), [500, 200]);
  assert.equal(one.status, "delivered"); assert.equal(one.replays, 1);
  assert.equal((await call("POST", `/orgs/${S.org}/modules/${S.mod}/webhook-calls/replay`, S.admin, {})).status, 400);
});

test("preflight: content, links, sender DNS, spam score and mail app compatibility", async () => {
  const html = `<html><head><style>.c{border-radius:8px;display:flex}</style><script>x()</script></head><body>
    <div class="c"><img src="http://img.example/hero.png"><p>FREE MONEY act now, click here! This is a limited time special promotion.</p>
    <a href="https://bit.ly/abc">Read more</a> <a href="https://evil.example/login">www.apps.example</a> <a href="${webBase}/ok">ok</a> <a href="${webBase}/moved">moved</a> <a href="${webBase}/gone">gone</a>
    <p>Hi {{name}}, *|FNAME|*</p></div></body></html>`;
  const r = await call("POST", `/orgs/${S.org}/preflight`, S.admin, { subject: "FREE MONEY INSIDE!!!", html, purpose: "marketing", moduleId: S.mod, vars: {}, checkLinks: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ids = r.body.findings.map((f: any) => f.id.split(":")[0]);
  for (const id of ["subject_caps", "subject_punctuation", "spam_phrases", "stripped_elements", "link_shortener", "link_mismatch", "img_no_alt", "img_http", "no_unsubscribe", "unfilled_vars", "foreign_merge_tags", "link_broken", "rspamd", "sender_dkim"]) assert.ok(ids.includes(id), `expected ${id} in ${ids.join(", ")}`);
  assert.equal(r.body.verdict, "fix"); assert.ok(r.body.score < 50);
  assert.equal(r.body.spam.score, 7.4); assert.match(rspamdCalls[0], /Subject: FREE MONEY INSIDE!!!/);
  // (Outside links depend on the test machine's network, so only the local ones are compared.)
  const broken = r.body.findings.filter((f: any) => f.id.startsWith(`link_broken:${webBase}`)).map((f: any) => f.id);
  assert.deepEqual(broken, [`link_broken:${webBase}/gone`], "redirects are followed; only the 404 is broken");
  const outlook = r.body.compatibility.find((c: any) => c.client === "outlook.windows");
  assert.equal(outlook.status, "issues");
  assert.ok(outlook.unsupported.some((u: any) => u.feature === "border-radius"));

  const clean = await call("POST", `/orgs/${S.org}/preflight`, S.admin, { subject: "Your code is {{code}}", moduleId: S.mod, template: "otp", vars: { code: "123456" } });
  assert.equal(clean.status, 200);
  assert.equal(clean.body.subject, "Code 123456", "the saved template, filled in");
  assert.ok(!clean.body.findings.some((f: any) => f.level === "danger"), JSON.stringify(clean.body.findings));
  assert.equal((await call("POST", `/orgs/${S.org}/preflight`, S.admin, { subject: "x" })).status, 400);
  assert.equal((await call("GET", `/orgs/${S.org}/preflight/clients`, S.admin)).body.spamFilter, true);
});

test("SLA monitoring: objectives measured from real records, breach opens an incident, recovery closes it", async () => {
  const bad = await call("POST", `/orgs/${S.org}/sla`, S.admin, { name: "Codes in 10s", metric: "handoff_time", target: 99, windowMinutes: 60 });
  assert.equal(bad.status, 400, "time objectives need a time limit");
  const acc = await call("POST", `/orgs/${S.org}/sla`, S.admin, { name: "Acceptance", moduleId: S.mod, metric: "acceptance", target: 99, windowMinutes: 60, minSamples: 2, alertEmails: ["oncall@fr.example"] });
  assert.equal(acc.status, 201);
  const hook = await call("POST", `/orgs/${S.org}/sla`, S.admin, { name: "Webhooks", metric: "webhook_success", target: 90, windowMinutes: 60, minSamples: 1 });
  const fast = await call("POST", `/orgs/${S.org}/sla`, S.admin, { name: "Handoff in 30s", metric: "handoff_time", target: 50, thresholdSeconds: 1, windowMinutes: 60, minSamples: 1 });
  assert.equal(fast.status, 201);
  await sleep(1100);
  assert.equal(await sla.tick(0), 3);
  let list = (await call("GET", `/orgs/${S.org}/sla`, S.admin)).body.objectives;
  const get = (id: string) => list.find((o: any) => o.id === id);
  // 2 accepted (trace-me, ravi after replay) and 1 failed (nobody@): 2 of 3.
  assert.equal(get(acc.body.id).state, "breached"); assert.equal(get(acc.body.id).last_samples, 3);
  assert.equal(get(acc.body.id).incidents.length, 1); assert.equal(get(acc.body.id).incidents[0].ended_at, null);
  assert.equal(get(hook.body.id).state, "ok");
  assert.equal((await call("POST", `/orgs/${S.org}/sla/${acc.body.id}/measure`, S.admin)).body.n, 3);
  const audit = (await db.query("SELECT action FROM audit_events WHERE action LIKE 'sla.%' ORDER BY id")).rows.map((r) => r.action);
  assert.ok(audit.includes("sla.breached"));

  // The cause goes away (here: the failed message is removed) and the objective recovers.
  await db.query("DELETE FROM messages WHERE to_email = 'nobody@example.net'");
  await sla.tick(0);
  list = (await call("GET", `/orgs/${S.org}/sla`, S.admin)).body.objectives;
  assert.equal(get(acc.body.id).state, "ok");
  assert.notEqual(get(acc.body.id).incidents[0].ended_at, null);
  assert.ok(get(acc.body.id).compliance.day > 0 && get(acc.body.id).compliance.day < 100);
  assert.equal((await call("DELETE", `/orgs/${S.org}/sla/${hook.body.id}`, S.admin)).status, 200);
});
