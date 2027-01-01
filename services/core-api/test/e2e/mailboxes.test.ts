/**
 * Mailboxes and aliases end to end: real API and PostgreSQL, the views Postfix and Dovecot read, and, when Dovecot is
 * installed, a real IMAP sign-in against those views.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client;

before(async () => {
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const config: Config = {
    databaseUrl: url, secretKey: randomBytes(32), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"] },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    mailClient: { imapHost: "imap.mail.example.com", smtpHost: "smtp.mail.example.com" },
  };
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};

test("setup: organisation with a verified and an unverified domain", async () => {
  S.owner = (await call("POST", "/auth/register", undefined, { email: "owner@fr.example", name: "Kunal", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.owner, { name: "Frequent Research" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "frequentresearch.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  assert.equal((await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.owner)).body.verified, true);
  S.dom = d.id;
  S.unverified = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "notyet.example" })).body.id;
  assert.deepEqual((await call("GET", "/meta")).body.mailboxes, { imapHost: "imap.mail.example.com", smtpHost: "smtp.mail.example.com" });
});

test("automatic setup: every path Thunderbird asks for, the same answer for any address, nothing injected", async () => {
  const root = base.replace(/\/v1$/, ""), get = async (p: string) => { const r = await fetch(root + p); return { status: r.status, type: r.headers.get("content-type"), text: await r.text() }; };
  const first = await get("/mail/config-v1.1.xml?emailaddress=anita%40frequentresearch.example");
  assert.equal(first.status, 200); assert.match(first.type!, /^text\/xml/);
  assert.match(first.text, /<domain>frequentresearch\.example<\/domain>/);
  assert.match(first.text, /<hostname>imap\.mail\.example\.com<\/hostname>\s*<port>993<\/port>\s*<socketType>SSL</);
  assert.match(first.text, /<hostname>smtp\.mail\.example\.com<\/hostname>\s*<port>587<\/port>\s*<socketType>STARTTLS</);
  assert.equal((await get("/.well-known/client-autoconfig.xml?emailaddress=nobody%40frequentresearch.example")).text, first.text, "doesn't tell who exists");
  for (const q of ["", "?emailaddress=x%40%3Cb%3E.example", "?emailaddress=a%40b.example&emailaddress=c"])
    assert.match((await get("/.well-known/autoconfig/mail/config-v1.1.xml" + q)).text, /<domain>imap\.mail\.example\.com<\/domain>/, q);
});

test("mailboxes: generated password shown once, typed password never echoed, validation and reserved names", async () => {
  const a = await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.dom, localPart: "Anita.Rao", name: "Anita Rao" });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(a.body.address, "anita.rao@frequentresearch.example"); assert.equal(a.body.quota_mb, 5120);
  assert.match(a.body.password, /^[a-zA-Z2-9]{5}(-[a-zA-Z2-9]{5}){3}$/); S.anita = a.body; S.anitaPw = a.body.password;
  const b = await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.dom, localPart: "ravi", name: "Ravi", quotaMb: 1024, password: "ravi mailbox passphrase" });
  assert.equal(b.status, 201); assert.equal(b.body.password, undefined); S.ravi = b.body;

  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.dom, localPart: "anita.rao", name: "Again" })).body.error, "address_taken");
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.dom, localPart: "postmaster", name: "PM" })).body.error, "reserved");
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.dom, localPart: "-bad", name: "x" })).status, 400);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.dom, localPart: "a..b", name: "x" })).status, 400);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.dom, localPart: "weak", name: "x", password: "123456789012" })).status, 400);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.unverified, localPart: "x", name: "x" })).body.error, "domain_not_verified");

  const row = (await db.query("SELECT password_hash FROM mailboxes WHERE address = 'ravi@frequentresearch.example'")).rows[0];
  assert.match(row.password_hash, /^\{SHA512-CRYPT\}\$6\$rounds=100000\$/);
  assert.equal((await call("GET", `/orgs/${S.org}/mailboxes`, S.owner)).body.length, 2);
});

test("aliases: deliver to several addresses; can't clash with mailboxes or point at themselves; postmaster allowed", async () => {
  const al = await call("POST", `/orgs/${S.org}/aliases`, S.owner, { domainId: S.dom, localPart: "support", destinations: ["anita.rao@frequentresearch.example", "Ravi@frequentresearch.example", "outside@gmail.example"] });
  assert.equal(al.status, 201, JSON.stringify(al.body)); S.alias = al.body.id;
  assert.deepEqual(al.body.destinations, ["anita.rao@frequentresearch.example", "ravi@frequentresearch.example", "outside@gmail.example"], "destinations come back as a list");
  assert.ok(Array.isArray((await call("GET", `/orgs/${S.org}/aliases`, S.owner)).body[0].destinations));
  assert.equal((await call("POST", `/orgs/${S.org}/aliases`, S.owner, { domainId: S.dom, localPart: "postmaster", destinations: ["anita.rao@frequentresearch.example"] })).status, 201);
  assert.equal((await call("POST", `/orgs/${S.org}/aliases`, S.owner, { domainId: S.dom, localPart: "ravi", destinations: ["x@y.example"] })).body.error, "address_taken");
  assert.equal((await call("POST", `/orgs/${S.org}/aliases`, S.owner, { domainId: S.dom, localPart: "loop", destinations: ["loop@frequentresearch.example"] })).status, 400);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.dom, localPart: "support", name: "x" })).body.error, "address_taken");
});

test("the views Postfix and Dovecot read show exactly the active, verified addresses", async () => {
  const users = (await db.query("SELECT username, domain, maildir, quota_rule FROM mail_users ORDER BY username")).rows;
  assert.deepEqual(users.map((u) => [u.username, u.maildir, u.quota_rule]), [
    ["anita.rao@frequentresearch.example", "frequentresearch.example/anita.rao/", "*:storage=5120M"],
    ["ravi@frequentresearch.example", "frequentresearch.example/ravi/", "*:storage=1024M"],
  ]);
  assert.deepEqual((await db.query("SELECT domain FROM mail_domains")).rows, [{ domain: "frequentresearch.example" }]);
  const map = (await db.query("SELECT destinations FROM mail_alias_map WHERE address = 'support@frequentresearch.example'")).rows[0];
  assert.equal(map.destinations, "anita.rao@frequentresearch.example,ravi@frequentresearch.example,outside@gmail.example");
  const logins = (await db.query("SELECT login FROM mail_sender_logins WHERE address = 'support@frequentresearch.example' ORDER BY login")).rows.map((r) => r.login);
  assert.deepEqual(logins, ["anita.rao@frequentresearch.example", "ravi@frequentresearch.example"], "both mailboxes may send as support@");

  await call("PATCH", `/orgs/${S.org}/mailboxes/${S.ravi.id}`, S.owner, { status: "suspended" });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM mail_users WHERE username = 'ravi@frequentresearch.example'")).rows[0].n, 0, "suspended mailboxes can't sign in");
  assert.deepEqual((await db.query("SELECT login FROM mail_sender_logins WHERE address = 'support@frequentresearch.example'")).rows.map((r) => r.login), ["anita.rao@frequentresearch.example"]);
  await call("PATCH", `/orgs/${S.org}/mailboxes/${S.ravi.id}`, S.owner, { status: "active", quotaMb: 2048, name: "Ravi K" });
  assert.equal((await db.query("SELECT quota_rule FROM mail_users WHERE username = 'ravi@frequentresearch.example'")).rows[0].quota_rule, "*:storage=2048M");
});

test("roles: members can see but not change; other organisations get 404; everything is audited", async () => {
  const inv = await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "dev@fr.example", role: "developer" });
  assert.equal(inv.status, 404, "no account yet");
  const dev = (await call("POST", "/auth/register", undefined, { email: "dev@fr.example", name: "Dev", password: "dev long passphrase" })).body.token;
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "dev@fr.example", role: "developer" });
  assert.equal((await call("GET", `/orgs/${S.org}/mailboxes`, dev)).status, 200);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, dev, { domainId: S.dom, localPart: "x", name: "x" })).status, 403);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes/${S.anita.id}/password`, dev, {})).status, 403);
  const other = (await call("POST", "/auth/register", undefined, { email: "x@else.example", name: "X", password: "other long passphrase" })).body.token;
  assert.equal((await call("GET", `/orgs/${S.org}/mailboxes`, other)).status, 404);
  await call("PATCH", `/orgs/${S.org}/mailboxes/${S.ravi.id}`, S.owner, { name: "Ravi Kumar" });
  const actions = (await call("GET", `/orgs/${S.org}/audit`, S.owner)).body.map((e: any) => e.action);
  for (const a of ["mailbox.created", "alias.created", "mailbox.suspended", "mailbox.reactivated", "mailbox.updated"]) assert.ok(actions.includes(a), a);
});

// ---- Real Dovecot reading the mail_users view (skipped when Dovecot isn't installed, e.g. in CI) ----
const hasDovecot = (() => { try { execFileSync("dovecot", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function imap(port: number, lines: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    // Commands are tagged a1, a2, …; each is sent once the previous one (or the greeting) has been answered.
    const s = connect(port, "127.0.0.1"); let out = "", sent = 0;
    s.setEncoding("utf8");
    const next = () => { if (sent < lines.length) s.write(lines[sent++] + "\r\n"); else s.end(); };
    s.on("data", (d) => {
      out += d;
      if (sent === 0 && /^\* OK/.test(out)) next();
      else if (sent > 0 && new RegExp(`^a${sent} (OK|NO|BAD)`, "m").test(out)) next();
    });
    s.on("end", () => resolve(out)); s.on("error", reject);
    setTimeout(() => { s.destroy(); resolve(out); }, 8000);
  });
}

test("Dovecot signs mailboxes in through the mail_users view", { skip: !hasDovecot && "Dovecot not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-dovecot-"));
  const u = new URL(url);
  const port = 20000 + Math.floor(Math.random() * 20000);
  writeFileSync(join(dir, "sql.conf"), [
    "driver = pgsql",
    `connect = host=${u.hostname} port=${u.port || 5432} dbname=${u.pathname.slice(1)} user=${decodeURIComponent(u.username)}${u.password ? ` password=${decodeURIComponent(u.password)}` : ""}`,
    "default_pass_scheme = SHA512-CRYPT",
    "password_query = SELECT username AS user, password FROM mail_users WHERE username = '%u'",
    "user_query = SELECT 'maildir:" + dir + "/mail/' || maildir AS mail, quota_rule FROM mail_users WHERE username = '%u'",
  ].join("\n"));
  writeFileSync(join(dir, "dovecot.conf"), [
    `base_dir = ${dir}/run`, `log_path = ${dir}/log`, "protocols = imap", "listen = 127.0.0.1", "ssl = no",
    "disable_plaintext_auth = no", "auth_mechanisms = plain login", "mail_uid = nobody", "mail_gid = nogroup", "first_valid_uid = 0",
    `passdb {\n  driver = sql\n  args = ${dir}/sql.conf\n}`, `userdb {\n  driver = sql\n  args = ${dir}/sql.conf\n}`,
    `service imap-login {\n  inet_listener imap {\n    port = ${port}\n  }\n  inet_listener imaps {\n    port = 0\n  }\n}`,
    "service pop3-login {\n  inet_listener pop3 {\n    port = 0\n  }\n}",
  ].join("\n"));
  execFileSync("chmod", ["-R", "a+rwx", dir]);
  const proc: ChildProcess = spawn("dovecot", ["-F", "-c", join(dir, "dovecot.conf")], { stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    const ok = await imap(port, [`a1 LOGIN "anita.rao@frequentresearch.example" "${S.anitaPw}"`, "a2 LOGOUT"]);
    assert.match(ok, /^a1 OK/m, ok);
    const bad = await imap(port, ['a1 LOGIN "anita.rao@frequentresearch.example" "wrong-password"', "a2 LOGOUT"]);
    assert.match(bad, /^a1 NO/m);
    const reset = await call("POST", `/orgs/${S.org}/mailboxes/${S.anita.id}/password`, S.owner, { password: "anita new mailbox pass" });
    assert.equal(reset.status, 200); assert.equal(reset.body.password, undefined);
    assert.match(await imap(port, ['a1 LOGIN "anita.rao@frequentresearch.example" "anita new mailbox pass"', "a2 LOGOUT"]), /^a1 OK/m, "new password works");
    await call("PATCH", `/orgs/${S.org}/mailboxes/${S.anita.id}`, S.owner, { status: "suspended" });
    assert.match(await imap(port, ['a1 LOGIN "anita.rao@frequentresearch.example" "anita new mailbox pass"', "a2 LOGOUT"]), /^a1 NO/m, "suspended mailboxes are refused");
  } finally {
    proc.kill("SIGTERM");
  }
});

test("deleting addresses", async () => {
  assert.equal((await call("DELETE", `/orgs/${S.org}/aliases/${S.alias}`, S.owner)).status, 200);
  const del = await call("DELETE", `/orgs/${S.org}/mailboxes/${S.ravi.id}`, S.owner);
  assert.equal(del.status, 200); assert.match(del.body.notice, /Stored mail stays/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM mail_users WHERE username = 'ravi@frequentresearch.example'")).rows[0].n, 0);
});
