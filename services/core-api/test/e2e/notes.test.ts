/**
 * Notes in the web app, kept in the mailbox's IMAP "Notes" folder in the Apple Notes format so phones show them too.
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
import { simpleParser } from "mailparser";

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


async function imapNotes() {
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect();
  try {
    const lock = await c.getMailboxLock("Notes");
    try {
      const out: { subject: string; uti: string; uuid: string; text: string }[] = [];
      if ((c.mailbox as { exists: number }).exists === 0) return out;
      for await (const m of c.fetch("1:*", { source: true })) {
        const p = await simpleParser(m.source!);
        out.push({ subject: p.subject ?? "", uti: String(p.headers.get("x-uniform-type-identifier") ?? ""), uuid: String(p.headers.get("x-universally-unique-identifier") ?? ""), text: p.text ?? "" });
      }
      return out;
    } finally { lock.release(); }
  } finally { await c.logout(); }
}

test("notes: write, list, edit keeps the note's identity, phones see Apple-format notes, delete", { skip }, async () => {
  assert.deepEqual((await call("GET", "/webmail/notes", { webmail: S.W })).body, []);
  assert.equal((await call("GET", "/webmail/notes", {})).status, 401);
  const a = await call("POST", "/webmail/notes", { webmail: S.W, body: { title: "", text: "Call list for Monday\nMeena at 10\n\nRavi <after lunch>" } });
  assert.equal(a.status, 201, JSON.stringify(a.body)); assert.equal(a.body.title, "Call list for Monday");
  const b = await call("POST", "/webmail/notes", { webmail: S.W, body: { title: "Wi-Fi", text: "guest / sunflower" } });
  const list = (await call("GET", "/webmail/notes", { webmail: S.W })).body;
  assert.equal(list.length, 2); assert.ok(list.some((n: any) => n.title === "Wi-Fi" && n.preview.includes("sunflower")));
  const one = (await call("GET", `/webmail/notes/${a.body.uid}`, { webmail: S.W })).body;
  assert.equal(one.title, "Call list for Monday"); assert.equal(one.text, "Meena at 10\n\nRavi <after lunch>");

  let raw = await imapNotes();
  assert.equal(raw.length, 2); assert.ok(raw.every((n) => n.uti === "com.apple.mail-note" && /^[0-9A-F-]{36}$/.test(n.uuid)));
  const uuid = raw.find((n) => n.subject === "Wi-Fi")!.uuid;

  const e = await call("PUT", `/webmail/notes/${b.body.uid}`, { webmail: S.W, body: { title: "Wi-Fi", text: "guest / marigold" } });
  assert.equal(e.status, 200); assert.notEqual(e.body.uid, b.body.uid);
  assert.equal((await call("GET", `/webmail/notes/${b.body.uid}`, { webmail: S.W })).status, 404);
  raw = await imapNotes();
  assert.equal(raw.length, 2);
  const wifi = raw.find((n) => n.subject === "Wi-Fi")!;
  assert.equal(wifi.uuid, uuid); assert.match(wifi.text, /marigold/);

  assert.equal((await call("DELETE", `/webmail/notes/${a.body.uid}`, { webmail: S.W })).status, 200);
  assert.deepEqual((await call("GET", "/webmail/notes", { webmail: S.W })).body.map((n: any) => n.title), ["Wi-Fi"]);
  assert.equal((await call("PUT", `/webmail/notes/999999`, { webmail: S.W, body: { title: "x", text: "y" } })).status, 404);
});
