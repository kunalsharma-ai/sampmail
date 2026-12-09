/**
 * Shared inboxes end to end: real API, PostgreSQL and an SMTP server as the relay. Mail arrives as Postfix would hand
 * it over, is threaded into conversations, and the team assigns, notes and replies; replies go through the relay with
 * thread headers, and the customer's answer lands back in the same conversation.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { simpleParser, type ParsedMail } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const TOKEN = "relay-token-for-tests-0123456789";

const received: { rcpt: string[]; raw: string; m: ParsedMail }[] = [];
const smtp = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, s, cb) {
    const c: Buffer[] = []; stream.on("data", (x) => c.push(x));
    stream.on("end", async () => { const raw = Buffer.concat(c); received.push({ rcpt: s.envelope.rcptTo.map((r) => r.address), raw: raw.toString(), m: await simpleParser(raw) }); cb(); });
  },
});
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, delivery: DeliveryWorker;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 8), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: "bounce.mail.example.com", relayInboundToken: TOKEN, allowPrivateWebhooks: false,
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  delivery = app.get(DeliveryWorker);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const compose = (o: Record<string, unknown>) => new Promise<Buffer>((res, rej) => new MailComposer(o).compile().build((e, b) => (e ? rej(e) : res(b))));
async function deliver(rcpt: string, o: Record<string, unknown>, token = TOKEN) {
  const res = await fetch(`${base}/relay/shared?rcpt=${encodeURIComponent(rcpt)}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "message/rfc822" }, body: new Uint8Array(await compose(o)) });
  return { status: res.status, body: await res.json() };
}
const flush = async () => { while (await delivery.tick()); await new Promise((r) => setTimeout(r, 150)); };
const S: Record<string, any> = {};

test("setup: team and a verified domain", async () => {
  S.owner = (await call("POST", "/auth/register", undefined, { email: "kunal@fr.example", name: "Kunal", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.owner, { name: "Frequent Research" })).body.id;
  for (const [k, role] of [["anita", "member"], ["bill", "billing"]] as const) {
    S[k] = (await call("POST", "/auth/register", undefined, { email: `${k}@fr.example`, name: k[0].toUpperCase() + k.slice(1), password: "a long enough passphrase" })).body.token;
    S[`${k}Id`] = (await call("GET", "/me", S[k])).body.id;
    await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [S.org, S[`${k}Id`], role]);
  }
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "mfr.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.owner);
  S.domain = d.id;
  const u = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "unverified.example" })).body; S.unverified = u.id;
});

test("creating an inbox: admins only, verified domains, free addresses", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/inboxes`, S.anita, { domainId: S.domain, localPart: "support", name: "MFR Support" })).status, 403);
  assert.equal((await call("POST", `/orgs/${S.org}/inboxes`, S.owner, { domainId: S.unverified, localPart: "support", name: "x" })).body.error, "domain_not_verified");
  assert.equal((await call("POST", `/orgs/${S.org}/inboxes`, S.owner, { domainId: S.domain, localPart: "postmaster", name: "x" })).body.error, "reserved");
  await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: "anita", name: "Anita", quotaMb: 1024 });
  assert.equal((await call("POST", `/orgs/${S.org}/inboxes`, S.owner, { domainId: S.domain, localPart: "anita", name: "x" })).status, 409);
  const i = await call("POST", `/orgs/${S.org}/inboxes`, S.owner, { domainId: S.domain, localPart: "support", name: "MFR Support" });
  assert.equal(i.status, 201, JSON.stringify(i.body)); assert.equal(i.body.address, "support@mfr.example"); S.inbox = i.body.id;
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: "support", name: "x", quotaMb: 1024 })).status, 409, "mailboxes can't take a shared inbox's address");
  await call("PATCH", `/orgs/${S.org}/inboxes/${S.inbox}`, S.owner, { signature: "MFR Support team\nhttps://mfr.example/help" });
  // Postfix's views.
  assert.deepEqual((await db.query("SELECT address FROM mail_shared_inboxes")).rows, [{ address: "support@mfr.example" }]);
  assert.ok((await db.query("SELECT 1 FROM mail_domains WHERE domain = 'mfr.example'")).rowCount);
  assert.equal((await call("GET", `/orgs/${S.org}/inboxes`, S.bill)).status, 403, "billing-only members don't see support mail");
});

test("inbound mail from Postfix becomes a conversation", async () => {
  const mail = { from: "Rohit K <rohit@gmail.example>", to: "support@mfr.example", subject: "Points not credited for survey FR-2291", messageId: "<abc123@gmail.example>",
    text: "I completed survey FR-2291 on 7 Dec but my 120 points still aren't showing.", html: "<p>I completed survey <b>FR-2291</b> on 7 Dec but my 120 points still aren't showing.</p><img src=\"https://tracker.example/p.gif\">",
    attachments: [{ filename: "screenshot.png", content: Buffer.from("fake-png-bytes"), contentType: "image/png" }] };
  assert.equal((await deliver("support@mfr.example", mail, "wrong")).status, 401);
  assert.equal((await deliver("nobody@mfr.example", mail)).status, 404);
  const r = await deliver("support@mfr.example", mail);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.attachments, 1); S.conv = r.body.conversation;
  assert.equal((await deliver("support@mfr.example", mail)).body.duplicate, true, "Postfix retrying the same mail doesn't duplicate it");

  const list = (await call("GET", `/orgs/${S.org}/inboxes/${S.inbox}/conversations`, S.anita)).body;
  assert.deepEqual(list.conversations.map((c: any) => [c.subject, c.customer_email, c.customer_name, c.status, c.messages, c.last_kind]),
    [["Points not credited for survey FR-2291", "rohit@gmail.example", "Rohit K", "open", 1, "inbound"]]);
  assert.match(list.conversations[0].snippet, /^I completed survey FR-2291/);
  const inboxes = (await call("GET", `/orgs/${S.org}/inboxes`, S.anita)).body;
  assert.deepEqual([inboxes[0].open, inboxes[0].unassigned, inboxes[0].mine], [1, 1, 0]);

  const c = (await call("GET", `/orgs/${S.org}/conversations/${S.conv}`, S.anita)).body;
  assert.equal(c.messages[0].kind, "inbound"); assert.match(c.messages[0].html, /<b>FR-2291<\/b>/);
  assert.deepEqual(c.team.map((t: any) => t.name).sort(), ["Anita", "Kunal"]);
  const att = c.messages[0].attachments[0];
  assert.equal(att.filename, "screenshot.png");
  const dl = await fetch(`${base}/orgs/${S.org}/conversations/${S.conv}/attachments/${att.id}`, { headers: { authorization: `Bearer ${S.anita}` } });
  assert.equal(dl.headers.get("content-type"), "application/octet-stream"); assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), "fake-png-bytes");
});

test("assign, note, reply: the reply goes out as the inbox, threaded, and the customer's answer comes back", async () => {
  assert.equal((await call("PATCH", `/orgs/${S.org}/conversations/${S.conv}`, S.anita, { assigneeId: S.billId })).status, 400, "only people who work the inbox");
  let c = (await call("PATCH", `/orgs/${S.org}/conversations/${S.conv}`, S.owner, { assigneeId: S.anitaId, tags: ["Points", "Points"] })).body;
  assert.equal(c.assignee_name, "Anita"); assert.deepEqual(c.tags, ["Points"]);
  c = (await call("POST", `/orgs/${S.org}/conversations/${S.conv}/notes`, S.anita, { text: "Checked Samptrek: completion is in quality review." })).body;
  assert.equal(c.messages.at(-1).kind, "note");

  c = (await call("POST", `/orgs/${S.org}/conversations/${S.conv}/reply`, S.anita, { text: "Hi Rohit,\n\nYour points are in quality review and will show by 10 Dec." })).body;
  assert.equal(c.status, "pending");
  await flush();
  const out = received.find((r) => r.rcpt.includes("rohit@gmail.example"))!;
  assert.ok(out, "reply reached the relay");
  assert.equal(out.m.from?.value[0].address, "support@mfr.example"); assert.equal(out.m.from?.value[0].name, "MFR Support");
  assert.equal(out.m.subject, "Re: Points not credited for survey FR-2291");
  assert.equal(out.m.inReplyTo, "<abc123@gmail.example>");
  assert.match(out.raw, /^DKIM-Signature: .*d=mfr\.example/m);
  assert.match(out.m.text ?? "", /quality review[\s\S]*MFR Support team[\s\S]*> I completed survey FR-2291/);
  assert.doesNotMatch(out.raw, /List-Unsubscribe/);
  const ourId = out.m.messageId!;
  assert.match(ourId, /@mfr\.example>$/);
  c = (await call("GET", `/orgs/${S.org}/conversations/${S.conv}`, S.anita)).body;
  assert.equal(c.messages.at(-1).delivery_status, "accepted");

  // The customer answers from their mail app: same conversation, open again.
  const back = await deliver("support@mfr.example", { from: "rohit@gmail.example", to: "support@mfr.example", subject: "Re: Points not credited for survey FR-2291", inReplyTo: ourId, references: ["<abc123@gmail.example>", ourId], text: "Thanks! Will check on the 10th." });
  assert.equal(back.body.conversation, S.conv);
  c = (await call("GET", `/orgs/${S.org}/conversations/${S.conv}`, S.anita)).body;
  assert.equal(c.status, "open"); assert.deepEqual(c.messages.map((m: any) => m.kind), ["inbound", "note", "reply", "inbound"]);

  // Out-of-office replies don't reopen a conversation that's waiting on the customer.
  await call("POST", `/orgs/${S.org}/conversations/${S.conv}/reply`, S.anita, { text: "Great, closing this for now.", then: "closed" });
  await deliver("support@mfr.example", { from: "rohit@gmail.example", to: "support@mfr.example", subject: "Automatic reply: Points", inReplyTo: ourId, headers: { "Auto-Submitted": "auto-replied" }, text: "I'm away." });
  assert.equal((await call("GET", `/orgs/${S.org}/conversations/${S.conv}`, S.anita)).body.status, "closed");
});

test("threading by subject, spam, new conversations and the hourly limit", async () => {
  // A mail app that drops thread headers: same person, same subject, recent → same conversation.
  const same = await deliver("support@mfr.example", { from: "rohit@gmail.example", to: "support@mfr.example", subject: "RE: Points not credited for survey FR-2291", text: "One more thing." });
  assert.equal(same.body.conversation, S.conv);
  const other = await deliver("support@mfr.example", { from: "meena@mail.example", to: "support@mfr.example", subject: "Gift card code not working", text: "It says invalid." });
  assert.notEqual(other.body.conversation, S.conv);
  const spam = await deliver("support@mfr.example", { from: "win@prize.example", to: "support@mfr.example", subject: "You won", headers: { "X-Spam": "Yes" }, text: "Claim now" });
  assert.equal(spam.body.spam, true);
  assert.equal((await call("POST", `/orgs/${S.org}/conversations/${spam.body.conversation}/reply`, S.anita, { text: "hi" })).body.error, "spam");
  const lists = async (status: string) => (await call("GET", `/orgs/${S.org}/inboxes/${S.inbox}/conversations?status=${status}`, S.anita)).body.conversations.map((c: any) => c.customer_email);
  assert.deepEqual(await lists("spam"), ["win@prize.example"]);
  assert.deepEqual((await lists("open")).sort(), ["meena@mail.example", "rohit@gmail.example"]);
  assert.deepEqual((await call("GET", `/orgs/${S.org}/inboxes/${S.inbox}/conversations?status=all&q=gift`, S.anita)).body.conversations.map((c: any) => c.customer_email), ["meena@mail.example"]);
  assert.deepEqual((await call("GET", `/orgs/${S.org}/inboxes/${S.inbox}/conversations?status=all&assignee=me`, S.anita)).body.conversations.map((c: any) => c.customer_email), ["rohit@gmail.example"]);

  const started = await call("POST", `/orgs/${S.org}/inboxes/${S.inbox}/conversations`, S.anita, { to: "priya@mail.example", name: "Priya", subject: "Your redemption", text: "Hi Priya, your voucher is on its way.", cc: ["ops@fr.example"] });
  assert.equal(started.status, 201, JSON.stringify(started.body)); assert.equal(started.body.status, "pending"); assert.equal(started.body.assignee_name, "Anita");
  await flush();
  const p = received.find((r) => r.rcpt.includes("priya@mail.example"))!;
  assert.deepEqual(p.rcpt.sort(), ["ops@fr.example", "priya@mail.example"], "cc'd addresses are on the envelope too");
  assert.equal(p.m.subject, "Your redemption");

  // 3 sent this hour already; a limit of 3 stops the next one.
  await call("PATCH", `/orgs/${S.org}/inboxes/${S.inbox}`, S.owner, { hourlyLimit: 3 });
  const lim = await call("POST", `/orgs/${S.org}/conversations/${other.body.conversation}/reply`, S.anita, { text: "Sorry about that." });
  assert.equal(lim.status, 429); assert.match(lim.body.message, /3 emails for this hour/);

  const rep = (await call("GET", `/orgs/${S.org}/reports/delivery`, S.owner)).body;
  assert.deepEqual(rep.sources, [{ source: "shared_inbox", n: 3 }]);
});

test("only admins delete an inbox; its conversations go with it", async () => {
  assert.equal((await call("DELETE", `/orgs/${S.org}/inboxes/${S.inbox}`, S.anita)).status, 403);
  assert.equal((await call("DELETE", `/orgs/${S.org}/inboxes/${S.inbox}`, S.owner)).status, 200);
  assert.equal((await db.query("SELECT count(*)::int n FROM conversations")).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int n FROM mail_shared_inboxes")).rows[0].n, 0);
});
