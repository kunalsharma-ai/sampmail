/**
 * My Email extras: bookmarks, email to task, the promise tracker and the relationship map, against a real Dovecot.
 * Skipped where Dovecot isn't installed.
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
import { ImapFlow } from "imapflow";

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



const day = (n: number) => new Date(Date.now() - n * 864e5);
function raw(o: { from: string; to: string; subject: string; text: string; date: Date; id: string; inReplyTo?: string }) {
  return [`From: ${o.from}`, `To: ${o.to}`, `Subject: ${o.subject}`, `Date: ${o.date.toUTCString()}`, `Message-ID: <${o.id}@test>`, ...(o.inReplyTo ? [`In-Reply-To: <${o.inReplyTo}@test>`] : []), "Content-Type: text/plain; charset=utf-8", "", o.text, ""].join("\r\n");
}
async function seed() {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect();
  try {
    await c.mailboxCreate("Sent").catch(() => null);
    await c.mailboxCreate("Projects").catch(() => null);
    const meena = "Meena Shah <meena@client.example>";
    await c.append("INBOX", raw({ from: meena, to: ANITA, subject: "Brief for the healthcare study", text: "Hi Anita,\nPlease see the brief. We will send the sample file by Friday.\nThanks", date: day(6), id: "m1" }));
    await c.append("Sent", raw({ from: ANITA, to: meena, subject: "Re: Brief for the healthcare study", text: "Hi Meena,\nThanks. I'll share the revised quotation tomorrow. Could you confirm the sample size?\n\nOn Tue Meena wrote:\n> We will send the sample file by Friday.", date: day(5), id: "a1", inReplyTo: "m1" }), ["\\Seen"]);
    await c.append("INBOX", raw({ from: meena, to: ANITA, subject: "Re: Brief for the healthcare study", text: "Got it, thanks.", date: day(4), id: "m2", inReplyTo: "a1" }));
    await c.append("INBOX", raw({ from: "Ravi <ravi@vendor.example>", to: ANITA, subject: "Invoice question", text: "Can you check the invoice?", date: day(3), id: "r1" }));
    await c.append("INBOX", raw({ from: "GitHub <notifications@github.com>", to: ANITA, subject: "New issue", text: "We will close this issue tomorrow.", date: day(2), id: "g1" }));
    await c.append("Projects", raw({ from: meena, to: ANITA, subject: "Contract", text: "Signed contract attached.", date: day(1), id: "c1" }));
  } finally { await c.logout(); }
}

test("bookmarks: a message (found again after it moves) and a link", { skip }, async () => {
  await seed();
  const list = (await call("GET", "/webmail/messages?folder=Projects", { webmail: S.W })).body.messages;
  const uid = list[0].uid;
  const b = await call("POST", "/webmail/bookmarks", { webmail: S.W, body: { kind: "message", folder: "Projects", uid, note: "the signed one" } });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  const again = await call("POST", "/webmail/bookmarks", { webmail: S.W, body: { kind: "message", folder: "Projects", uid } });
  assert.equal(again.body.id, b.body.id);
  const l = await call("POST", "/webmail/bookmarks", { webmail: S.W, body: { kind: "link", url: "https://example.com/brief", title: "" } });
  assert.equal(l.status, 201);
  assert.equal((await call("POST", "/webmail/bookmarks", { webmail: S.W, body: { kind: "link", url: "javascript:alert(1)" } })).status, 400);
  let all = (await call("GET", "/webmail/bookmarks", { webmail: S.W })).body;
  assert.equal(all.length, 2);
  const m = all.find((x: any) => x.kind === "message");
  assert.equal(m.title, "Contract"); assert.equal(m.note, "the signed one"); assert.match(m.sender, /meena@client.example/);
  assert.equal(all.find((x: any) => x.kind === "link").title, "example.com");
  assert.equal((await call("GET", "/webmail/bookmarks?q=signed", { webmail: S.W })).body.length, 1);

  // Moved to the inbox: still found.
  assert.ok((await call("POST", `/webmail/messages/${uid}/move`, { webmail: S.W, body: { folder: "Projects", to: "INBOX" } })).status < 300);
  const where = await call("GET", `/webmail/bookmarks/${b.body.id}/locate`, { webmail: S.W });
  assert.equal(where.status, 200, JSON.stringify(where.body)); assert.equal(where.body.folder, "INBOX");
  const opened = (await call("GET", `/webmail/messages/${where.body.uid}?folder=INBOX`, { webmail: S.W })).body;
  assert.equal(opened.subject, "Contract");

  assert.equal((await call("PATCH", `/webmail/bookmarks/${l.body.id}`, { webmail: S.W, body: { title: "Client brief" } })).status, 200);
  assert.equal((await call("DELETE", `/webmail/bookmarks/${l.body.id}`, { webmail: S.W })).status, 200);
  all = (await call("GET", "/webmail/bookmarks", { webmail: S.W })).body;
  assert.equal(all.length, 1);
  assert.equal((await call("GET", "/webmail/bookmarks", {})).status, 401);
});

test("email to task: suggested title and date, saved in the task list", { skip }, async () => {
  const inbox = (await call("GET", "/webmail/messages?folder=INBOX", { webmail: S.W })).body.messages;
  const brief = inbox.find((m: any) => m.subject === "Brief for the healthcare study");
  const d = await call("GET", `/webmail/messages/${brief.uid}/task?folder=INBOX&tz=Asia%2FKolkata`, { webmail: S.W });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.body.title, "Brief for the healthcare study");
  assert.match(d.body.due, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(d.body.description, /meena@client.example/); assert.match(d.body.description, /Message-ID: <m1@test>/);
  const t = await call("POST", `/webmail/messages/${brief.uid}/task`, { webmail: S.W, body: { folder: "INBOX", title: "Review the brief", due: "2026-12-31", description: d.body.description, priority: 1 } });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const tasks = (await call("GET", "/webmail/tasks", { webmail: S.W })).body.items;
  const saved = tasks.find((x: any) => x.title === "Review the brief");
  assert.ok(saved); assert.equal(saved.due, "2026-12-31"); assert.match(saved.description, /healthcare study/);
  assert.equal((await call("POST", `/webmail/messages/99999/task`, { webmail: S.W, body: { folder: "INBOX", title: "x" } })).status, 404);
});

test("promise tracker: finds mine in Sent and theirs in the inbox, skips machines and quotes", { skip }, async () => {
  const s = await call("POST", "/webmail/promises/scan", { webmail: S.W, body: { days: 30, tz: "Asia/Kolkata" } });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal(s.body.found, 2);
  let p = (await call("GET", "/webmail/promises", { webmail: S.W })).body;
  assert.equal(p.items.length, 2);
  const mine = p.items.find((x: any) => x.direction === "mine"), theirs = p.items.find((x: any) => x.direction === "theirs");
  assert.equal(mine.sentence, "I'll share the revised quotation tomorrow."); assert.equal(mine.counterpart, "meena@client.example");
  assert.equal(mine.overdue, true); assert.equal(mine.folder, "Sent");
  assert.equal(theirs.sentence, "We will send the sample file by Friday."); assert.equal(theirs.counterpartName, "Meena Shah");
  // Scanning again finds nothing new.
  assert.equal((await call("POST", "/webmail/promises/scan", { webmail: S.W, body: {} })).body.found, 0);

  const t = await call("POST", `/webmail/promises/${theirs.id}/task`, { webmail: S.W, body: {} });
  assert.equal(t.status, 201);
  assert.equal((await call("POST", `/webmail/promises/${theirs.id}/task`, { webmail: S.W, body: {} })).body.existing, true);
  const task = (await call("GET", "/webmail/tasks", { webmail: S.W })).body.items.find((x: any) => x.id === t.body.id);
  assert.match(task.title, /^Chase Meena Shah: We will send the sample file/);

  assert.equal((await call("PATCH", `/webmail/promises/${mine.id}`, { webmail: S.W, body: { status: "done" } })).status, 200);
  assert.equal((await call("PATCH", `/webmail/promises/${theirs.id}`, { webmail: S.W, body: { due: "2027-01-05" } })).status, 200);
  p = (await call("GET", "/webmail/promises", { webmail: S.W })).body;
  assert.deepEqual(p.items.map((x: any) => [x.direction, x.due]), [["theirs", "2027-01-05"]]);
  assert.equal((await call("GET", "/webmail/promises?status=all", { webmail: S.W })).body.items.length, 2);
  assert.ok(p.lastScan);
});

test("relationship map: who, how often, reply times, waiting on you", { skip }, async () => {
  const r = await call("GET", "/webmail/relationships?days=90", { webmail: S.W });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const meena = r.body.people.find((p: any) => p.address === "meena@client.example");
  const ravi = r.body.people.find((p: any) => p.address === "ravi@vendor.example");
  assert.ok(meena && ravi);
  assert.ok(!r.body.people.some((p: any) => p.address.includes("github")));
  assert.equal(meena.sent, 1); assert.ok(meena.received >= 2);
  assert.equal(meena.myReplyHours, 24); assert.equal(meena.theirReplyHours, 24);
  assert.equal(meena.strength, 1);
  assert.equal(ravi.waitingOnYou.subject, "Invoice question"); assert.equal(meena.waitingOnYou, null);
  assert.equal(r.body.domains[0].domain, "client.example");
  assert.equal((await call("GET", "/webmail/relationships?days=2", { webmail: S.W })).status, 400);
});
