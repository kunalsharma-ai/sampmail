/**
 * SampMail Cloud billing end to end: the trial, plan limits on sending, seats and features, choosing a plan with GST
 * invoices, upgrades with proration, scheduled downgrades, period renewal, overdue → suspended → paid, and Core's
 * deployments staying unbilled.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { BillingService } from "../../src/billing/billing.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { useLegacyPrices } from "../legacy-prices.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false, onData(s, _x, cb) { s.resume(); s.on("end", () => cb()); } });
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, billing: BillingService;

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
  await useLegacyPrices(db);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  billing = app.get(BillingService);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const send = (n: number) => call("POST", "/send", S.key, { to: `p${n}@people.example`, content: { subject: "Hi", html: "<p>Hi</p>" }, vars: {}, idempotency_key: `billing-test-${n}-${Math.random()}` });

test("a new organisation starts a 14-day Business trial", async () => {
  S.owner = (await call("POST", "/auth/register", undefined, { email: "kunal@acme.example", name: "Kunal", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme Retail" })).body.id;
  const plans = (await call("GET", "/plans")).body;
  assert.deepEqual(plans.map((p: any) => [p.id, p.price_paise, p.price_confirmed]), [["starter", 9900, false], ["business", 24900, false], ["enterprise", null, false]]);
  const b = (await call("GET", `/orgs/${S.org}/billing`, S.owner)).body;
  assert.equal(b.subscription.status, "trialing"); assert.equal(b.subscription.plan, "business"); assert.equal(b.subscription.seats, 5);
  assert.equal(b.usage.includedSends, 1000); assert.equal(b.canInvoice, true);
  assert.ok(Math.abs(new Date(b.subscription.trialEndsAt).getTime() - Date.now() - 14 * 86_400_000) < 60_000);
  assert.equal((await call("GET", "/meta")).body.billing, true);

  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "acme.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.owner); S.domain = d.id;
  S.mod = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "shop", name: "Shop", fromEmail: "orders@acme.example", fromName: "Acme", hourlyLimit: 100000, dailyLimit: 100000 })).body.id;
  S.key = (await call("POST", `/orgs/${S.org}/modules/${S.mod}/keys`, S.owner, { name: "shop" })).body.key;
});

test("trial limits: 1,000 sends, 5 mailboxes, plan-sized mailboxes", async () => {
  assert.equal((await send(1)).status, 202);
  // Fill the allowance quickly, as if 999 more had been sent this period.
  await db.query(`INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status)
                  SELECT $1, $2, 'x', 'x' || g || '@people.example', 's', 'h', 't', 'fill-' || g, 'accepted' FROM generate_series(1, 999) g`, [S.org, S.mod]);
  const over = await send(2);
  assert.equal(over.status, 429); assert.equal(over.body.error, "plan_limit"); assert.match(over.body.message, /1,000 emails its trial includes/);

  for (let i = 0; i < 5; i++) assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: `user${i}`, name: `User ${i}`, quotaMb: 1024 })).status, 201);
  const sixth = await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: "user5", name: "User 5", quotaMb: 1024 });
  assert.equal(sixth.status, 402); assert.equal(sixth.body.error, "plan_seats");
  await call("DELETE", `/orgs/${S.org}/mailboxes/${(await db.query("SELECT id FROM mailboxes WHERE local_part = 'user4'")).rows[0].id}`, S.owner);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: "big", name: "Big", quotaMb: 60000 })).body.error, "plan_quota");
});

test("buying a plan needs billing details, then issues a GST invoice", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "business", seats: 5 })).body.error, "billing_profile_needed");
  const bad = await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme Retail Pvt Ltd", gstin: "27AAPFU0939F1ZX", address: "12 MG Road, Pune 411001", stateCode: "27", email: "accounts@acme.example" });
  assert.equal(bad.status, 400, "GSTIN check character is verified");
  assert.equal((await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme Retail Pvt Ltd", gstin: "27AAPFU0939F1ZV", address: "12 MG Road, Pune 411001", stateCode: "07", email: "accounts@acme.example" })).status, 400, "state must match the GSTIN");
  assert.equal((await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme Retail Pvt Ltd", gstin: "27AAPFU0939F1ZV", address: "12 MG Road, Pune 411001", stateCode: "27", email: "accounts@acme.example" })).status, 200);

  assert.equal((await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "business", seats: 3 })).body.error, "too_few_seats");
  assert.equal((await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "enterprise", seats: 10 })).body.error, "contact_sales");
  const r = await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "business", seats: 5 });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.change, "started");
  assert.equal(r.body.subscription.status, "active"); assert.equal(r.body.usage.includedSends, 50000);
  assert.equal(r.body.usage.sends, 0, "a new period starts the count again");
  assert.equal((await send(3)).status, 202, "sending works again under the paid plan");

  const inv = (await call("GET", `/orgs/${S.org}/billing/invoices/${r.body.invoice.id}`, S.owner)).body;
  assert.match(inv.number, /^SM\/\d\d-\d\d\/00001$/);
  // Seller in Delhi (07), buyer in Maharashtra (27): IGST 18% on 5 × ₹249.
  assert.deepEqual([inv.subtotal_paise, inv.cgst_paise, inv.sgst_paise, inv.igst_paise, inv.total_paise], [124500, 0, 0, 22410, 146910]);
  assert.equal(inv.lines[0].sac, "998315"); assert.match(inv.lines[0].description, /^Business plan, 5 users × ₹249\.00 per month/);
  assert.equal(inv.buyer.gstin, "27AAPFU0939F1ZV"); assert.equal(inv.seller.gstin, "07AAACB5343E1Z3");
  S.inv1 = inv.id;
});

test("upgrades charge the rest of the period now; downgrades wait for the next one", async () => {
  // Halfway through the period.
  await db.query("UPDATE subscriptions SET current_period_start = now() - interval '15 days', current_period_end = now() + interval '15 days' WHERE org_id = $1", [S.org]);
  const up = await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "business", seats: 7 });
  assert.equal(up.body.change, "upgraded"); assert.equal(up.body.subscription.seats, 7);
  const inv = (await call("GET", `/orgs/${S.org}/billing/invoices/${up.body.invoice.id}`, S.owner)).body;
  assert.ok(Math.abs(inv.subtotal_paise - 24900) <= 2, `2 seats × ₹249 for half a period ≈ ₹249, got ${inv.subtotal_paise}`);
  assert.match(inv.number, /\/00002$/);

  const down = await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "starter", seats: 5 });
  assert.equal(down.body.change, "scheduled"); assert.equal(down.body.subscription.plan, "business"); assert.equal(down.body.subscription.pendingPlan, "starter");
  assert.equal((await call("GET", `/orgs/${S.org}/billing/invoices`, S.owner)).body.length, 2, "no invoice for a downgrade");
});

test("renewal issues the next invoice and applies the downgrade; Starter has no campaigns or app sending", async () => {
  await db.query("UPDATE subscriptions SET current_period_end = now() - interval '1 minute' WHERE org_id = $1", [S.org]);
  assert.equal((await billing.tick()).rolled, 1);
  const b = (await call("GET", `/orgs/${S.org}/billing`, S.owner)).body;
  assert.equal(b.subscription.plan, "starter"); assert.equal(b.subscription.seats, 5); assert.equal(b.subscription.pendingPlan, null);
  const list = (await call("GET", `/orgs/${S.org}/billing/invoices`, S.owner)).body;
  assert.equal(list.length, 3); assert.equal(list[0].total_paise, Math.round(5 * 9900 * 1.18));
  const s = await send(4);
  assert.equal(s.status, 402); assert.equal(s.body.error, "plan_feature");
  const l = (await call("POST", `/orgs/${S.org}/lists`, S.owner, { name: "News" })).body;
  assert.equal((await call("POST", `/orgs/${S.org}/campaigns`, S.owner, { name: "x", moduleId: S.mod, listId: l.id, subject: "x", html: "<p>x</p>" })).body.error, "plan_feature");
  assert.equal((await call("POST", `/orgs/${S.org}/inboxes`, S.owner, { domainId: S.domain, localPart: "support", name: "Support" })).body.error, "plan_feature");
});

test("unpaid: past due after 7 days, suspended after 14 more; recording the payment restores it", async () => {
  await db.query("UPDATE invoices SET due_at = now() - interval '1 day' WHERE org_id = $1", [S.org]);
  await billing.tick();
  let b = (await call("GET", `/orgs/${S.org}/billing`, S.owner)).body;
  assert.equal(b.subscription.status, "past_due"); assert.equal(b.overdue.invoices, 3); assert.equal(b.subscription.blocked, null, "past due still works");
  await db.query("UPDATE invoices SET due_at = now() - interval '15 days' WHERE id = $1", [S.inv1]);
  await billing.tick();
  b = (await call("GET", `/orgs/${S.org}/billing`, S.owner)).body;
  assert.equal(b.subscription.status, "suspended"); assert.match(b.subscription.blocked, /more than 14 days overdue/);
  assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: S.domain, localPart: "x", name: "X", quotaMb: 1024 })).body.error, "plan_blocked");

  // Platform team: needs to be on the list, and to use MFA.
  S.ops = (await call("POST", "/auth/register", undefined, { email: "ops@sampmail.example", name: "Ops", password: "a long enough passphrase" })).body.token;
  assert.equal((await call("GET", "/platform/invoices", S.owner)).status, 403);
  assert.equal((await call("GET", "/platform/invoices", S.ops)).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  const open = (await call("GET", "/platform/invoices", S.ops)).body;
  assert.equal(open.length, 3); assert.equal(open[0].org_name, "Acme Retail");
  for (const i of open) assert.equal((await call("POST", `/platform/invoices/${i.id}/paid`, S.ops, { reference: `UTR${i.number.slice(-5)}` })).status, 200);
  assert.equal((await call("POST", `/platform/invoices/${open[0].id}/paid`, S.ops, { reference: "again" })).status, 409);
  b = (await call("GET", `/orgs/${S.org}/billing`, S.owner)).body;
  assert.equal(b.subscription.status, "active"); assert.equal(b.overdue.invoices, 0);
  const audit = (await db.query("SELECT count(*)::int n FROM audit_events WHERE action = 'billing.invoice_paid'")).rows[0].n;
  assert.equal(audit, 3);
});

test("cancel at period end; trials that end without a plan stop sending", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/billing/cancel`, S.owner, { cancel: true })).body.subscription.cancelAtPeriodEnd, true);
  await db.query("UPDATE subscriptions SET current_period_end = now() - interval '1 minute' WHERE org_id = $1", [S.org]);
  await billing.tick();
  assert.equal((await call("GET", `/orgs/${S.org}/billing`, S.owner)).body.subscription.status, "cancelled");

  const t = (await call("POST", "/orgs", S.owner, { name: "Trial Co" })).body.id;
  await call("GET", `/orgs/${t}/billing`, S.owner);
  await db.query("UPDATE subscriptions SET trial_ends_at = now() - interval '1 minute' WHERE org_id = $1", [t]);
  await billing.tick();
  const b = (await call("GET", `/orgs/${t}/billing`, S.owner)).body;
  assert.equal(b.subscription.status, "expired"); assert.match(b.subscription.blocked, /free trial has ended/);
});

test("only owners, admins and billing members see billing", async () => {
  const m = (await call("POST", "/auth/register", undefined, { email: "m@acme.example", name: "M", password: "a long enough passphrase" })).body.token;
  const id = (await call("GET", "/me", m)).body.id;
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')", [S.org, id]);
  assert.equal((await call("GET", `/orgs/${S.org}/billing`, m)).status, 403);
  await db.query("UPDATE memberships SET role = 'billing' WHERE user_id = $1", [id]);
  assert.equal((await call("GET", `/orgs/${S.org}/billing`, m)).status, 200);
});
