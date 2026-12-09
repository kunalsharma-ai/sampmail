/**
 * SMTP submission end to end: a real SMTP client signs in with a module API key, submits mail, and the delivery
 * worker hands it to a real SMTP server standing in for the relay.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import pg from "pg";
import nodemailer from "nodemailer";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import { SmtpSubmission } from "../../src/mailer/smtp-submission.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");

const relayed: { to: string[]; raw: string }[] = [];
const relay = new SMTPServer({
  authOptional: true, disabledCommands: ["STARTTLS"], logger: false,
  onData(stream, session, cb) { const c: Buffer[] = []; stream.on("data", (x) => c.push(x)); stream.on("end", () => { relayed.push({ to: session.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(c).toString() }); cb(); }); },
});
const dns = new FakeDns();
let base = "", smtpPort = 0, tlsPort = 0, db: pg.Client, worker: DeliveryWorker;
const closers: (() => Promise<void>)[] = [];

before(async () => {
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  const relayPort = (relay.server.address() as AddressInfo).port;
  const cfg = (sub: Config["smtpSubmission"]): Config => ({
    databaseUrl: url, secretKey: KEY, port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: relayPort, tls: "none" }, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, smtpSubmission: sub,
  });
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(cfg({ port: 0, publicHost: "smtp.sampmail.example", tls: null, allowInsecure: true }), dns);
  await app.listen(0, "127.0.0.1"); base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(DeliveryWorker);
  smtpPort = await app.get(SmtpSubmission).start(0, "127.0.0.1");
  closers.push(() => app.close());

  // A second instance that requires STARTTLS (self-signed certificate made for the test).
  const dir = mkdtempSync(join(tmpdir(), "sm-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  const app2 = await createApp(cfg({ port: 0, publicHost: null, tls: { key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, allowInsecure: false }), dns);
  await app2.init();
  tlsPort = await app2.get(SmtpSubmission).start(0, "127.0.0.1");
  closers.push(() => app2.close());
});
const KEY = randomBytes(32);
after(async () => { for (const c of closers) await c(); await db?.end(); await new Promise<void>((r) => relay.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const client = (pass: string, extra: object = {}) => nodemailer.createTransport({ host: "127.0.0.1", port: smtpPort, secure: false, ignoreTLS: true, auth: { user: "any-name", pass }, ...extra });
const S: Record<string, any> = {};

test("setup: module with a key", async () => {
  S.admin = (await call("POST", "/auth/register", undefined, { email: "admin@t2o.example", name: "Admin", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.admin, { name: "Turn2Opinion" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.admin, { name: "turn2opinion.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.admin);
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.admin, { slug: "t2o", name: "Turn2Opinion", fromEmail: "hello@turn2opinion.example", fromName: "Turn2Opinion", hourlyLimit: 200, dailyLimit: 1000 })).body.id;
  const k = await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "smtp" });
  S.key = k.body.key; S.keyId = k.body.id;
  const meta = (await call("GET", "/meta")).body;
  assert.deepEqual(meta.smtpSubmission, { host: "smtp.sampmail.example", port: 0, starttls: false });
});

test("wrong key is refused; a valid key submits, each recipient is queued, signed and relayed", async () => {
  await assert.rejects(client("smk_wrong").sendMail({ from: "x@y.z", to: "a@example.net", subject: "S", text: "T" }), /535/);
  const info = await client(S.key).sendMail({ from: "spoof@elsewhere.example", to: ["Asha@example.net", "ben@example.net"], subject: "Survey invite", html: "<p>Hello <b>there</b></p>", text: "Hello there", messageId: "<one@app>" });
  assert.match(info.response, /^250 2\.0\.0 Queued as [0-9a-f-]+,[0-9a-f-]+$/);
  await worker.tick();
  const asha = relayed.find((m) => m.to.includes("asha@example.net"))!;
  assert.ok(asha, "relayed to the first recipient");
  assert.match(asha.raw, /^From: Turn2Opinion <hello@turn2opinion\.example>/m, "the module's sender is always used");
  assert.match(asha.raw, /DKIM-Signature:/);
  assert.ok(relayed.some((m) => m.to.includes("ben@example.net")));
  const log = (await call("GET", `/orgs/${S.org}/modules/${S.mod}/messages`, S.admin)).body;
  assert.equal(log.length, 2); assert.ok(log.every((m: any) => m.status === "accepted" && m.subject === "Survey invite"));
});

test("a retried submission with the same Message-ID isn't sent twice; text-only mail gets an HTML part", async () => {
  await client(S.key).sendMail({ from: "x@y.z", to: "asha@example.net", subject: "Survey invite", html: "<p>Hello <b>there</b></p>", messageId: "<one@app>" });
  assert.equal((await call("GET", `/orgs/${S.org}/modules/${S.mod}/messages`, S.admin)).body.length, 2);
  await client(S.key).sendMail({ from: "x@y.z", to: "plain@example.net", subject: "Plain", text: "Line one\nLine <two>" });
  await worker.tick();
  const plain = relayed.find((m) => m.to.includes("plain@example.net"))!.raw;
  assert.match(plain, /Content-Type: text\/html/); assert.match(plain, /Line &lt;two&gt;/);
});

test("attachments, missing subject and too many recipients are refused with clear SMTP errors", async () => {
  await assert.rejects(client(S.key).sendMail({ from: "x@y.z", to: "a@example.net", subject: "File", text: "see file", attachments: [{ filename: "a.txt", content: "hi" }] }), /554.*Attachments aren't supported/);
  await assert.rejects(client(S.key).sendMail({ from: "x@y.z", to: "a@example.net", text: "no subject" }), /554.*subject/);
  const many = Array.from({ length: 51 }, (_, i) => `r${i}@example.net`);
  const info = await client(S.key).sendMail({ from: "x@y.z", to: many, subject: "Many", text: "x" });
  assert.equal(info.accepted.length, 50); assert.deepEqual(info.rejected, ["r50@example.net"], "the 51st recipient is refused (452), the rest go");
});

test("module limits are temporary errors (4xx) so clients retry; revoked keys stop working", async () => {
  const sent = (await db.query("SELECT count(*)::int AS n FROM messages WHERE module_id = $1", [S.mod])).rows[0].n;
  await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { hourlyLimit: sent + 2 });
  await client(S.key).sendMail({ from: "x@y.z", to: ["l1@example.net", "l2@example.net"], subject: "Limit", text: "x" });
  await assert.rejects(client(S.key).sendMail({ from: "x@y.z", to: "l3@example.net", subject: "Limit", text: "x" }), /451 4\.7\.1/);
  await call("DELETE", `/orgs/${S.org}/modules/${S.mod}/keys/${S.keyId}`, S.admin);
  await assert.rejects(client(S.key).sendMail({ from: "x@y.z", to: "a@example.net", subject: "S", text: "x" }), /535/);
});

test("with TLS configured, signing in before STARTTLS is refused and works after it", async () => {
  const k = (await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.admin, { name: "tls" })).body.key;
  await call("PATCH", `/orgs/${S.org}/modules/${S.mod}`, S.admin, { hourlyLimit: 1000 });
  await assert.rejects(nodemailer.createTransport({ host: "127.0.0.1", port: tlsPort, secure: false, ignoreTLS: true, auth: { user: "u", pass: k } }).sendMail({ from: "x@y.z", to: "a@example.net", subject: "S", text: "x" }), /538|STARTTLS|Must issue/i);
  const ok = await nodemailer.createTransport({ host: "127.0.0.1", port: tlsPort, secure: false, requireTLS: true, tls: { rejectUnauthorized: false }, auth: { user: "u", pass: k } }).sendMail({ from: "x@y.z", to: "tls@example.net", subject: "Over TLS", text: "x" });
  assert.match(ok.response, /^250/);
});
