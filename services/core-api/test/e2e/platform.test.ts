/**
 * Super admin end to end on Cloud and Core: only listed platform admins with MFA get in; platform overview, search,
 * organisation detail; suspending an organisation stops its sending (API, queued mail held, Postfix sender logins)
 * until restored; plans by agreement and longer trials; disabling people ends their sessions; editing the price list.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { BillingService } from "../../src/billing/billing.js";
import { DeliveryWorker } from "../../src/mailer/delivery.worker.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false, onData(s, _x, cb) { received++; s.resume(); s.on("end", () => cb()); } });
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, billing: BillingService, worker: DeliveryWorker, coreBase = "", closeCore: () => Promise<void>;
let received = 0;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 9), port: 0, product: "cloud", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1",
    seller: { legalName: "Frequent Research Fieldwork Solutions Pvt Ltd", gstin: "07AAACB5343E1Z3", address: "New Delhi 110001", stateCode: "07", email: "billing@sampmail.example", invoicePrefix: "SM" },
    platformAdmins: ["ops@sampmail.example"],
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  billing = app.get(BillingService); worker = app.get(DeliveryWorker);
  const core = await createApp({ ...config, product: "core" }, dns);
  await core.listen(0, "127.0.0.1");
  coreBase = (await core.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  closeCore = () => core.close();
  close = () => app.close();
});
after(async () => { await closeCore?.(); await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown, root = base) {
  const res = await fetch(root + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const send = (n: number, root = base) => call("POST", "/send", S.key, { to: `p${n}@people.example`, content: { subject: "Hi", html: "<p>Hi</p>" }, vars: {}, idempotency_key: `platform-${n}-${Math.random()}` }, root);

test("only platform admins with MFA get in", async () => {
  S.owner = await reg("kunal@acme.example", "Kunal");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme Retail" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "acme.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.owner); S.domain = d.id;
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "shop", name: "Shop", fromEmail: "orders@acme.example", fromName: "Acme", hourlyLimit: 1000, dailyLimit: 1000 })).body.id;
  S.key = (await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.owner, { name: "shop" })).body.key;
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: "kunal", name: "Kunal", quotaMb: 1024 })).status, 201);

  assert.equal((await call("GET", "/me", S.owner)).body.platformAdmin, false);
  assert.equal((await call("GET", "/platform/overview", S.owner)).status, 403);
  S.ops = await reg("ops@sampmail.example", "Ops");
  assert.equal((await call("GET", "/me", S.ops)).body.platformAdmin, true);
  assert.equal((await call("GET", "/platform/overview", S.ops)).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  // MFA state is read per request; a fresh sign-in isn't needed in this test because the session reads the user row.
  const o = await call("GET", "/platform/overview", S.ops);
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.product, "cloud"); assert.equal(o.body.counts.organisations, 1); assert.equal(o.body.counts.users, 2); assert.equal(o.body.counts.mailboxes, 1);
  assert.equal(o.body.billing.trialing, 1); assert.equal(o.body.billing.mrr_paise, 0);
});

test("search and look inside an organisation", async () => {
  await reg("x@other.example", "X");
  const other = await reg("y@zeta.example", "Y");
  await call("POST", "/orgs", other, { name: "Zeta Labs" });
  let r = (await call("GET", "/platform/orgs", S.ops)).body;
  assert.equal(r.rows.length, 2); assert.equal(r.more, false);
  r = (await call("GET", "/platform/orgs?q=acme.example", S.ops)).body;
  assert.deepEqual(r.rows.map((x: any) => x.name), ["Acme Retail"], "finds by domain");
  r = (await call("GET", "/platform/orgs?q=y%40zeta", S.ops)).body;
  assert.deepEqual(r.rows.map((x: any) => x.name), ["Zeta Labs"], "finds by member email");
  assert.equal((await call("GET", "/platform/orgs?q=%25", S.ops)).body.rows.length, 0, "% is searched literally");
  const d = (await call("GET", `/platform/orgs/${S.org}`, S.ops)).body;
  assert.equal(d.members[0].email, "kunal@acme.example"); assert.equal(d.domains[0].name, "acme.example");
  assert.equal(d.modules[0].slug, "shop"); assert.equal(d.subscription.status, "trialing");
  assert.ok(d.audit.some((a: any) => a.action === "org.created"));
});

test("suspending an organisation stops its sending until it's restored", async () => {
  assert.equal((await send(1)).status, 202);
  assert.equal((await call("POST", `/platform/orgs/${S.org}/suspension`, S.ops, { suspend: true })).status, 400, "a reason is required");
  const s = await call("POST", `/platform/orgs/${S.org}/suspension`, S.ops, { suspend: true, reason: "phishing reports" });
  assert.equal(s.status, 200); assert.ok(s.body.suspended_at);
  // Already queued: held, not sent.
  const before = received;
  await worker.tick();
  assert.equal(received, before);
  assert.equal((await db.query("SELECT status FROM messages WHERE org_id = $1", [S.org])).rows[0].status, "queued");
  const blocked = await send(2);
  assert.equal(blocked.status, 402); assert.match(blocked.body.message, /platform team has suspended this organisation \(phishing reports\)/);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: "b", name: "B", quotaMb: 1024 })).body.error, "plan_blocked");
  assert.equal((await db.query("SELECT count(*)::int n FROM mail_sender_logins WHERE login = 'kunal@acme.example'")).rows[0].n, 0, "Postfix won't let its mailboxes send");
  assert.match((await call("GET", `/orgs/${S.org}/billing`, S.owner)).body.subscription.blocked, /suspended/);
  assert.equal((await call("GET", `/orgs/${S.org}/mailboxes`, S.owner)).status, 200, "people can still see their organisation");

  assert.equal((await call("POST", `/platform/orgs/${S.org}/suspension`, S.ops, { suspend: false })).body.suspended_at, null);
  await worker.tick();
  assert.equal((await db.query("SELECT status FROM messages WHERE org_id = $1", [S.org])).rows[0].status, "accepted");
  assert.equal((await send(3)).status, 202);
  assert.equal((await db.query("SELECT count(*)::int n FROM mail_sender_logins WHERE login = 'kunal@acme.example'")).rows[0].n, 1);
  const actions = (await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action LIKE 'platform.%' ORDER BY id", [S.org])).rows.map((r) => r.action);
  assert.deepEqual(actions, ["platform.org_suspended", "platform.org_restored"]);
});

test("longer trials and plans by agreement", async () => {
  const t = (await call("POST", `/platform/orgs/${S.org}/trial`, S.ops, { days: 10 })).body;
  assert.ok(new Date(t.subscription.trialEndsAt).getTime() - Date.now() > 23 * 86_400_000);
  const self = await call("PUT", `/platform/orgs/${S.org}/plan`, S.ops, { planId: "business", seats: 5 });
  assert.equal(self.body.error, "self_serve_plan");
  const e = (await call("PUT", `/platform/orgs/${S.org}/plan`, S.ops, { planId: "enterprise", seats: 300 })).body;
  assert.equal(e.subscription.plan, "enterprise"); assert.equal(e.subscription.status, "active"); assert.equal(e.subscription.seats, 300);
  assert.equal((await call("POST", `/platform/orgs/${S.org}/trial`, S.ops, { days: 5 })).body.error, "not_trial");
  // Renewal of an agreement plan issues no self-serve invoice.
  await db.query("UPDATE subscriptions SET current_period_end = now() - interval '1 minute' WHERE org_id = $1", [S.org]);
  assert.equal((await billing.tick()).rolled, 1);
  assert.equal((await db.query("SELECT count(*)::int n FROM invoices WHERE org_id = $1", [S.org])).rows[0].n, 0);
});

test("disabling a person ends their sessions; you can't disable yourself", async () => {
  const u = (await call("GET", "/platform/users?q=kunal", S.ops)).body.rows[0];
  assert.equal(u.email, "kunal@acme.example"); assert.equal(u.organisations, 1); assert.equal(u.platformAdmin, false);
  const me = (await call("GET", "/me", S.ops)).body.id;
  assert.equal((await call("POST", `/platform/users/${me}/disabled`, S.ops, { disable: true })).body.error, "self");
  assert.equal((await call("POST", `/platform/users/${u.id}/disabled`, S.ops, { disable: true })).status, 200);
  assert.equal((await call("GET", "/me", S.owner)).status, 401);
  assert.equal((await call("POST", "/auth/login", undefined, { email: "kunal@acme.example", password: "a long enough passphrase" })).status, 401);
  await call("POST", `/platform/users/${u.id}/disabled`, S.ops, { disable: false });
  const back = await call("POST", "/auth/login", undefined, { email: "kunal@acme.example", password: "a long enough passphrase" });
  assert.equal(back.status, 200); S.owner = back.body.token;
});

test("the price list: confirm prices; customers see them", async () => {
  const plans = (await call("GET", "/platform/plans", S.ops)).body;
  assert.equal(plans.length, 3); assert.equal(plans.find((p: any) => p.id === "enterprise").subscribers, 1);
  const body = { pricePaise: 19900, resellerPricePaise: 25000, priceConfirmed: true, mailboxQuotaMb: 51200, includedSends: 60000, features: { transactional: true, campaigns: true, automation: true, sharedInboxes: true } };
  assert.equal((await call("PUT", "/platform/plans/business", S.ops, body)).status, 400, "reseller price above list price");
  assert.equal((await call("PUT", "/platform/plans/enterprise", S.ops, { ...body, resellerPricePaise: null })).status, 400, "enterprise has no list price");
  assert.equal((await call("PUT", "/platform/plans/business", S.owner, { ...body, resellerPricePaise: 15900 })).status, 403);
  const r = await call("PUT", "/platform/plans/business", S.ops, { ...body, resellerPricePaise: 15900 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const pub = (await call("GET", "/plans")).body.find((p: any) => p.id === "business");
  assert.equal(pub.price_paise, 19900); assert.equal(pub.price_confirmed, true); assert.equal(pub.included_sends, 60000);
  const a = (await db.query("SELECT detail FROM audit_events WHERE action = 'platform.plan_updated'")).rows[0].detail;
  assert.equal(a.before.price_paise, 24900); assert.equal(a.after.pricePaise, 19900);
});

test("Core: the same super admin, without plans; suspension still stops sending", async () => {
  const o = (await call("GET", "/platform/overview", S.ops, undefined, coreBase)).body;
  assert.equal(o.product, "core"); assert.equal(o.billing, null); assert.ok(o.mail.last24h >= 2);
  assert.equal((await call("GET", "/platform/plans", S.ops, undefined, coreBase)).status, 404);
  assert.equal((await call("GET", `/platform/orgs/${S.org}`, S.ops, undefined, coreBase)).body.subscription, null);
  assert.equal((await send(4, coreBase)).status, 202);
  await call("POST", `/platform/orgs/${S.org}/suspension`, S.ops, { suspend: true, reason: "investigation" }, coreBase);
  const r = await send(5, coreBase);
  assert.equal(r.status, 402); assert.match(r.body.message, /investigation/);
  await call("POST", `/platform/orgs/${S.org}/suspension`, S.ops, { suspend: false }, coreBase);
  assert.equal((await send(6, coreBase)).status, 202);
});
