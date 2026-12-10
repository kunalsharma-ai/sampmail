/**
 * Home dashboard, Setup Passport, activity timeline and the portability centre (mbox parts need Dovecot).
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
const post = (path: string, token: string, body?: unknown) => call("POST", path, { token, body });
const get = (path: string, token: string) => call("GET", path, { token });


test("home and Setup Passport follow the organisation's real state", async () => {
  S.owner = (await call("POST", "/auth/register", { body: { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" } })).body.token;
  S.org = (await post("/orgs", S.owner, { name: "Frequent Research" })).body.id;
  let h = await get(`/orgs/${S.org}/home`, S.owner);
  assert.equal(h.status, 200, JSON.stringify(h.body));
  assert.equal(h.body.org, "Frequent Research");
  const step = (id: string) => h.body.passport.steps.find((s: any) => s.id === id);
  assert.equal(h.body.passport.total, 8);
  assert.equal(step("organisation").done, true);
  for (const id of ["domain", "accounts", "security", "transactional", "applications", "ai", "backup"]) assert.equal(step(id).done, false, id);
  assert.ok(h.body.recommendations.some((r: any) => /two-step sign-in/.test(r.text)));

  const d = (await post(`/orgs/${S.org}/domains`, S.owner, { name: "frequentresearch.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await post(`/orgs/${S.org}/domains/${d.id}/check`, S.owner)).body.verified, true);
  await post(`/orgs/${S.org}/domains`, S.owner, { name: "pending.example" });
  assert.equal((await post(`/orgs/${S.org}/mailboxes`, S.owner, { domainId: d.id, localPart: "anita", name: "Anita Rao", password: PASS })).status, 201);
  const m = await post(`/orgs/${S.org}/modules`, S.owner, { slug: "otp", name: "OTP", fromName: "Frequent Research", fromEmail: "otp@frequentresearch.example", hourlyLimit: 100, dailyLimit: 1000 });
  assert.equal(m.status, 201, JSON.stringify(m.body));
  S.module = m.body.id;
  // Two messages the delivery worker finished: one delivered, one bounced.
  for (const [to, status] of [["a@x.example", "accepted"], ["b@x.example", "bounced"]])
    await db.query("INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status) VALUES ($1, $2, 'otp', $3, 'Your code', '<p>1234</p>', '1234', gen_random_uuid()::text, $4)", [S.org, S.module, to, status]);

  h = await get(`/orgs/${S.org}/home`, S.owner);
  assert.equal(step("domain").done, true); assert.equal(step("accounts").done, true); assert.equal(step("transactional").done, true);
  assert.equal(h.body.counts.mailboxes, 1); assert.equal(h.body.counts.domains, 2); assert.equal(h.body.counts.domainsVerified, 1);
  assert.equal(h.body.counts.sent24h, 2); assert.equal(h.body.counts.acceptedRate24h, 50);
  assert.ok(h.body.recommendations.some((r: any) => /waiting for DNS/.test(r.text)));
  assert.ok(h.body.recommendations.some((r: any) => /weren't delivered/.test(r.text)));
  assert.ok(h.body.recent.length > 0);
  assert.equal(h.body.passport.done, 4);
});

test("timeline: changes, mail and filters, limited by role", async () => {
  const t = await get(`/orgs/${S.org}/timeline`, S.owner);
  assert.equal(t.status, 200);
  const kinds = new Set(t.body.items.map((i: any) => i.kind));
  assert.ok(kinds.has("change") && kinds.has("communication"));
  const mail = t.body.items.find((i: any) => i.kind === "communication");
  assert.equal(mail.title, "OTP: 2 emails sent"); assert.equal(mail.detail, "1 delivered, 1 not delivered");
  assert.ok(t.body.items.some((i: any) => i.title === "Mailbox created" && i.actor === "Kunal"));
  const only = await get(`/orgs/${S.org}/timeline?kinds=communication`, S.owner);
  assert.ok(only.body.items.every((i: any) => i.kind === "communication"));
  const old = await get(`/orgs/${S.org}/timeline?before=2000-01-01T00:00:00Z`, S.owner);
  assert.deepEqual(old.body.items, []);
  assert.equal((await get(`/orgs/${S.org}/timeline?before=yesterday`, S.owner)).status, 400);

  // An employee sees only their own actions, and no sending history or servers.
  S.member = (await call("POST", "/auth/register", { body: { email: "ravi@fr.example", name: "Ravi", password: "a long enough passphrase" } })).body.token;
  assert.equal((await post(`/orgs/${S.org}/members`, S.owner, { email: "ravi@fr.example", role: "member" })).status, 201);
  const mt = await get(`/orgs/${S.org}/timeline`, S.member);
  assert.equal(mt.status, 200);
  assert.deepEqual(mt.body.items, []);
  const mh = await get(`/orgs/${S.org}/home`, S.member);
  assert.equal(mh.body.servers, null);
  assert.equal((await get(`/orgs/${S.org}/home`, (await call("POST", "/auth/register", { body: { email: "stranger@x.example", name: "X", password: "a long enough passphrase" } })).body.token)).status, 404);
});

test("portability: a full export without secrets, and it completes the backup step", async () => {
  assert.equal((await post(`/orgs/${S.org}/export`, S.member)).status, 403);
  const res = await fetch(`${base}/orgs/${S.org}/export`, { method: "POST", headers: { authorization: `Bearer ${S.owner}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition") ?? "", /attachment; filename="sampmail-.*\.json"/);
  const doc = await res.json() as any;
  assert.equal(doc.format, "sampmail-export/1");
  assert.equal(doc.organisation.name, "Frequent Research");
  assert.deepEqual(doc.members.map((m: any) => m.email).sort(), ["owner@fr.example", "ravi@fr.example"]);
  const mb = doc.tables.mailboxes.rows[0];
  assert.equal(mb.address, "anita@frequentresearch.example");
  assert.ok(!("password_hash" in mb)); assert.ok(doc.tables.mailboxes.columnsLeftOut.includes("password_hash"));
  assert.equal(doc.tables.domains.rows.length, 2);
  assert.ok(doc.tables.messages.rows.every((r: any) => !("html" in r)));
  assert.ok(!doc.tables.sessions);
  assert.ok(!JSON.stringify(doc).includes("$6$"), "no SHA512-crypt hashes anywhere");
  assert.ok(doc.tables.audit_events.rows.length > 0);
  const hist = await get(`/orgs/${S.org}/export/history`, S.owner);
  assert.equal(hist.body.length, 1); assert.equal(hist.body[0].by, "Kunal");
  const h = await get(`/orgs/${S.org}/home`, S.owner);
  assert.equal(h.body.passport.steps.find((s: any) => s.id === "backup").done, true);
  assert.ok((await get(`/orgs/${S.org}/timeline?kinds=change`, S.owner)).body.items.some((i: any) => i.title === "Data exported"));
});

test("portability: moving in from another organisation's export, with a preview first", async () => {
  // Some data in the first organisation: a list with consent records, a suppression and a design.
  const list = (await post(`/orgs/${S.org}/lists`, S.owner, { name: "Panel" })).body;
  assert.ok(list.id, "list created");
  await post(`/orgs/${S.org}/lists/${list.id}/import`, S.owner, { fileName: "panel.csv", consent: true, csv: "email,name\npriya@x.example,Priya\nsam@x.example,Sam\n" });
  await db.query("INSERT INTO suppressions (org_id, email, reason) VALUES ($1, 'gone@x.example', 'hard_bounce')", [S.org]);
  await db.query(`INSERT INTO design_templates (org_id, name, kind, doc) VALUES ($1, 'Welcome', 'marketing', '{"subject":"Welcome","preheader":"Hello","blocks":[]}')`, [S.org]);
  const doc = await (await fetch(`${base}/orgs/${S.org}/export`, { method: "POST", headers: { authorization: `Bearer ${S.owner}` } })).json() as any;

  const other = (await post("/orgs", S.owner, { name: "FR Labs" })).body.id;
  await db.query(`INSERT INTO design_templates (org_id, name, kind, doc) VALUES ($1, 'Welcome', 'marketing', '{"subject":"Welcome","preheader":"Hello","blocks":[]}')`, [other]);
  assert.equal((await post(`/orgs/${other}/import`, S.owner, { hello: 1 })).body.error, "not_an_export");
  assert.equal((await post(`/orgs/${other}/import`, S.member, doc)).status, 404, "not a member there");

  const dry = await post(`/orgs/${other}/import?dryRun=1`, S.owner, doc);
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.result.contacts.added, 2); assert.equal(dry.body.result.lists.added, 1);
  assert.equal(dry.body.result.domains.added, 0, "both domains belong to the first organisation"); assert.equal(dry.body.result.domains.skipped, 2);
  assert.equal(Number((await db.query("SELECT count(*) FROM contacts WHERE org_id = $1", [other])).rows[0].count), 0, "a preview changes nothing");

  const run = await post(`/orgs/${other}/import`, S.owner, doc);
  assert.equal(run.body.result.memberships.added, 2); assert.equal(run.body.result.suppressions.added, 1); assert.equal(run.body.result.designs.added, 1);
  const src = (await db.query("SELECT lm.source FROM list_members lm JOIN contact_lists l ON l.id = lm.list_id WHERE l.org_id = $1", [other])).rows;
  assert.ok(src.every((r) => /moved from Frequent Research/.test(r.source)), "consent records say where people came from");
  const names = (await db.query("SELECT name FROM design_templates WHERE org_id = $1 ORDER BY name", [other])).rows.map((r) => r.name);
  assert.deepEqual(names, ["Welcome", "Welcome (imported)"], "nothing is overwritten");
  const again = await post(`/orgs/${other}/import`, S.owner, doc);
  assert.equal(again.body.result.contacts.added, 0); assert.equal(again.body.result.contacts.skipped, 2);
  assert.ok((await get(`/orgs/${other}/timeline?kinds=change`, S.owner)).body.items.some((i: any) => i.title === "Data imported"));
});

test("mailbox backup: a folder out as mbox and back in", { skip }, async () => {
  const W = (await call("POST", "/webmail/login", { body: { address: ANITA, password: PASS } })).body.token;
  const c = new ImapFlow({ host: "127.0.0.1", port: dovecot!.port, secure: false, auth: { user: ANITA, pass: PASS }, logger: false });
  await c.connect();
  const msg = (n: number) => [`From: Meena <meena@client.example>`, `To: ${ANITA}`, `Subject: Report ${n}`, `Date: Tue, 0${n} Dec 2026 10:00:00 +0000`, `Message-ID: <r${n}@test>`, "", `Line one\nFrom the field team: ${n}\n>From quoted`, ""].join("\r\n");
  for (const n of [1, 2, 3]) await c.append("INBOX", msg(n));
  await c.logout();
  const res = await fetch(`${base}/webmail/export?folder=INBOX`, { headers: { "x-webmail-session": W } });
  assert.equal(res.status, 200);
  const mbox = await res.text();
  assert.equal((mbox.match(/^From meena@client.example /gm) ?? []).length, 3);
  assert.match(mbox, /^>From the field team: 1$/m);
  assert.match(mbox, /^>>From quoted$/m);
  const back = await fetch(`${base}/webmail/import-mbox?folder=Restored`, { method: "POST", headers: { "x-webmail-session": W, "content-type": "application/mbox" }, body: mbox });
  assert.equal(back.status, 201);
  assert.deepEqual(await back.json(), { folder: "Restored", added: 3 });
  const list = (await call("GET", "/webmail/messages?folder=Restored", { webmail: W })).body.messages;
  assert.deepEqual(list.map((m: any) => m.subject).sort(), ["Report 1", "Report 2", "Report 3"]);
  const one = (await call("GET", `/webmail/messages/${list[0].uid}?folder=Restored`, { webmail: W })).body;
  assert.match(one.text, /^From the field team: \d$/m);
  assert.match(one.text, /^>From quoted$/m);
  assert.equal((await call("GET", "/webmail/export?folder=Nope", { webmail: W })).status, 404);
});
