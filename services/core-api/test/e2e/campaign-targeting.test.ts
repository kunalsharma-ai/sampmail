/**
 * Campaign targeting end to end: contact fields and time zones from a CSV, segments, {{field_…}} placeholders,
 * open and click tracking, A/B tests with an automatic winner, and sending at the same local time in each time zone.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { CampaignWorker } from "../../src/campaigns/campaigns.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false, onData(stream, _s, cb) { stream.resume(); stream.on("end", () => cb()); } });
const dns = new FakeDns();
let base = "", root = "", close: () => Promise<void>, db: pg.Client, campaigns: CampaignWorker;
const PUBLIC = "http://127.0.0.1:1";

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const cfg: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 9), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: PUBLIC,
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1");
  root = (await app.getUrl()).replace("[::1]", "127.0.0.1"); base = root + "/v1";
  campaigns = app.get(CampaignWorker);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const msgs = (campaignId: string) => db.query("SELECT to_email, subject, html, variant, status FROM messages WHERE campaign_id = $1 ORDER BY to_email", [campaignId]).then((r) => r.rows);
const html = "<p>Hi {{first_name}} from {{field_country}}</p><p><a href=\"https://shop.example/offer?id=7&amp;src=mail\">See the offer</a></p>";

test("setup: organisation, verified domain, sender", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "kunal@fr.example", name: "Kunal Sharma", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "news.fr.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin)).body.verified, true);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "newsletter", name: "Newsletter", fromEmail: "hello@news.fr.example", fromName: "FR", hourlyLimit: 10000, dailyLimit: 100000 })).body.id;
});

test("contacts: CSV columns become fields, time zones are checked", async () => {
  S.list = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Panel" })).body.id;
  const csv = "email,name,country,age,timezone\n"
    + "anita@p.example,Anita Rao,India,34,Asia/Kolkata\nravi@p.example,Ravi,India,22,Pacific/Kiritimati\n"
    + "john@p.example,John,USA,41,America/Los_Angeles\nmia@p.example,Mia,Germany,29,Mars/Olympus\n";
  const imp = await call("POST", `/orgs/${S.org}/lists/${S.list}/import`, S.admin, { csv, fileName: "panel.csv", consent: true });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.deepEqual([imp.body.added, imp.body.unknownTimezones], [4, 1]);
  const m = (await call("GET", `/orgs/${S.org}/lists/${S.list}/members?q=anita`, S.admin)).body.members[0];
  assert.deepEqual([m.timezone, m.attributes], ["Asia/Kolkata", { country: "India", age: "34" }]);
  S.mia = (await call("GET", `/orgs/${S.org}/lists/${S.list}/members?q=mia`, S.admin)).body.members[0].id;
  assert.equal((await call("PATCH", `/orgs/${S.org}/contacts/${S.mia}`, S.admin, { timezone: "Nowhere/Land" })).status, 400);
  const c = await call("PATCH", `/orgs/${S.org}/contacts/${S.mia}`, S.admin, { timezone: null, attributes: { country: "Germany", age: "29", city: "Berlin" } });
  assert.equal(c.status, 200, JSON.stringify(c.body)); assert.equal(c.body.attributes.city, "Berlin"); assert.equal(c.body.lists[0].name, "Panel");
  const f = (await call("GET", `/orgs/${S.org}/segments/fields`, S.admin)).body;
  assert.deepEqual(f.attributes, ["age", "city", "country"]);
});

test("segments: preview, save, refuse broken rules", async () => {
  const rules = { match: "all", rules: [{ type: "field", field: "attribute", attribute: "country", op: "is", value: "india" }, { type: "field", field: "attribute", attribute: "age", op: "greater_than", value: "25" }] };
  const p = await call("POST", `/orgs/${S.org}/segments/preview`, S.admin, { ...rules, listId: S.list });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual([p.body.listSubscribed, p.body.matching, p.body.examples[0].email], [4, 1, "anita@p.example"]);
  const any = await call("POST", `/orgs/${S.org}/segments/preview`, S.admin, { match: "any", rules: [{ type: "field", field: "attribute", attribute: "country", op: "is", value: "usa" }, { type: "field", field: "email", op: "starts_with", value: "ravi" }], listId: S.list });
  assert.equal(any.body.matching, 2);
  assert.equal((await call("POST", `/orgs/${S.org}/segments`, S.admin, { name: "Bad", match: "all", rules: [{ type: "field", field: "name", op: "is" }] })).body.error, "invalid_rule");
  const s = await call("POST", `/orgs/${S.org}/segments`, S.admin, { name: "India, all ages", match: "all", rules: [rules.rules[0]] });
  assert.equal(s.status, 201, JSON.stringify(s.body)); S.seg = s.body.id;
  assert.equal((await call("POST", `/orgs/${S.org}/segments`, S.admin, { name: "India, all ages", match: "all", rules: [] })).status, 409);
});

test("a segmented campaign: only matching people, fields filled in, opens and clicks tracked", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns`, S.admin, { name: "x", moduleId: S.mod, listId: S.list, subject: "x", html: "{{field_Country}}" })).body.error, "unknown_variables");
  const k = await call("POST", `/orgs/${S.org}/campaigns`, S.admin, { name: "India offer", moduleId: S.mod, listId: S.list, segmentId: S.seg, subject: "{{first_name}}, an offer", html });
  assert.equal(k.status, 201, JSON.stringify(k.body)); S.k1 = k.body.id;
  assert.equal(k.body.stats.audience, 2); assert.equal(k.body.segment_name, "India, all ages");
  assert.equal((await call("DELETE", `/orgs/${S.org}/segments/${S.seg}`, S.admin)).body.error, "segment_in_use");
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${S.k1}/schedule`, S.admin, {})).status, 200);
  await campaigns.tick();
  const sent = await msgs(S.k1);
  assert.deepEqual(sent.map((m) => m.to_email), ["anita@p.example", "ravi@p.example"]);
  assert.match(sent[0].html, /Hi Anita from India/);
  const link = /href="(http:\/\/127\.0\.0\.1:1\/v1\/t\/c\/[^"]+)"/.exec(sent[0].html)![1].replace(/&amp;/g, "&");
  const pixel = /<img src="(http:\/\/127\.0\.0\.1:1\/v1\/t\/o\/[^"]+)"/.exec(sent[0].html)![1];
  assert.ok(sent[0].html.includes("/v1/unsubscribe/"), "unsubscribe link left alone");
  assert.equal((await call("GET", `/orgs/${S.org}/campaigns/${S.k1}`, S.admin)).body.status, "sent");

  const o = await fetch(pixel.replace(PUBLIC, root));
  assert.equal(o.headers.get("content-type"), "image/gif"); await o.arrayBuffer();
  await fetch(pixel.replace(PUBLIC, root)).then((r) => r.arrayBuffer());
  const c = await fetch(link.replace(PUBLIC, root), { redirect: "manual" });
  assert.equal(c.status, 302); assert.equal(c.headers.get("location"), "https://shop.example/offer?id=7&src=mail");
  const forged = await fetch(link.replace(PUBLIC, root).replace(/u=[^&]+/, "u=https%3A%2F%2Fevil.example"), { redirect: "manual" });
  assert.equal(forged.status, 404, "the redirect only goes where the email linked");
  const st = (await call("GET", `/orgs/${S.org}/campaigns/${S.k1}`, S.admin)).body.stats;
  assert.deepEqual([st.opened, st.clicked], [1, 1]);
  const ev = (await db.query("SELECT type FROM message_events e JOIN messages x ON x.id = e.message_id WHERE x.campaign_id = $1 AND type IN ('opened','clicked') ORDER BY e.id", [S.k1])).rows.map((r) => r.type);
  assert.deepEqual(ev, ["opened", "clicked"], "the second open isn't counted again");

  // Engagement rules see it: Anita opened something in the last 30 days.
  const p = await call("POST", `/orgs/${S.org}/segments/preview`, S.admin, { match: "all", rules: [{ type: "activity", activity: "opened", days: 30 }], listId: S.list });
  assert.equal(p.body.matching, 1);
  const off = await call("POST", `/orgs/${S.org}/campaigns`, S.admin, { name: "No tracking", moduleId: S.mod, listId: S.list, segmentId: S.seg, subject: "x", html, track: false });
  await call("POST", `/orgs/${S.org}/campaigns/${off.body.id}/schedule`, S.admin, {});
  await campaigns.tick();
  assert.ok((await msgs(off.body.id)).every((m) => m.html.includes('href="https://shop.example/offer?id=7&amp;src=mail"') && !m.html.includes("/v1/t/o/")));
});

test("A/B test: half the list tests two subjects, the better click rate wins, everyone else gets the winner", async () => {
  S.big = (await call("POST", `/orgs/${S.org}/lists`, S.admin, { name: "Big" })).body.id;
  const csv = "email,name\n" + Array.from({ length: 40 }, (_, i) => `p${String(i).padStart(2, "0")}@ab.example,P${i}`).join("\n");
  await call("POST", `/orgs/${S.org}/lists/${S.big}/import`, S.admin, { csv, fileName: "ab.csv", consent: true });
  const body = { name: "Subject test", moduleId: S.mod, listId: S.big, subject: "Version A subject", html: "<p>Hello</p>", variants: [{ subject: "Version B subject", html: "<p>Hello B</p>" }], abTest: { percent: 50, metric: "clicks", waitHours: 1 } };
  const small = await call("POST", `/orgs/${S.org}/campaigns`, S.admin, { ...body, abTest: { percent: 5, metric: "clicks", waitHours: 1 } });
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${small.body.id}/schedule`, S.admin, {})).body.error, "audience_too_small");
  assert.match((await call("POST", `/orgs/${S.org}/campaigns/${small.body.id}/schedule`, S.admin, { localTime: "2030-01-01T09:00" })).body.message, /can't also send by time zone/);
  const k = await call("POST", `/orgs/${S.org}/campaigns`, S.admin, body);
  assert.equal(k.status, 201, JSON.stringify(k.body)); S.ab = k.body.id;
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${S.ab}/schedule`, S.admin, {})).status, 200);
  await campaigns.tick();
  let sent = await msgs(S.ab);
  assert.equal(sent.length, 20);
  const a = sent.filter((m) => m.variant === "A"), b = sent.filter((m) => m.variant === "B");
  assert.ok(a.length > 0 && b.length > 0 && a.every((m) => m.subject === "Version A subject") && b.every((m) => m.subject === "Version B subject"));
  let k2 = (await call("GET", `/orgs/${S.org}/campaigns/${S.ab}`, S.admin)).body;
  assert.equal(k2.status, "sending"); assert.ok(k2.ab_decide_at); assert.equal(k2.winner, null);
  await campaigns.tick();
  assert.equal((await msgs(S.ab)).length, 20, "nothing more until the test has had its time");

  // The relay accepted everything; B got clicks, A didn't.
  await db.query("UPDATE messages SET status = 'accepted' WHERE campaign_id = $1", [S.ab]);
  await db.query("UPDATE messages SET clicked_at = now(), opened_at = now() WHERE campaign_id = $1 AND variant = 'B' AND to_email IN (SELECT to_email FROM messages WHERE campaign_id = $1 AND variant = 'B' ORDER BY to_email LIMIT 2)", [S.ab]);
  await db.query("UPDATE campaigns SET ab_decide_at = now() - interval '1 second' WHERE id = $1", [S.ab]);
  await campaigns.tick();
  k2 = (await call("GET", `/orgs/${S.org}/campaigns/${S.ab}`, S.admin)).body;
  assert.equal(k2.winner, "B"); assert.equal(k2.status, "sent"); assert.equal(k2.ab_result.metric, "clicks");
  sent = await msgs(S.ab);
  assert.equal(sent.length, 40); assert.equal(sent.filter((m) => m.variant === "B").length, b.length + 20);
  assert.equal(k2.stats.versions.find((v: any) => v.variant === "B").clicked, 2);
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${S.ab}/winner`, S.admin, { version: "A" })).body.error, "already_decided");

  // Choosing the winner by hand ends the test early.
  const m = await call("POST", `/orgs/${S.org}/campaigns/${S.ab}/duplicate`, S.admin);
  assert.equal(m.body.variants.length, 1);
  await call("POST", `/orgs/${S.org}/campaigns/${m.body.id}/schedule`, S.admin, {});
  await campaigns.tick();
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${m.body.id}/winner`, S.admin, { version: "C" })).status, 400);
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${m.body.id}/winner`, S.admin, { version: "A" })).body.winner, "A");
  await campaigns.tick();
  const rest = (await msgs(m.body.id)).filter((x) => x.subject === "Version A subject").length;
  assert.equal((await msgs(m.body.id)).length, 40); assert.ok(rest >= 20);
});

test("time-zone sending: the same local time in each person's zone; people without one use the fallback", async () => {
  // A local time that has passed in Kolkata (UTC+5:30) and Kiritimati (UTC+14) but not in Los Angeles or New York.
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(Date.now() - 3_600_000)).map((p) => [p.type, p.value]));
  const local = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  const k = (await call("POST", `/orgs/${S.org}/campaigns`, S.admin, { name: "Morning hello", moduleId: S.mod, listId: S.list, subject: "Good morning", html: "<p>Hi</p>" })).body;
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${k.id}/schedule`, S.admin, { localTime: local, fallbackTimezone: "Mars/Base" })).status, 400);
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns/${k.id}/schedule`, S.admin, { localTime: "2001-01-01T09:00" })).body.fields[0].field, "localTime");
  const s = await call("POST", `/orgs/${S.org}/campaigns/${k.id}/schedule`, S.admin, { localTime: local, fallbackTimezone: "America/New_York" });
  assert.equal(s.status, 200, JSON.stringify(s.body)); assert.equal(s.body.local_send_at, local); assert.equal(s.body.fallback_timezone, "America/New_York");
  await campaigns.tick();
  assert.deepEqual((await msgs(k.id)).map((m) => m.to_email), ["anita@p.example", "ravi@p.example"]);
  assert.equal((await call("GET", `/orgs/${S.org}/campaigns/${k.id}`, S.admin)).body.status, "sending", "John (LA) and Mia (no zone → New York) are still to come");
  await db.query("UPDATE campaigns SET local_send_at = local_send_at - interval '1 day' WHERE id = $1", [k.id]);
  await campaigns.tick();
  assert.equal((await msgs(k.id)).length, 4);
  assert.equal((await call("GET", `/orgs/${S.org}/campaigns/${k.id}`, S.admin)).body.status, "sent");
});
