/**
 * Delivery intelligence end to end: predictions from real history, the self-healing guard (holding a campaign,
 * parking its waiting emails, pausing an automation, slowing a receiving domain) and warm-up caps.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { CampaignWorker } from "../../src/campaigns/campaigns.js";
import { AutomationWorker } from "../../src/automation/automation.js";
import { DeliveryGuard } from "../../src/reports/intelligence.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false, onData(stream, _s, cb) { stream.resume(); stream.on("end", () => cb()); } });
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, campaigns: CampaignWorker, automations: AutomationWorker, guard: DeliveryGuard;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const cfg: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 9), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1",
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  campaigns = app.get(CampaignWorker); automations = app.get(AutomationWorker); guard = app.get(DeliveryGuard);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const people = (n: number, dom: (i: number) => string) => "email,name\n" + Array.from({ length: n }, (_, i) => `p${String(i).padStart(3, "0")}@${dom(i)},P${i}`).join("\n");
const send = async (name: string, listId: string, mod = S.mod) => {
  const k = (await call("POST", `/orgs/${S.org}/campaigns`, S.admin, { name, moduleId: mod, listId, subject: "Hello", html: "<p>Hi</p>" })).body;
  const s = await call("POST", `/orgs/${S.org}/campaigns/${k.id}/schedule`, S.admin, {});
  assert.equal(s.status, 200, JSON.stringify(s.body));
  return k.id as string;
};

test("setup: organisation, verified domain with SPF and DKIM published, two senders", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "kunal@fr.example", name: "Kunal Sharma", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "news.fr.example" })).body;
  for (const r of d.records) if (r.type === "TXT" && r.purpose !== "dmarc") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin)).body.verified, true);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "news", name: "News", fromEmail: "hello@news.fr.example", fromName: "FR", hourlyLimit: 10000, dailyLimit: 100000 })).body.id;
  S.fresh = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "fresh", name: "Fresh", fromEmail: "new@news.fr.example", fromName: "FR", hourlyLimit: 10000, dailyLimit: 100000 })).body.id;
});

test("prediction: from each recipient's history, the domain history and DNS", async () => {
  S.list = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Panel" })).body.id;
  // 40 people: 10 at a provider that has bounced a lot for us, plus two role addresses.
  await call("POST", `/orgs/${S.org}/lists/${S.list}/import`, S.admin, { csv: people(40, (i) => (i < 10 ? "flaky.example" : "good.example")) + "\ninfo@good.example,Info\nsales@good.example,Sales", fileName: "p.csv", consent: true });
  const first = await send("First", S.list);
  await campaigns.tick();
  // History: everyone at good.example got it and 12 of them opened; 6 at flaky.example bounced.
  await db.query("UPDATE messages SET status = 'accepted' WHERE campaign_id = $1", [first]);
  await db.query("UPDATE messages SET status = 'bounced' WHERE campaign_id = $1 AND to_email LIKE '%@flaky.example' AND to_email < 'p006'", [first]);
  await db.query("UPDATE messages SET opened_at = now() WHERE campaign_id = $1 AND to_email LIKE 'p0%@good.example' AND to_email < 'p022'", [first]);
  const k = (await call("POST", `/orgs/${S.org}/campaigns`, S.admin, { name: "Second", moduleId: S.mod, listId: S.list, subject: "Again", html: "<p>Hi</p>" })).body;
  const p = await call("GET", `/orgs/${S.org}/campaigns/${k.id}/prediction`, S.admin);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.sendable, 42);
  assert.deepEqual([p.body.groups.bouncedBefore, p.body.groups.engaged], [6, 12]);
  assert.ok(p.body.expected.bounces >= 6 && p.body.expected.bounces <= 8, String(p.body.expected.bounces));
  assert.equal(p.body.risk, "high");
  const msgs = p.body.factors.map((f: any) => `${f.level}: ${f.message}`).join("\n");
  assert.match(msgs, /danger: 6 recipients have bounced before/);
  assert.match(msgs, /danger: No DMARC policy/);
  assert.match(msgs, /warn: 2 recipients are role addresses/);
  const flaky = p.body.topDomains.find((d: any) => d.domain === "flaky.example");
  assert.ok(flaky.historicBounceRate > 0.1);
  assert.equal((await call("GET", `/orgs/${S.org}/campaigns/${k.id}/prediction`, (await call("POST", "/auth/register", undefined, { email: "x@o.example", name: "X", password: "a long enough passphrase" })).body.token)).status, 404);
});

test("self-healing: a campaign whose bounces spike is held and its waiting emails parked; resuming releases them", async () => {
  S.big = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Bought list" })).body.id;
  await call("POST", `/orgs/${S.org}/lists/${S.big}/import`, S.admin, { csv: people(130, (i) => `d${i % 13}.example`), fileName: "b.csv", consent: true });
  const k = await send("Bought list blast", S.big);
  await campaigns.tick();
  // The relay has handed over 110 so far; 12 of them bounced (10.9%). 20 are still waiting.
  const ids = (await db.query("SELECT id FROM messages WHERE campaign_id = $1 ORDER BY to_email", [k])).rows.map((r) => r.id);
  await db.query("UPDATE messages SET status = 'accepted' WHERE id = ANY($1)", [ids.slice(0, 98)]);
  await db.query("UPDATE messages SET status = 'bounced' WHERE id = ANY($1)", [ids.slice(98, 110)]);
  await db.query("UPDATE campaigns SET status = 'sending' WHERE id = $1", [k]);
  const r = await guard.tick();
  assert.equal(r.held, 1);
  let c = (await call("GET", `/orgs/${S.org}/campaigns/${k}`, S.admin)).body;
  assert.match(c.held_reason, /bounced/);
  const row = (await db.query("SELECT held_at, held_reason FROM campaigns WHERE id = $1", [k])).rows[0];
  assert.ok(row.held_at); assert.match(row.held_reason, /10\.9% of the first 110 emails bounced/);
  const parked = (await db.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1 AND status = 'queued' AND next_attempt_at > now() + interval '50 years'", [k])).rows[0].n;
  assert.equal(parked, 20);
  const h = (await call("GET", `/orgs/${S.org}/reports/health`, S.admin)).body;
  assert.equal(h.held[0].name, "Bought list blast"); assert.equal(h.actions[0].kind, "campaign_held");
  assert.equal((await guard.tick()).held, 0, "held once");
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${k}/resume`, S.admin)).status, 200);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1 AND status = 'queued' AND next_attempt_at <= now()", [k])).rows[0].n, 20);
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${k}/resume`, S.admin)).body.error, "not_held");
  c = (await call("GET", `/orgs/${S.org}/reports/health`, S.admin)).body;
  assert.equal(c.actions[0].kind, "resumed");
});

test("self-healing: a receiving domain refusing mail is skipped for an hour, then picked up again", async () => {
  // In the last hour, 25 emails to refuse.example: 10 bounced.
  const l = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Refusers" })).body.id;
  await call("POST", `/orgs/${S.org}/lists/${l}/import`, S.admin, { csv: people(25, () => "refuse.example"), fileName: "r.csv", consent: true });
  const k = await send("To refuse", l);
  await campaigns.tick();
  const ids = (await db.query("SELECT id FROM messages WHERE campaign_id = $1 ORDER BY to_email", [k])).rows.map((r) => r.id);
  await db.query("UPDATE messages SET status = 'accepted' WHERE id = ANY($1)", [ids.slice(0, 15)]);
  await db.query("UPDATE messages SET status = 'bounced' WHERE id = ANY($1)", [ids.slice(15)]);
  const r = await guard.tick();
  assert.equal(r.throttled, 1);
  const h = (await call("GET", `/orgs/${S.org}/reports/health`, S.admin)).body;
  assert.equal(h.throttles[0].domain, "refuse.example");
  // A new campaign to people at refuse.example and elsewhere: only the others go now, and it isn't finished.
  const mixed = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Mixed" })).body.id;
  await call("POST", `/orgs/${S.org}/lists/${mixed}/import`, S.admin, { csv: "email\na@refuse.example\nb@refuse.example\nc@fine.example\n", fileName: "m.csv", consent: true });
  const k2 = await send("Mixed", mixed);
  await campaigns.tick();
  assert.deepEqual((await db.query("SELECT to_email FROM messages WHERE campaign_id = $1", [k2])).rows.map((x) => x.to_email), ["c@fine.example"]);
  assert.equal((await call("GET", `/orgs/${S.org}/campaigns/${k2}`, S.admin)).body.status, "sending");
  assert.equal((await call("DELETE", `/orgs/${S.org}/modules/${S.mod}/throttles/refuse.example`, S.admin)).status, 200);
  await campaigns.tick();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1", [k2])).rows[0].n, 3);
  assert.equal((await call("GET", `/orgs/${S.org}/campaigns/${k2}`, S.admin)).body.status, "sent");
});

test("self-healing: an automation that keeps bouncing is paused", async () => {
  const l = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Signups" })).body.id;
  const a = (await call("POST", `/orgs/${S.org}/automations`, S.admin, { name: "Welcome", moduleId: S.mod, trigger: { type: "list_joined", listId: l }, steps: [{ type: "email", subject: "Welcome", html: "<p>Hi</p>" }] })).body;
  await call("POST", `/orgs/${S.org}/automations/${a.id}/status`, S.admin, { status: "active" });
  await call("POST", `/orgs/${S.org}/lists/${l}/import`, S.admin, { csv: people(60, (i) => `s${i}.example`), fileName: "s.csv", consent: true });
  await automations.tick();
  const ids = (await db.query("SELECT id FROM messages WHERE automation_id = $1 ORDER BY to_email", [a.id])).rows.map((r) => r.id);
  await db.query("UPDATE messages SET status = 'accepted' WHERE id = ANY($1)", [ids.slice(0, 50)]);
  await db.query("UPDATE messages SET status = 'bounced' WHERE id = ANY($1)", [ids.slice(50)]);
  assert.equal((await guard.tick()).paused, 1);
  assert.equal((await call("GET", `/orgs/${S.org}/automations/${a.id}`, S.admin)).body.status, "paused");
});

test("warm-up: a new sender's bulk mail is capped on day 1, with insights", async () => {
  const w = await call("POST", `/orgs/${S.org}/modules/${S.fresh}/warmup`, S.admin, { enabled: true });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  const k = await send("From the new sender", S.big, S.fresh);
  const before = await call("GET", `/orgs/${S.org}/campaigns/${k}/prediction`, S.admin);
  assert.match(before.body.factors.map((f: any) => f.message).join("\n"), /Warm-up: this sender can send 50 more bulk emails/);
  await campaigns.tick(); await campaigns.tick();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1", [k])).rows[0].n, 50);
  const h = (await call("GET", `/orgs/${S.org}/reports/health`, S.admin)).body;
  const s = h.senders.find((x: any) => x.id === S.fresh);
  assert.deepEqual([s.warmup.enabled, s.warmup.day, s.warmup.cap, s.warmup.room], [true, 1, 50, 0]);
  assert.match(s.advice[0], /Day 1 of warm-up: up to 50/);
  // A day later, the cap is 100.
  await db.query("UPDATE messages SET created_at = created_at - interval '25 hours' WHERE module_id = $1", [S.fresh]);
  await campaigns.tick();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1", [k])).rows[0].n, 130, "day 2 allows 100, and 80 were left");
});
