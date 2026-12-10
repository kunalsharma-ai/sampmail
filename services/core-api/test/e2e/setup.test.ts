/** Magic Setup, Business Blueprints / industry workspaces and the Safe Playground (practice organisations). */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
const relayed: string[][] = [];
const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, s, cb) { stream.resume(); stream.on("end", () => { relayed.push(s.envelope.rcptTo.map((r) => r.address)); cb(); }); } });
let base = "", db: pg.Client, worker: DeliveryWorker;
const closers: (() => Promise<void>)[] = [];

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" }, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app.close());
  worker = app.get(DeliveryWorker);
});
after(async () => { for (const c of closers) await c(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const reg = async (email: string, name = "Someone") => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token;

test("Magic Setup: a request in plain words becomes a plan that waits for DNS, then finishes", async () => {
  S.owner = await reg("owner@fr.example", "Kunal");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Frequent Research" })).body.id;
  const m = await call("POST", `/orgs/${S.org}/setup/magic`, S.owner, { text: "Create mailboxes for Anita and Ravi on frequentresearch.example, a support inbox, and connect our website for OTP verification" });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(m.body.understood, true);
  const plan = m.body.plan;
  assert.equal(plan.domain, "frequentresearch.example");
  assert.deepEqual(plan.steps.map((s: any) => s.kind), ["domain", "mailbox", "mailbox", "inbox", "module", "advice"]);
  assert.equal((await call("POST", `/orgs/${S.org}/setup/magic`, S.owner, { text: "hello" })).body.understood, false);

  // Rename a mailbox before running.
  plan.steps[1].localPart = "anita.rao"; plan.steps[1].name = "Anita Rao";
  const ed = await call("PUT", `/orgs/${S.org}/setup/plans/${plan.id}`, S.owner, { domain: plan.domain, steps: plan.steps });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  const pv = await call("GET", `/orgs/${S.org}/setup/plans/${plan.id}/preview`, S.owner);
  assert.equal(pv.body.domain.connected, false); assert.ok(pv.body.steps.every((s: any) => s.allowed)); assert.equal(pv.body.seatsNeeded, 2);

  const all = plan.steps.map((s: any) => s.id);
  let r = await call("POST", `/orgs/${S.org}/setup/plans/${plan.id}/run`, S.owner, { include: all });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.plan.steps.map((s: any) => s.status), ["done", "waiting", "waiting", "waiting", "waiting", "done"]);
  assert.match(r.body.plan.steps[1].result, /Waiting for frequentresearch.example to be verified/);
  assert.deepEqual(r.body.secrets, []);

  const d = (await call("GET", `/orgs/${S.org}/domains`, S.owner)).body[0];
  for (const rec of d.records) if (rec.type === "TXT") dns.txt.set(rec.host, [...(dns.txt.get(rec.host) ?? []), [rec.value]]);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.owner)).body.verified, true);
  r = await call("POST", `/orgs/${S.org}/setup/plans/${plan.id}/run`, S.owner, { include: all });
  assert.ok(r.body.plan.steps.every((s: any) => s.status === "done"), JSON.stringify(r.body.plan.steps));
  assert.deepEqual(r.body.secrets.map((x: any) => x.label), ["Password for anita.rao@frequentresearch.example", "Password for ravi@frequentresearch.example", "API key for OTP mail"]);
  assert.match(r.body.secrets[2].value, /^smk_/);
  // Secrets are shown once and never stored with the plan.
  const stored = JSON.stringify((await db.query("SELECT steps FROM setup_plans WHERE id = $1", [plan.id])).rows[0]);
  for (const x of r.body.secrets) assert.ok(!stored.includes(x.value));
  const boxes = (await call("GET", `/orgs/${S.org}/mailboxes`, S.owner)).body;
  assert.deepEqual(boxes.map((b: any) => b.address).sort(), ["anita.rao@frequentresearch.example", "ravi@frequentresearch.example"]);
  // Running again is safe.
  r = await call("POST", `/orgs/${S.org}/setup/plans/${plan.id}/run`, S.owner, { include: all });
  assert.deepEqual(r.body.secrets, []);
  assert.equal((await call("GET", `/orgs/${S.org}/setup/plans`, S.owner)).body.length, 1);
});

test("a member's role still limits what a plan can do", async () => {
  S.member = await reg("ravi@fr.example", "Ravi");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "ravi@fr.example", role: "member" });
  const p = (await call("POST", `/orgs/${S.org}/setup/magic`, S.member, { text: "create meena@frequentresearch.example and a newsletter" })).body.plan;
  const pv = (await call("GET", `/orgs/${S.org}/setup/plans/${p.id}/preview`, S.member)).body;
  assert.deepEqual(pv.steps.map((s: any) => s.allowed), [false, true]);
  const r = await call("POST", `/orgs/${S.org}/setup/plans/${p.id}/run`, S.member, { include: p.steps.map((s: any) => s.id) });
  assert.deepEqual(r.body.plan.steps.map((s: any) => s.status), ["failed", "done"]);
  assert.match(r.body.plan.steps[0].result, /Your role can't/);
});

