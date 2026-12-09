/**
 * Webmail end to end against a real Dovecot (IMAP) and a real SMTP server that requires sign-in.
 * Skipped where Dovecot isn't installed (CI); the "not set up" answer is tested everywhere.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { ImapFlow } from "imapflow";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { hasDovecot, startDovecot } from "../dovecot.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
let base = "", bare = "", db: pg.Client, dovecot: { port: number; stop: () => void } | null = null;
const closers: (() => Promise<void>)[] = [];
const submitted: { user: string; from: string; to: string[]; raw: string }[] = [];
const passwords = new Map<string, string>();
const smtp = new SMTPServer({
  authOptional: false, allowInsecureAuth: true, disabledCommands: ["STARTTLS"], logger: false,
  onAuth(a, _s, cb) { return passwords.get(a.username ?? "") === a.password ? cb(null, { user: a.username }) : cb(Object.assign(new Error("5.7.8 Authentication failed"), { responseCode: 535 })); },
  onData(stream, s, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { submitted.push({ user: String(s.user), from: (s.envelope.mailFrom as { address: string }).address, to: s.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(c).toString() }); cb(); }); },
});

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  if (hasDovecot) dovecot = await startDovecot(url);
  const cfg = (webmail: Config["webmail"]): Config => ({
    databaseUrl: url, secretKey: KEY, port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, webmail,
  });
  const app = await createApp(cfg({ imap: { host: "127.0.0.1", port: dovecot?.port ?? 1, tls: "none" }, smtp: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" }, rejectUnauthorized: true, maxAttachmentBytes: 200_000 }), dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app.close());
  const app2 = await createApp(cfg(null), dns);
  await app2.listen(0, "127.0.0.1"); bare = (await app2.getUrl()).replace("[::1]", "127.0.0.1") + "/v1"; closers.push(() => app2.close());
});
const KEY = randomBytes(32);
after(async () => { for (const c of closers) await c(); dovecot?.stop(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, opts: { token?: string; webmail?: string; body?: unknown; at?: string } = {}) {
  const res = await fetch((opts.at ?? base) + path, {
    method, headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.webmail ? { "x-webmail-session": opts.webmail } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, body: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) as any };
}
const S: Record<string, any> = {};

test("without webmail set up, the API says so", async () => {
  const r = await call("POST", "/webmail/login", { body: { address: "a@b.example", password: "x" }, at: bare });
  assert.equal(r.status, 503); assert.equal(r.body.error, "webmail_unavailable");
});

test("webmail: sign in with the mailbox password, read, flag, move, reply, sent copy, attachments, drafts", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  const org = (await call("POST", "/orgs", { token: owner, body: { name: "Frequent Research" } })).body.id;
  const d = (await call("POST", `/orgs/${org}/domains`, { token: owner, body: { name: "frequentresearch.example" } })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${org}/domains/${d.id}/check`, { token: owner });
  const mb = (await call("POST", `/orgs/${org}/mailboxes`, { token: owner, body: { domainId: d.id, localPart: "anita", name: "Anita Rao", password: "anita mailbox passphrase" } })).body;
  S.mb = mb.id; S.org = org; S.owner = owner;
  passwords.set("anita@frequentresearch.example", "anita mailbox passphrase");

  // Mail arriving: put two messages in the inbox over IMAP, one with an attachment and a script.
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, doSTARTTLS: false, auth: { user: "anita@frequentresearch.example", pass: "anita mailbox passphrase" }, logger: false });
  await c.connect();
  await c.append("INBOX", "From: Ravi <ravi@client.example>\r\nTo: anita@frequentresearch.example\r\nSubject: Quarterly survey\r\nMessage-ID: <q1@client.example>\r\nDate: Wed, 09 Dec 2026 10:00:00 +0530\r\n\r\nCan you send the numbers?\r\n");
  await c.append("INBOX", ["From: Meena <meena@client.example>", "To: anita@frequentresearch.example", "Subject: Report attached", "Message-ID: <r1@client.example>",
    "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/html", "", "<p>See <b>attached</b></p><script>alert(1)</script>",
    "--b", 'Content-Type: text/csv; name="r.csv"', 'Content-Disposition: attachment; filename="r.csv"', "", "a,b\r\n1,2", "--b--", ""].join("\r\n"));
  await c.logout();

  assert.equal((await call("POST", "/webmail/login", { body: { address: "anita@frequentresearch.example", password: "wrong" } })).status, 401);
  assert.equal((await call("POST", "/webmail/login", { body: { address: "nobody@frequentresearch.example", password: "anita mailbox passphrase" } })).status, 401);
  const login = await call("POST", "/webmail/login", { body: { address: "Anita@FrequentResearch.example", password: "anita mailbox passphrase" } });
  assert.equal(login.status, 200, JSON.stringify(login.body)); assert.match(login.body.token, /^smw_/);
  const W = login.body.token; S.W = W;
  const row = (await db.query("SELECT secret_enc FROM webmail_sessions")).rows[0];
  assert.ok(!row.secret_enc.includes("anita mailbox"), "the password isn't stored in clear");

  assert.equal((await call("GET", "/webmail/me", { webmail: W })).body.address, "anita@frequentresearch.example");
  const folders = (await call("GET", "/webmail/folders", { webmail: W })).body;
  const inbox = folders.find((f: any) => f.path === "INBOX");
  assert.deepEqual([inbox.total, inbox.unseen], [2, 2]);
  assert.ok(folders.some((f: any) => f.specialUse === "\\Sent") && folders.some((f: any) => f.specialUse === "\\Trash"));

  const list = (await call("GET", "/webmail/messages?folder=INBOX", { webmail: W })).body;
  assert.deepEqual(list.messages.map((m: any) => m.subject), ["Report attached", "Quarterly survey"], "newest first");
  assert.equal(list.messages[0].attachments, true); assert.equal(list.messages[1].from[0].address, "ravi@client.example");
  assert.deepEqual((await call("GET", "/webmail/messages?folder=INBOX&q=numbers", { webmail: W })).body.messages.map((m: any) => m.subject), ["Quarterly survey"]);

  const rep = list.messages[0];
  const msg = (await call("GET", `/webmail/messages/${rep.uid}?folder=INBOX`, { webmail: W })).body;
  assert.match(msg.html, /<b>attached<\/b>/); assert.match(msg.text, /attached/); assert.doesNotMatch(msg.text, /<b>/); assert.deepEqual(msg.attachments.map((a: any) => a.filename), ["r.csv"]);
  const att = await call("GET", `/webmail/messages/${rep.uid}/attachments/0?folder=INBOX`, { webmail: W });
  assert.equal(att.headers.get("content-type"), "application/octet-stream"); assert.match(att.headers.get("content-disposition") ?? "", /attachment; filename\*=UTF-8''r\.csv/);
  assert.equal(att.body.toString(), "a,b\r\n1,2");
  assert.equal((await call("GET", "/webmail/folders", { webmail: W })).body.find((f: any) => f.path === "INBOX").unseen, 1, "reading marks it seen");

  await call("POST", `/webmail/messages/${rep.uid}/flags`, { webmail: W, body: { folder: "INBOX", flagged: true, seen: false } });
  const after = (await call("GET", "/webmail/messages?folder=INBOX", { webmail: W })).body.messages[0];
  assert.deepEqual([after.flagged, after.seen], [true, false]);

  // Reply to Ravi: goes through SMTP with the mailbox's own sign-in, a copy lands in Sent, the original is marked answered.
  const q = list.messages[1];
  const qm = (await call("GET", `/webmail/messages/${q.uid}?folder=INBOX`, { webmail: W })).body;
  const sent = await call("POST", "/webmail/send", { webmail: W, body: { to: ["ravi@client.example"], subject: "Re: Quarterly survey\r\nBcc: x@evil.example", text: "Numbers attached tomorrow.", inReplyTo: qm.messageId, references: [qm.messageId] } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body)); assert.equal(sent.body.savedToSent, true);
  const out = submitted.at(-1)!;
  assert.equal(out.user, "anita@frequentresearch.example"); assert.deepEqual(out.to, ["ravi@client.example"]);
  assert.match(out.raw, /^From: Anita Rao <anita@frequentresearch\.example>/m); assert.match(out.raw, /^In-Reply-To: <q1@client\.example>/m);
  assert.doesNotMatch(out.raw, /^Bcc:/m, "no header injection through the subject");
  const sentFolder = folders.find((f: any) => f.specialUse === "\\Sent").path;
  assert.deepEqual((await call("GET", `/webmail/messages?folder=${sentFolder}`, { webmail: W })).body.messages.map((m: any) => m.subject), ["Re: Quarterly survey Bcc: x@evil.example"]);
  assert.equal((await call("GET", "/webmail/messages?folder=INBOX", { webmail: W })).body.messages.find((m: any) => m.uid === q.uid).answered, true);
  assert.equal((await call("POST", "/webmail/send", { webmail: W, body: { to: [], subject: "x", text: "x" } })).status, 400);

  // Attachments: forwarding keeps the original's files; new files come as base64; limits are enforced.
  const fwd = await call("POST", "/webmail/send", { webmail: W, body: { to: ["meera@client.example"], subject: "Fwd: Report", text: "See below.", include: { folder: "INBOX", uid: rep.uid, indexes: [0] }, attachments: [{ filename: "notes.txt", contentType: "text/plain", content: Buffer.from("hello notes").toString("base64") }] } });
  assert.equal(fwd.status, 200, JSON.stringify(fwd.body));
  const fraw = submitted.at(-1)!.raw;
  assert.match(fraw, /filename="?r\.csv"?/); assert.match(fraw, /filename="?notes\.txt"?/); assert.match(fraw, new RegExp(Buffer.from("a,b\r\n1,2").toString("base64").slice(0, 8)));
  const big = Buffer.alloc(250_000, 7).toString("base64"); // over this test's 200 KB limit, and over the normal 100 KB JSON limit
  const tooBig = await call("POST", "/webmail/send", { webmail: W, body: { to: ["x@client.example"], subject: "big", text: "", attachments: [{ filename: "big.bin", content: big }] } });
  assert.equal(tooBig.status, 413); assert.equal(tooBig.body.error, "attachments_too_large");
  assert.equal((await call("POST", "/webmail/send", { webmail: W, body: { to: ["x@client.example"], subject: "b", text: "", attachments: [{ filename: "x", content: "not base64!" }] } })).status, 400);
  assert.equal((await call("POST", "/webmail/send", { webmail: W, body: { to: ["x@client.example"], subject: "b", text: "", include: { folder: "INBOX", uid: rep.uid, indexes: [5] } } })).body.error, "attachment_gone");

  // Drafts: save (Bcc kept), replace keeping its attachment, then send it, which removes it from Drafts.
  const before = submitted.length;
  const d1 = await call("POST", "/webmail/drafts", { webmail: W, body: { to: ["ravi@client.example"], cc: [], bcc: ["boss@client.example"], subject: "Draft one", text: "First go", attachments: [{ filename: "plan.txt", content: Buffer.from("the plan").toString("base64") }] } });
  assert.equal(d1.status, 200, JSON.stringify(d1.body)); assert.equal(d1.body.folder, "Drafts"); assert.ok(d1.body.uid);
  assert.equal(submitted.length, before, "saving a draft sends nothing");
  const dm = (await call("GET", `/webmail/messages/${d1.body.uid}?folder=Drafts`, { webmail: W })).body;
  assert.deepEqual(dm.bcc.map((a: any) => a.address), ["boss@client.example"]); assert.deepEqual(dm.attachments.map((a: any) => a.filename), ["plan.txt"]);
  const d2 = await call("POST", "/webmail/drafts", { webmail: W, body: { to: ["ravi@client.example"], bcc: ["boss@client.example"], subject: "Draft two", text: "Second go", include: { folder: "Drafts", uid: d1.body.uid, indexes: [0] }, draftUid: d1.body.uid } });
  assert.equal(d2.status, 200, JSON.stringify(d2.body));
  const drafts = (await call("GET", "/webmail/messages?folder=Drafts", { webmail: W })).body;
  assert.deepEqual(drafts.messages.map((m: any) => [m.subject, m.attachments]), [["Draft two", true]]);
  const ds = await call("POST", "/webmail/send", { webmail: W, body: { to: ["ravi@client.example"], bcc: ["boss@client.example"], subject: "Draft two", text: "Second go", include: { folder: "Drafts", uid: d2.body.uid, indexes: [0] }, draftUid: d2.body.uid } });
  assert.equal(ds.status, 200, JSON.stringify(ds.body));
  const dout = submitted.at(-1)!;
  assert.deepEqual(dout.to.sort(), ["boss@client.example", "ravi@client.example"]); assert.doesNotMatch(dout.raw, /^Bcc:/m); assert.match(dout.raw, /plan\.txt/);
  assert.equal((await call("GET", "/webmail/messages?folder=Drafts", { webmail: W })).body.total, 0);

  // Delete: to Trash, then for good from Trash.
  const mv = (await call("POST", `/webmail/messages/${q.uid}/move`, { webmail: W, body: { folder: "INBOX", to: "trash" } })).body;
  assert.equal(mv.movedTo, "Trash");
  const tuid = (await call("GET", "/webmail/messages?folder=Trash", { webmail: W })).body.messages[0].uid;
  assert.equal((await call("POST", `/webmail/messages/${tuid}/move`, { webmail: W, body: { folder: "Trash", to: "trash" } })).body.deleted, true);
  assert.equal((await call("GET", "/webmail/messages?folder=Trash", { webmail: W })).body.total, 0);
  assert.equal((await call("GET", "/webmail/messages?folder=Nope", { webmail: W })).status, 404);
});

test("webmail sessions end on sign-out, on a password change and when the mailbox is suspended", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  assert.equal((await call("GET", "/webmail/me")).status, 401);
  assert.equal((await call("GET", "/webmail/me", { webmail: "smw_forged" })).status, 401);
  assert.equal((await call("GET", "/webmail/me", { token: S.owner })).status, 401, "a SampMail session isn't a mailbox session");

  // Password changed by an admin: the next mail-server call fails and the session ends.
  await call("POST", `/orgs/${S.org}/mailboxes/${S.mb}/password`, { token: S.owner, body: { password: "anita changed passphrase" } });
  const r = await call("GET", "/webmail/folders", { webmail: S.W });
  assert.equal(r.status, 401); assert.equal(r.body.error, "mailbox_signed_out");
  assert.equal((await call("GET", "/webmail/me", { webmail: S.W })).status, 401);

  const W2 = (await call("POST", "/webmail/login", { body: { address: "anita@frequentresearch.example", password: "anita changed passphrase" } })).body.token;
  await call("PATCH", `/orgs/${S.org}/mailboxes/${S.mb}`, { token: S.owner, body: { status: "suspended" } });
  assert.equal((await call("GET", "/webmail/me", { webmail: W2 })).status, 401, "suspension ends sessions at once");
  await call("PATCH", `/orgs/${S.org}/mailboxes/${S.mb}`, { token: S.owner, body: { status: "active" } });
  const W3 = (await call("POST", "/webmail/login", { body: { address: "anita@frequentresearch.example", password: "anita changed passphrase" } })).body.token;
  assert.equal((await call("POST", "/webmail/logout", { webmail: W3 })).status, 200);
  assert.equal((await call("GET", "/webmail/me", { webmail: W3 })).status, 401);
});
