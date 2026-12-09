/**
 * Campaigns end to end: real API, PostgreSQL and an SMTP server as the relay. Lists and CSV import, consent,
 * personalisation, sender limits shared with transactional mail, one-click unsubscribe, cancel and scheduling rules.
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
import { CampaignWorker } from "../../src/campaigns/campaigns.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const received: { to: string[]; raw: Buffer }[] = [];
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, s, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { received.push({ to: s.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(c) }); cb(); }); },
});
const dns = new FakeDns();
let base = "", root = "", close: () => Promise<void>, db: pg.Client, delivery: DeliveryWorker, campaigns: CampaignWorker;
let noUrlBase = "", closeNoUrl: () => Promise<void>;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const cfg = (publicApiUrl: string | null): Config => ({
    databaseUrl: url, secretKey: Buffer.alloc(32, 9), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl,
  });
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(cfg("http://127.0.0.1:1"), dns);
  await app.listen(0, "127.0.0.1");
  root = (await app.getUrl()).replace("[::1]", "127.0.0.1"); base = root + "/v1";
  delivery = app.get(DeliveryWorker); campaigns = app.get(CampaignWorker);
  close = () => app.close();
  const app2 = await createApp(cfg(null), dns);
  await app2.listen(0, "127.0.0.1");
  noUrlBase = (await app2.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closeNoUrl = () => app2.close();
});
after(async () => { await close?.(); await closeNoUrl?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown, at = base) {
  const res = await fetch(at + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const drain = async () => { while (await delivery.tick()); };

test("setup: organisation, verified domain and a sender with a small hourly limit", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "kunal@fr.example", name: "Kunal Sharma", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "news.fr.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin)).body.verified, true);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "newsletter", name: "Newsletter", fromEmail: "hello@news.fr.example", fromName: "Frequent Research", hourlyLimit: 3, dailyLimit: 1000 })).body.id;
  S.outsider = (await call("POST", "/auth/register", undefined, { email: "x@other.example", name: "X", password: "a long enough passphrase" })).body.token;
});

test("lists: create, import a CSV with consent, invalid rows reported, duplicates merged", async () => {
  const l = await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Panel members" });
  assert.equal(l.status, 201); S.list = l.body.id;
  assert.equal((await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Panel members" })).status, 409);
  assert.equal((await call("GET", `/orgs/${S.org}/lists`, S.outsider)).status, 404);
  const csv = "﻿Email,First Name,Last Name\r\nanita@panel.example,Anita,Rao\r\n\"ravi@panel.example\",\"Ravi, Jr\",Kumar\r\nnot-an-email,Bad,Row\r\nANITA@panel.example,Anita,R\r\nmeera@panel.example,Meera,Shah\r\nsuppressed@panel.example,Sam,S\r\n";
  assert.equal((await call("POST", `/orgs/${S.org}/lists/${S.list}/import`, S.admin, { csv, fileName: "panel.csv" })).status, 400, "consent is required");
  const imp = await call("POST", `/orgs/${S.org}/lists/${S.list}/import`, S.admin, { csv, fileName: "panel.csv", consent: true });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.deepEqual([imp.body.added, imp.body.invalid, imp.body.invalidExamples[0].line], [4, 1, 4]);
  const add = await call("POST", `/orgs/${S.org}/lists/${S.list}/members`, S.admin, { email: "Priya@Panel.example", name: "Priya", consent: true });
  assert.equal(add.body.added, 1);
  const mem = await call("GET", `/orgs/${S.org}/lists/${S.list}/members?q=ravi`, S.admin);
  assert.equal(mem.body.total, 1); assert.equal(mem.body.members[0].name, "Ravi, Jr Kumar"); assert.match(mem.body.members[0].source, /panel\.csv by kunal@fr\.example/);
  const lists = (await call("GET", `/orgs/${S.org}/lists`, S.admin)).body;
  assert.equal(lists[0].subscribed, 5);
  // A big import body goes past the normal 100 KB JSON limit.
  const big = "email\n" + Array.from({ length: 6000 }, (_, i) => `person${i}@bulk.example`).join("\n");
  S.bulk = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Bulk" })).body.id;
  const bi = await call("POST", `/orgs/${S.org}/lists/${S.bulk}/import`, S.admin, { csv: big, fileName: "bulk.csv", consent: true });
  assert.equal(bi.status, 200, JSON.stringify(bi.body)); assert.equal(bi.body.added, 6000);
  assert.equal((await call("DELETE", `/orgs/${S.org}/lists/${S.bulk}`, S.admin)).status, 200);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM contacts WHERE email LIKE '%@bulk.example'")).rows[0].n, 0, "contacts in no list are removed");
});

test("campaigns: placeholders checked, test send, needs the public address to send", async () => {
  const body = { name: "December panel update", moduleId: S.mod, listId: S.list, subject: "{{first_name}}, your December update", html: "<p>Hi {{first_name}},</p><p>New surveys are open.</p>" };
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns`, S.admin, { ...body, html: "<p>{{code}}</p>" })).body.error, "unknown_variables");
  const k = await call("POST", `/orgs/${S.org}/campaigns`, S.admin, body);
  assert.equal(k.status, 201, JSON.stringify(k.body)); S.camp = k.body.id;
  assert.equal(k.body.status, "draft"); assert.equal(k.body.stats.audience, 5); assert.match(k.body.text_body, /New surveys are open/);
  const t = await call("POST", `/orgs/${S.org}/campaigns/${S.camp}/test`, S.admin, { to: "kunal@fr.example" });
  assert.equal(t.status, 202, JSON.stringify(t.body));
  await drain();
  const tm = await simpleParser(received.at(-1)!.raw);
  assert.equal(tm.subject, "[Test] Kunal, your December update");
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${S.camp}/schedule`, S.admin, {}, noUrlBase)).body.error, "campaigns_unavailable");
});

test("sending: within the sender's limits, personalised, with one-click unsubscribe; suppressed addresses skipped", async () => {
  await call("POST", `/orgs/${S.org}/suppressions`, S.admin, { email: "suppressed@panel.example" });
  const s = await call("POST", `/orgs/${S.org}/campaigns/${S.camp}/schedule`, S.admin, {});
  assert.equal(s.status, 200, JSON.stringify(s.body)); assert.equal(s.body.status, "scheduled");
  assert.equal((await call("PATCH", `/orgs/${S.org}/campaigns/${S.camp}`, S.admin, { name: "x", moduleId: S.mod, listId: S.list, subject: "x", html: "x" })).status, 409, "only drafts change");
  assert.equal((await call("DELETE", `/orgs/${S.org}/lists/${S.list}`, S.admin)).status, 409, "list in use");

  // The test send used 1 of 3 this hour, so 2 recipients are queued (suppressed ones don't count but take a slot in the batch).
  await campaigns.tick();
  let k = (await call("GET", `/orgs/${S.org}/campaigns/${S.camp}`, S.admin)).body;
  assert.equal(k.status, "sending"); assert.equal(k.stats.queued, 2);
  await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { hourlyLimit: 1000 });
  await campaigns.tick();
  k = (await call("GET", `/orgs/${S.org}/campaigns/${S.camp}`, S.admin)).body;
  assert.equal(k.status, "sent"); assert.equal(k.stats.queued, 5); assert.equal(k.stats.suppressed, 1);
  await drain();
  k = (await call("GET", `/orgs/${S.org}/campaigns/${S.camp}`, S.admin)).body;
  assert.equal(k.stats.accepted, 4);

  const toAnita = received.find((r) => r.to[0] === "anita@panel.example")!;
  assert.ok(toAnita); assert.equal(received.filter((r) => r.to[0] === "anita@panel.example").length, 1, "duplicate rows merged");
  assert.ok(!received.some((r) => r.to[0] === "suppressed@panel.example"));
  const m = await simpleParser(toAnita.raw);
  assert.equal(m.subject, "Anita, your December update");
  const rawHead = toAnita.raw.toString().split(/\r\n\r\n/)[0].replace(/\r\n[ \t]+/g, " ");
  const lu = /^List-Unsubscribe: (.*)$/mi.exec(rawHead)?.[1].trim() ?? ""; const lup = /^List-Unsubscribe-Post: (.*)$/mi.exec(rawHead)?.[1].trim() ?? "";
  assert.match(lu, /^<?http:\/\/127\.0\.0\.1:1\/v1\/unsubscribe\/[0-9a-f-]{36}\.[\w-]{22}>?$/); assert.equal(lup, "List-Unsubscribe=One-Click");
  assert.match(String(m.html), /Frequent Research(&#39;|')s “Panel members” list/); assert.match(m.text ?? "", /Unsubscribe: http/);
  S.unsubPath = lu.replace(/^<?http:\/\/127\.0\.0\.1:1/, "").replace(/>$/, "");
});

test("unsubscribe: opening the link only asks; the button or one-click POST unsubscribes; re-import can't resubscribe", async () => {
  const bad = await fetch(root + S.unsubPath.replace(/.{4}$/, "AAAA"));
  assert.equal(bad.status, 404);
  const ask = await fetch(root + S.unsubPath);
  assert.equal(ask.status, 200); assert.match(await ask.text(), /Stop sending Frequent Research's “Panel members” list to <b>anita@panel\.example/);
  assert.match(ask.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  let mem = (await call("GET", `/orgs/${S.org}/lists/${S.list}/members?q=anita`, S.admin)).body.members[0];
  assert.equal(mem.status, "subscribed", "a GET (link scanner) changes nothing");
  const one = await fetch(root + S.unsubPath, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
  assert.equal(one.status, 200); assert.match(await one.text(), /<h1>You&#39;re unsubscribed<\/h1>/);
  mem = (await call("GET", `/orgs/${S.org}/lists/${S.list}/members?q=anita`, S.admin)).body.members[0];
  assert.equal(mem.status, "unsubscribed");
  assert.equal((await call("GET", `/orgs/${S.org}/campaigns/${S.camp}`, S.admin)).body.stats.unsubscribed, 1);
  const again = await call("POST", `/orgs/${S.org}/lists/${S.list}/import`, S.admin, { csv: "email\nanita@panel.example\n", fileName: "again.csv", consent: true });
  assert.deepEqual([again.body.added, again.body.keptUnsubscribed], [0, 1]);
  assert.equal((await call("POST", `/orgs/${S.org}/lists/${S.list}/members/${mem.id}/status`, S.admin, { status: "subscribed" })).body.error, "unsubscribed_by_person");
});

test("scheduling later, unscheduling, cancelling mid-send, and drafts only for edits", async () => {
  const d = await call("POST", `/orgs/${S.org}/campaigns/${S.camp}/duplicate`, S.admin);
  assert.equal(d.status, 201); assert.equal(d.body.status, "draft"); S.c2 = d.body.id;
  const later = new Date(Date.now() + 3_600_000).toISOString();
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${S.c2}/schedule`, S.admin, { at: later })).body.status, "scheduled");
  await campaigns.tick();
  assert.equal((await call("GET", `/orgs/${S.org}/campaigns/${S.c2}`, S.admin)).body.stats.queued, 0, "not before its time");
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${S.c2}/unschedule`, S.admin)).body.status, "draft");
  await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { paused: true });
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${S.c2}/schedule`, S.admin, {})).body.error, "module_paused");
  await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { paused: false });
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${S.c2}/schedule`, S.admin, {})).status, 200);
  await campaigns.tick();
  const c = await call("POST", `/orgs/${S.org}/campaigns/${S.c2}/cancel`, S.admin);
  assert.equal(c.status, 200); assert.equal(c.body.status, "cancelled"); assert.equal(c.body.stopped, 3, "3 subscribed, none delivered yet");
  const before = received.length; await drain();
  assert.equal(received.length, before, "cancelled emails are not sent");
  assert.equal((await call("DELETE", `/orgs/${S.org}/campaigns/${S.c2}`, S.admin)).status, 409);
  const d3 = (await call("POST", `/orgs/${S.org}/campaigns/${S.c2}/duplicate`, S.admin)).body.id;
  assert.equal((await call("DELETE", `/orgs/${S.org}/campaigns/${d3}`, S.admin)).status, 200);
});