test("blueprints and the industry workspace", async () => {
  const list = (await call("GET", "/setup/blueprints", S.owner)).body;
  assert.equal(list.length, 10);
  assert.deepEqual((await call("GET", `/orgs/${S.org}/industry`, S.owner)).body, { industry: null });
  const p = await call("POST", `/orgs/${S.org}/setup/blueprints/market-research`, S.owner, { domain: null });
  assert.equal(p.status, 201);
  assert.equal(p.body.domain, "frequentresearch.example");
  const ind = p.body.steps.find((s: any) => s.kind === "industry");
  const r = await call("POST", `/orgs/${S.org}/setup/plans/${p.body.id}/run`, S.owner, { include: [ind.id] });
  assert.equal(r.body.plan.steps.find((s: any) => s.id === ind.id).status, "done");
  const w = (await call("GET", `/orgs/${S.org}/industry`, S.owner)).body.industry;
  assert.equal(w.id, "market-research"); assert.ok(w.workspace.actions.length >= 3);
  assert.equal((await call("PUT", `/orgs/${S.org}/industry`, S.member, { industry: null })).status, 403);
  assert.equal((await call("PUT", `/orgs/${S.org}/industry`, S.owner, { industry: "nope" })).status, 400);
});

test("Safe Playground: practice data, captured mail, nothing reaches real systems", async () => {
  const st = await call("POST", "/playground", S.owner, { industry: "ecommerce" });
  assert.equal(st.status, 201, JSON.stringify(st.body));
  const pg_ = st.body.org.id;
  assert.match(st.body.domain, /^ecommerce-[0-9a-f]{6}\.example$/);
  assert.ok(st.body.plan.steps.filter((s: any) => s.kind !== "advice").every((s: any) => s.status === "done"), JSON.stringify(st.body.plan.steps));
  const me = (await call("GET", "/me", S.owner)).body;
  assert.equal(me.organisations.find((o: any) => o.id === pg_).playground, true);
  assert.equal(me.organisations.find((o: any) => o.id === S.org).playground, false);
  assert.equal((await call("GET", "/playground", S.owner)).body.length, 1);

  // Practice domains are verified inside SampMail but invisible to Postfix and Dovecot.
  const dom = (await db.query("SELECT verified_at IS NOT NULL AS v, practice FROM domains WHERE name = $1", [st.body.domain])).rows[0];
  assert.deepEqual(dom, { v: true, practice: true });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM mail_users WHERE domain = $1", [st.body.domain])).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM mail_domains WHERE domain = $1", [st.body.domain])).rows[0].n, 0);
  assert.ok((await db.query("SELECT count(*)::int AS n FROM mail_users WHERE domain = 'frequentresearch.example'")).rows[0].n > 0);
  assert.equal((await call("POST", `/orgs/${pg_}/domains`, S.owner, { name: "realcompany.com" })).body.error, "practice_domain");
  assert.equal((await call("POST", `/orgs/${pg_}/domains`, S.owner, { name: "another.test" })).status, 201);

  // Anything reaching real people, servers or money is switched off.
  assert.equal((await call("POST", `/orgs/${pg_}/members`, S.owner, { email: "ravi@fr.example", role: "member" })).body.error, "practice_only");
  assert.equal((await call("POST", `/orgs/${pg_}/invitations`, S.owner, { email: "x@y.example", role: "member" })).body.error, "practice_only");

  // Mail sent through a practice module is captured; the real organisation's mail still goes out.
  const key = st.body.secrets.find((x: any) => x.label === "API key for Order mail").value;
  const mod = (await call("GET", `/orgs/${pg_}/modules`, S.owner)).body.find((m: any) => m.slug === "orders");
  assert.equal((await call("PUT", `/orgs/${pg_}/modules/${mod.id}/templates/welcome`, S.owner, { kind: "transactional", subject: "Hi {{name}}", html: "<p>Hi {{name}}</p>", text: "Hi {{name}}" })).status, 200);
  const sent = await call("POST", "/send", key, { to: "asha@customers.example", template: "welcome", vars: { name: "Asha" }, idempotency_key: "practice-0001" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await worker.tick();
  const msg = (await db.query("SELECT status, relay_response FROM messages WHERE org_id = $1", [pg_])).rows[0];
  assert.equal(msg.status, "captured"); assert.match(msg.relay_response, /Practice organisation/);
  assert.equal(relayed.length, 0);
  assert.equal((await call("GET", "/playground", S.owner)).body[0].captured, 1);

  // Closing takes it out of the person's list for good.
  assert.equal((await call("POST", `/playground/${S.org}/close`, S.owner)).status, 403);
  assert.equal((await call("POST", `/playground/${pg_}/close`, S.owner)).status, 200);
  assert.deepEqual((await call("GET", "/playground", S.owner)).body, []);
  assert.ok(!(await call("GET", "/me", S.owner)).body.organisations.some((o: any) => o.id === pg_));
});
