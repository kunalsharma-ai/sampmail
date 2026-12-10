/**
 * CardDAV and CalDAV over HTTP, as phones and mail apps use them: discovery, address books, calendars, conditional
 * writes, multiget, queries and sync-collection.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
let base = "", root = "", db: pg.Client, close: () => Promise<void>;
const ANITA = "anita@frequentresearch.example", PASS = "anita mailbox passphrase";

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); root = (await app.getUrl()).replace("[::1]", "127.0.0.1"); base = root + "/v1"; close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); });

async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
async function dav(method: string, path: string, opts: { body?: string; headers?: Record<string, string>; user?: string; pass?: string; type?: string } = {}) {
  const auth = Buffer.from(`${opts.user ?? ANITA}:${opts.pass ?? PASS}`).toString("base64");
  const res = await fetch(root + path, { method, redirect: "manual", headers: { authorization: `Basic ${auth}`, ...(opts.body ? { "content-type": opts.type ?? "application/xml; charset=utf-8" } : {}), ...opts.headers }, body: opts.body });
  return { status: res.status, headers: res.headers, text: await res.text() };
}
const propfind = (props: string) => `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:x1="http://apple.com/ns/ical/"><d:prop>${props}</d:prop></d:propfind>`;
const vcard = (uid: string, fn: string, email: string, extra = "") => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${fn}\r\nEMAIL;TYPE=INTERNET,WORK:${email}\r\n${extra}END:VCARD\r\n`;
const hrefs = (xml: string) => [...xml.matchAll(/<d:href>([^<]+)<\/d:href>/g)].map((m) => m[1]);
const BOOK = `/dav/addressbooks/${ANITA}/contacts/`;

test("set up a mailbox", async () => {
  const owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  const org = (await call("POST", "/orgs", { token: owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${org}/domains`, { token: owner, body: { name: "frequentresearch.example" } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token: owner });
  for (const [l, n] of [["anita", "Anita Rao"], ["ravi", "Ravi Kumar"]]) assert.equal((await call("POST", `/orgs/${org}/mailboxes`, { token: owner, body: { domainId: d.id, localPart: l, name: n, password: PASS } })).status, 201);
});

test("discovery: well-known redirect, principal, home sets; mailbox password required", async () => {
  const wk = await dav("PROPFIND", "/.well-known/carddav");
  assert.equal(wk.status, 301); assert.equal(wk.headers.get("location"), "/dav/");
  assert.equal((await dav("PROPFIND", "/dav/", { pass: "wrong" })).status, 401);
  const unauth = await fetch(root + "/dav/", { method: "PROPFIND" });
  assert.equal(unauth.status, 401); assert.match(unauth.headers.get("www-authenticate") ?? "", /Basic realm="SampMail"/);
  const r = await dav("PROPFIND", "/dav/", { body: propfind("<d:current-user-principal/>"), headers: { depth: "0" } });
  assert.equal(r.status, 207); assert.match(r.text, /<d:current-user-principal><d:href>\/dav\/principals\/anita@frequentresearch\.example\/<\/d:href>/);
  const p = await dav("PROPFIND", `/dav/principals/${ANITA}/`, { body: propfind("<card:addressbook-home-set/><cal:calendar-home-set/><cal:calendar-user-address-set/><d:displayname/><d:resourcetype/><x1:nope/>"), headers: { depth: "0" } });
  assert.match(p.text, /addressbook-home-set><d:href>\/dav\/addressbooks\/anita@frequentresearch\.example\/</);
  assert.match(p.text, /calendar-home-set><d:href>\/dav\/calendars\/anita@frequentresearch\.example\/</);
  assert.match(p.text, /mailto:anita@frequentresearch\.example/); assert.match(p.text, /<d:displayname>Anita Rao</);
  assert.match(p.text, /<x1:nope\/><\/d:prop><d:status>HTTP\/1\.1 404/, "unknown properties are reported missing");
  assert.equal((await dav("PROPFIND", `/dav/addressbooks/ravi@frequentresearch.example/`, { headers: { depth: "1" } })).status, 403, "another mailbox's data");
  // Ravi signing in can't use Anita's path either.
  assert.equal((await dav("PROPFIND", BOOK, { user: "ravi@frequentresearch.example" })).status, 403);
});

test("address book: list, create, read, conditional update, UID clash, delete", async () => {
  const home = await dav("PROPFIND", `/dav/addressbooks/${ANITA}/`, { body: propfind("<d:resourcetype/><d:displayname/><cs:getctag/><d:sync-token/>"), headers: { depth: "1" } });
  assert.deepEqual(hrefs(home.text), [`/dav/addressbooks/${ANITA}/`, BOOK]);
  assert.match(home.text, /<card:addressbook\/>/);

  const put = await dav("PUT", `${BOOK}meena.vcf`, { body: vcard("u-meena", "Meena Shah", "meena@client.example", "TEL;TYPE=CELL:+91 98100 00000\r\nX-CUSTOM:kept\r\n"), type: "text/vcard", headers: { "if-none-match": "*" } });
  assert.equal(put.status, 201); const etag = put.headers.get("etag")!; assert.ok(etag);
  assert.equal((await dav("PUT", `${BOOK}meena.vcf`, { body: vcard("u-meena", "Meena", "m@x.example"), type: "text/vcard", headers: { "if-none-match": "*" } })).status, 412, "If-None-Match: * on an existing card");
  assert.equal((await dav("PUT", `${BOOK}other.vcf`, { body: vcard("u-meena", "Dup", "d@x.example"), type: "text/vcard" })).status, 409, "same UID twice");
  assert.equal((await dav("PUT", `${BOOK}bad.vcf`, { body: "hello", type: "text/vcard" })).status, 400);

  const get = await dav("GET", `${BOOK}meena.vcf`);
  assert.equal(get.status, 200); assert.equal(get.headers.get("etag"), etag); assert.match(get.text, /X-CUSTOM:kept/);
  assert.equal((await dav("PUT", `${BOOK}meena.vcf`, { body: vcard("u-meena", "Meena S.", "meena@client.example"), type: "text/vcard", headers: { "if-match": '"stale"' } })).status, 412);
  const upd = await dav("PUT", `${BOOK}meena.vcf`, { body: vcard("u-meena", "Meena Shah", "meena@client.example", "ORG:Client Co\r\n"), type: "text/vcard", headers: { "if-match": etag } });
  assert.equal(upd.status, 204); assert.notEqual(upd.headers.get("etag"), etag);

  await dav("PUT", `${BOOK}ravi.vcf`, { body: vcard("u-ravi", "Ravi Kumar", "ravi@partner.example"), type: "text/vcard" });
  const list = await dav("PROPFIND", BOOK, { body: propfind("<d:getetag/><d:getcontenttype/>"), headers: { depth: "1" } });
  assert.deepEqual(hrefs(list.text).slice(1), [`${BOOK}meena.vcf`, `${BOOK}ravi.vcf`]);

  const mg = await dav("REPORT", BOOK, { body: `<card:addressbook-multiget xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop><d:href>${BOOK}ravi.vcf</d:href><d:href>${BOOK}gone.vcf</d:href></card:addressbook-multiget>`, headers: { depth: "1" } });
  assert.equal(mg.status, 207); assert.match(mg.text, /FN:Ravi Kumar/); assert.match(mg.text, /gone\.vcf<\/d:href><d:status>HTTP\/1\.1 404/);
  const q = await dav("REPORT", BOOK, { body: `<card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/></d:prop><card:filter><card:prop-filter name="EMAIL"><card:text-match match-type="contains">client.example</card:text-match></card:prop-filter></card:filter></card:addressbook-query>` });
  assert.deepEqual(hrefs(q.text), [`${BOOK}meena.vcf`]);
});

test("sync-collection: everything first, then only what changed, including deletions", async () => {
  const report = (token: string) => `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
  const first = await dav("REPORT", BOOK, { body: report("") });
  assert.equal(first.status, 207); assert.deepEqual(hrefs(first.text).sort(), [`${BOOK}meena.vcf`, `${BOOK}ravi.vcf`]);
  const token = /<d:sync-token>([^<]+)<\/d:sync-token>/.exec(first.text)![1];
  assert.deepEqual(hrefs((await dav("REPORT", BOOK, { body: report(token) })).text), [], "nothing new");
  await dav("DELETE", `${BOOK}ravi.vcf`);
  await dav("PUT", `${BOOK}zoya.vcf`, { body: vcard("u-zoya", "Zoya", "zoya@x.example"), type: "text/vcard" });
  const delta = await dav("REPORT", BOOK, { body: report(token) });
  assert.match(delta.text, /ravi\.vcf<\/d:href><d:status>HTTP\/1\.1 404/); assert.match(delta.text, /zoya\.vcf<\/d:href><d:propstat>/);
  assert.equal((await dav("REPORT", BOOK, { body: report("http://sampmail.invalid/sync/999999") })).status, 403, "unknown token: client starts over");
  assert.equal((await dav("GET", `${BOOK}ravi.vcf`)).status, 404);
});

test("calendars: default calendar and tasks, MKCALENDAR, events by time range, tasks kept apart", async () => {
  const CAL = `/dav/calendars/${ANITA}/`;
  const home = await dav("PROPFIND", CAL, { body: propfind("<d:resourcetype/><d:displayname/><cal:supported-calendar-component-set/><x1:calendar-color/>"), headers: { depth: "1" } });
  assert.deepEqual(hrefs(home.text), [CAL, `${CAL}calendar/`, `${CAL}tasks/`]);
  assert.match(home.text, /<cal:comp name="VTODO"\/>/);

  const mk = await dav("MKCALENDAR", `${CAL}panels/`, { body: `<cal:mkcalendar xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:x1="http://apple.com/ns/ical/"><d:set><d:prop><d:displayname>Panel fieldwork</d:displayname><x1:calendar-color>#FF7185FF</x1:calendar-color></d:prop></d:set></cal:mkcalendar>` });
  assert.equal(mk.status, 201);
  assert.match((await dav("PROPFIND", `${CAL}panels/`, { body: propfind("<d:displayname/><x1:calendar-color/>"), headers: { depth: "0" } })).text, /Panel fieldwork.*#FF7185/s);

  const ev = (uid: string, start: string, end: string, extra = "") => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20261201T000000Z\r\nDTSTART;TZID=Asia/Kolkata:${start}\r\nDTEND;TZID=Asia/Kolkata:${end}\r\nSUMMARY:${uid}\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`;
  assert.equal((await dav("PUT", `${CAL}calendar/a.ics`, { body: ev("standup", "20261214T100000", "20261214T103000"), type: "text/calendar" })).status, 201);
  await dav("PUT", `${CAL}calendar/b.ics`, { body: ev("review", "20261220T150000", "20261220T160000"), type: "text/calendar" });
  await dav("PUT", `${CAL}calendar/c.ics`, { body: ev("weekly", "20261101T090000", "20261101T093000", "RRULE:FREQ=WEEKLY\r\n"), type: "text/calendar" });
  const todo = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VTODO\r\nUID:t1\r\nSUMMARY:Send report\r\nDUE;VALUE=DATE:20261215\r\nEND:VTODO\r\nEND:VCALENDAR\r\n`;
  assert.equal((await dav("PUT", `${CAL}calendar/t1.ics`, { body: todo, type: "text/calendar" })).status, 400, "the main calendar holds events only");
  assert.equal((await dav("PUT", `${CAL}tasks/t1.ics`, { body: todo, type: "text/calendar" })).status, 201);

  const stored = (await db.query("SELECT title, starts_at FROM dav_objects WHERE name = 'a.ics'")).rows[0];
  assert.equal(stored.starts_at.toISOString(), "2026-12-14T04:30:00.000Z", "Asia/Kolkata 10:00 is 04:30 UTC");

  const query = (start: string, end: string) => `<cal:calendar-query xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><cal:calendar-data/></d:prop><cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="VEVENT"><cal:time-range start="${start}" end="${end}"/></cal:comp-filter></cal:comp-filter></cal:filter></cal:calendar-query>`;
  const week = await dav("REPORT", `${CAL}calendar/`, { body: query("20261214T000000Z", "20261219T000000Z"), headers: { depth: "1" } });
  assert.deepEqual(hrefs(week.text).sort(), [`${CAL}calendar/a.ics`, `${CAL}calendar/c.ics`], "the meeting that week and the open-ended weekly series");
  assert.match(week.text, /BEGIN:VEVENT/);
  const before = await dav("REPORT", `${CAL}calendar/`, { body: query("20260101T000000Z", "20260201T000000Z"), headers: { depth: "1" } });
  assert.deepEqual(hrefs(before.text), []);

  // Deleting a calendar removes it and what's in it.
  assert.equal((await dav("DELETE", `${CAL}panels/`)).status, 204);
  assert.equal((await dav("PROPFIND", `${CAL}panels/`, { headers: { depth: "0" } })).status, 404);
});

test("a suspended mailbox can't sync", async () => {
  await db.query("UPDATE mailboxes SET status = 'suspended' WHERE address = $1", [ANITA]);
  assert.equal((await dav("PROPFIND", BOOK, { headers: { depth: "1" } })).status, 401);
  await db.query("UPDATE mailboxes SET status = 'active' WHERE address = $1", [ANITA]);
});
