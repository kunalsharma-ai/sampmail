/**
 * Contacts, calendar and tasks in the web app (webmail session), sharing one store with CardDAV/CalDAV, and meeting
 * invitations sent through the mailbox's own SMTP sign-in. Skipped where Dovecot isn't installed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
let base = "", root = "", db: pg.Client, dovecot: Awaited<ReturnType<typeof startDovecot>> | null = null;
const closers: (() => Promise<void>)[] = [];
const sent: { user: string; to: string[]; raw: string }[] = [];
const smtp = new SMTPServer({
  authOptional: false, allowInsecureAuth: true, disabledCommands: ["STARTTLS"], logger: false,
  onAuth(a, _s, cb) { cb(null, { user: a.username }); },
  onData(stream, s, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { sent.push({ user: String(s.user), to: s.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(c).toString() }); cb(); }); },
});
const ANITA = "anita@frequentresearch.example", PASS = "anita mailbox passphrase";

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  if (hasDovecot) dovecot = await startDovecot(url);
  const cfg: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    webmail: { imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" }, rejectUnauthorized: true },
  };
  const app = await createApp(cfg, dns);
  await app.listen(0, "127.0.0.1"); root = (await app.getUrl()).replace("[::1]", "127.0.0.1"); base = root + "/v1"; closers.push(() => app.close());
});
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const dav = async (method: string, path: string, body?: string) => {
  const res = await fetch(root + path, { method, headers: { authorization: `Basic ${Buffer.from(`${ANITA}:${PASS}`).toString("base64")}`, ...(body ? { "content-type": "text/plain" } : {}), depth: "1" }, body });
  return { status: res.status, text: await res.text(), etag: res.headers.get("etag") };
};
const S: Record<string, any> = {};
const skip = !hasDovecot && "Dovecot not installed";

test("set up", { skip }, async () => {
  const owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  const org = (await call("POST", "/orgs", { token: owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${org}/domains`, { token: owner, body: { name: "frequentresearch.example" } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token: owner });
  for (const [l, n] of [["anita", "Anita Rao"], ["ravi", "Ravi Kumar"]]) await call("POST", `/orgs/${org}/mailboxes`, { token: owner, body: { domainId: d.id, localPart: l, name: n, password: PASS } });
  S.W = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
  assert.ok(S.W);
});

test("contacts: add, edit with etag, search, suggest from contacts and colleagues, delete; phones see the same cards", { skip }, async () => {
  const bad = await call("POST", "/webmail/contacts", { webmail: S.W, body: { emails: [{ value: "nope" }] } });
  assert.equal(bad.status, 400);
  const c = await call("POST", "/webmail/contacts", { webmail: S.W, body: { firstName: "Meena", lastName: "Shah", emails: [{ type: "work", value: "Meena@Client.example" }], phones: [{ type: "cell", value: "+91 98100 00000" }], org: "Client Co" } });
  assert.equal(c.status, 201, JSON.stringify(c.body)); assert.equal(c.body.name, "Meena Shah"); assert.equal(c.body.emails[0].value, "meena@client.example");
  const card = await dav("GET", `/dav/addressbooks/${ANITA}/contacts/${c.body.id}`);
  assert.match(card.text, /FN:Meena Shah/); assert.match(card.text, /TEL;TYPE=CELL,PREF:\+91 98100 00000/);
  // A phone adds a field SampMail doesn't edit; editing in the web app keeps it.
  const withPhoto = card.text.replace("END:VCARD", "X-PHONETIC-FIRST-NAME:Meena\r\nEND:VCARD");
  const put = await fetch(`${root}/dav/addressbooks/${ANITA}/contacts/${c.body.id}`, { method: "PUT", headers: { authorization: `Basic ${Buffer.from(`${ANITA}:${PASS}`).toString("base64")}`, "if-match": card.etag! }, body: withPhoto });
  assert.equal(put.status, 204);
  assert.equal((await call("PUT", `/webmail/contacts/${c.body.id}`, { webmail: S.W, body: { firstName: "Meena", lastName: "Shah", name: "Meena S.", emails: [{ value: "meena@client.example" }], etag: c.body.etag } })).status, 412, "stale etag");
  const list = (await call("GET", "/webmail/contacts?q=client", { webmail: S.W })).body.items;
  assert.equal(list.length, 1);
  const e = await call("PUT", `/webmail/contacts/${c.body.id}`, { webmail: S.W, body: { firstName: "Meena", lastName: "Shah", name: "Meena S.", emails: [{ value: "meena@client.example" }], etag: list[0].etag } });
  assert.equal(e.status, 200); assert.equal(e.body.name, "Meena S.");
  assert.match((await dav("GET", `/dav/addressbooks/${ANITA}/contacts/${c.body.id}`)).text, /X-PHONETIC-FIRST-NAME:Meena/);

  const sug = (await call("GET", "/webmail/contacts/suggest?q=e", { webmail: S.W })).body;
  assert.deepEqual(sug.map((x: any) => [x.address, x.source]).sort(), [["meena@client.example", "contacts"], ["ravi@frequentresearch.example", "organisation"]]);
  assert.equal((await call("DELETE", `/webmail/contacts/${c.body.id}`, { webmail: S.W })).status, 200);
  assert.deepEqual((await call("GET", "/webmail/contacts", { webmail: S.W })).body.items, []);
});

test("calendar: events with time zones, recurring events expanded, invitations by email, edits and cancellations", { skip }, async () => {
  const cals = (await call("GET", "/webmail/calendars", { webmail: S.W })).body;
  const main = cals.find((c: any) => c.slug === "calendar").id;
  const ev = await call("POST", `/webmail/events/${main}`, { webmail: S.W, body: { title: "Panel review", start: "2026-12-15T15:00", end: "2026-12-15T16:00", timezone: "Asia/Kolkata", location: "Room 4", attendees: ["ravi@frequentresearch.example", "meena@client.example"] } });
  assert.equal(ev.status, 201, JSON.stringify(ev.body)); assert.deepEqual(ev.body.invited, ["ravi@frequentresearch.example", "meena@client.example"]);
  const inv = sent.at(-1)!;
  assert.equal(inv.user, ANITA); assert.deepEqual(inv.to.sort(), ["meena@client.example", "ravi@frequentresearch.example"]);
  assert.match(inv.raw, /Subject: Invitation: Panel review/); assert.match(inv.raw, /text\/calendar; charset=utf-8; method=REQUEST/i); assert.match(inv.raw, /ATTENDEE;ROLE=REQ-PARTICIPANT/);

  await dav("PUT", `/dav/calendars/${ANITA}/calendar/standup.ics`, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//p//EN\r\nBEGIN:VEVENT\r\nUID:standup\r\nDTSTAMP:20261201T000000Z\r\nDTSTART;TZID=Asia/Kolkata:20261201T093000\r\nDTEND;TZID=Asia/Kolkata:20261201T094500\r\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE\r\nSUMMARY:Standup\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
  const week = (await call("GET", `/webmail/events?from=${encodeURIComponent("2026-12-14T00:00:00+05:30")}&to=${encodeURIComponent("2026-12-21T00:00:00+05:30")}`, { webmail: S.W })).body.events;
  assert.deepEqual(week.map((x: any) => [x.title, x.start]), [["Standup", "2026-12-14T04:00:00.000Z"], ["Panel review", "2026-12-15T09:30:00.000Z"], ["Standup", "2026-12-16T04:00:00.000Z"]]);

  const one = (await call("GET", `/webmail/events/${main}/${ev.body.id}`, { webmail: S.W })).body;
  assert.equal(one.location, "Room 4"); assert.equal(one.attendees.length, 2);
  const moved = await call("PUT", `/webmail/events/${main}/${ev.body.id}`, { webmail: S.W, body: { title: "Panel review", start: "2026-12-16T15:00", end: "2026-12-16T16:00", timezone: "Asia/Kolkata", attendees: ["ravi@frequentresearch.example"], invite: false, etag: one.etag } });
  assert.equal(moved.status, 200); assert.deepEqual(moved.body.invited, []);
  assert.match((await dav("GET", `/dav/calendars/${ANITA}/calendar/${ev.body.id}`)).text, /SEQUENCE:1/);
  const n = sent.length;
  assert.equal((await call("DELETE", `/webmail/events/${main}/${ev.body.id}`, { webmail: S.W })).status, 200);
  assert.equal(sent.length, n + 1); assert.match(sent.at(-1)!.raw, /Subject: Cancelled: Panel review/); assert.match(sent.at(-1)!.raw, /method=CANCEL/i);
  assert.equal((await call("POST", `/webmail/events/${main}`, { webmail: S.W, body: { title: "x", start: "2026-12-16T15:00", end: "2026-12-16T14:00", timezone: "Asia/Kolkata" } })).status, 400);
});

test("tasks: add, complete, list; calendars can be added and removed but the last one stays", { skip }, async () => {
  const lists = (await call("GET", "/webmail/tasks", { webmail: S.W })).body.lists;
  const t = await call("POST", `/webmail/tasks/${lists[0].id}`, { webmail: S.W, body: { title: "Send panel report", due: "2026-12-18" } });
  assert.equal(t.status, 201);
  await call("POST", `/webmail/tasks/${lists[0].id}`, { webmail: S.W, body: { title: "Book travel" } });
  const done = await call("PUT", `/webmail/tasks/${lists[0].id}/${t.body.id}`, { webmail: S.W, body: { title: "Send panel report", due: "2026-12-18", done: true, etag: t.body.etag } });
  assert.equal(done.status, 200);
  assert.deepEqual((await call("GET", "/webmail/tasks", { webmail: S.W })).body.items.map((x: any) => [x.title, x.done, x.due]), [["Book travel", false, null], ["Send panel report", true, "2026-12-18"]]);
  assert.match((await dav("GET", `/dav/calendars/${ANITA}/tasks/${t.body.id}`)).text, /STATUS:COMPLETED/);

  const c = await call("POST", "/webmail/calendars", { webmail: S.W, body: { name: "Fieldwork", color: "#FF7185" } });
  assert.equal(c.status, 201);
  assert.equal((await call("DELETE", `/webmail/calendars/${c.body.id}`, { webmail: S.W })).status, 200);
  const main = (await call("GET", "/webmail/calendars", { webmail: S.W })).body.find((x: any) => x.slug === "calendar").id;
  assert.equal((await call("DELETE", `/webmail/calendars/${main}`, { webmail: S.W })).body.error, "last_calendar");
});
