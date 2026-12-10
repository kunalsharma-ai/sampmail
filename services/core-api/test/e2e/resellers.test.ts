/**
 * SampMail Cloud resellers end to end: applying, approval by the platform team, creating clients (invited owner,
 * prorated wholesale charge), looking after clients as admin, client plan changes, the monthly invoice covering the
 * reseller and its clients, pausing a client, the reseller's brand on its own web address, and clients being stopped
 * when the reseller stops paying.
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
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const profile = { legalName: "Partner IT Services LLP", gstin: "27AAPFU0939F1ZV", address: "4 FC Road, Pune 411004", stateCode: "27", email: "accounts@partner.example" };
const brand = { brandName: "Partner Mail", brandColour: "#0F9D58", supportEmail: "help@partner.example", portalHost: "mail.partner.example" };

test("an organisation applies to resell; the platform team approves it", async () => {
  S.owner = await reg("anita@partner.example", "Anita");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Partner IT" })).body.id;
  S.admin = await reg("raj@partner.example", "Raj");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "raj@partner.example", role: "admin" });

  let o = (await call("GET", `/orgs/${S.org}/reseller`, S.owner)).body;
  assert.equal(o.reseller, null);
  assert.deepEqual(o.prices.map((p: any) => [p.id, p.reseller_price_paise]), [["starter", 7900], ["business", 19900]]);
  assert.equal((await call("POST", `/orgs/${S.org}/reseller`, S.admin, brand)).status, 403, "only an owner applies");
  assert.equal((await call("POST", `/orgs/${S.org}/reseller`, S.owner, { ...brand, portalHost: "https://x" })).status, 400);
  o = (await call("POST", `/orgs/${S.org}/reseller`, S.owner, brand)).body;
  assert.equal(o.reseller.status, "pending"); assert.equal(o.reseller.portal_host, "mail.partner.example");
  assert.equal((await call("POST", `/orgs/${S.org}/reseller`, S.owner, brand)).body.error, "already_applied");
  assert.equal((await call("POST", `/orgs/${S.org}/reseller/clients`, S.owner, { name: "Shree Clinics", ownerEmail: "dr@shree.example", planId: "business", seats: 4 })).body.error, "reseller_pending");
  assert.equal((await call("GET", "/brand?host=mail.partner.example")).body.brand, null, "no brand before approval");

  S.ops = await reg("ops@sampmail.example", "Ops");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  assert.equal((await call("GET", "/platform/resellers", S.owner)).status, 403);
  const list = (await call("GET", "/platform/resellers", S.ops)).body;
  assert.equal(list.length, 1); assert.equal(list[0].status, "pending");
  assert.equal((await call("POST", `/platform/resellers/${S.org}/status`, S.ops, { status: "active" })).status, 200);
  assert.deepEqual((await call("GET", "/brand?host=MAIL.partner.example")).body.brand, { name: "Partner Mail", colour: "#0F9D58", supportEmail: "help@partner.example" });
});

test("clients need the reseller on a paid plan; adding one charges the rest of the period and invites the owner", async () => {
  assert.equal((await call("POST", `/orgs/${S.org}/reseller/clients`, S.owner, { name: "Shree Clinics", ownerEmail: "dr@shree.example", planId: "business", seats: 4 })).body.error, "reseller_plan");
  await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, profile);
  assert.equal((await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "starter", seats: 2 })).status, 200);
  // Make the period start 10 days ago so the client charge is visibly prorated.
  await db.query("UPDATE subscriptions SET current_period_start = now() - interval '10 days', current_period_end = now() + interval '20 days' WHERE org_id = $1", [S.org]);

  const bad = await call("POST", `/orgs/${S.org}/reseller/clients`, S.owner, { name: "Big Corp", ownerEmail: "x@x.example", planId: "enterprise", seats: 1 });
  assert.equal(bad.body.error, "not_resold");
  const r = await call("POST", `/orgs/${S.org}/reseller/clients`, S.admin, { name: "Shree Clinics", ownerEmail: "dr@shree.example", planId: "business", seats: 4, clientPricePaise: 29900 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  S.client = r.body.client.id;
  const expected = Math.round(4 * 19900 * 20 / 30);
  assert.ok(Math.abs(r.body.invoice.total_paise - Math.round(expected * 1.18)) <= 2, `prorated ${r.body.invoice.total_paise}`);
  assert.equal(r.body.invitation.email, "dr@shree.example");

  const inv = (await call("GET", `/orgs/${S.org}/billing/invoices/${r.body.invoice.id}`, S.owner)).body;
  assert.match(inv.lines[0].description, /^Client Shree Clinics: Business plan, 4 users × ₹199\.00 per month \(reseller price\)/);
  const o = (await call("GET", `/orgs/${S.org}/reseller`, S.owner)).body;
  assert.equal(o.clients.length, 1);
  assert.equal(o.clients[0].seats, 4); assert.equal(o.clients[0].client_price_paise, 29900); assert.equal(o.clients[0].invited_email, "dr@shree.example");
});

test("the reseller's owners and admins look after clients; the client's own people see who manages the plan", async () => {
  const me = (await call("GET", "/me", S.admin)).body;
  const c = me.organisations.find((x: any) => x.id === S.client);
  assert.equal(c.role, "admin"); assert.equal(c.managed_by, "Partner Mail");
  // The reseller admin works inside the client: adds and verifies a domain, creates mailboxes up to the seats.
  const d = (await call("POST", `/orgs/${S.client}/domains`, S.admin, { name: "shree.example" })).body;
  for (const rec of d.records) if (rec.type === "TXT") dns.txt.set(rec.host, [...(dns.txt.get(rec.host) ?? []), [rec.value]]);
  await call("POST", `/orgs/${S.client}/domains/${d.id}/check`, S.admin); S.cdomain = d.id;
  for (let i = 0; i < 4; i++) assert.equal((await call("POST", `/orgs/${S.client}/mailboxes`, S.admin, { domainId: d.id, localPart: `doc${i}`, name: `Doc ${i}`, quotaMb: 2048 })).status, 201);
  assert.equal((await call("POST", `/orgs/${S.client}/mailboxes`, S.admin, { domainId: d.id, localPart: "doc4", name: "Doc 4", quotaMb: 2048 })).body.error, "plan_seats");

  // The client's owner accepts the invitation; they can't change the plan themselves.
  S.cowner = await reg("dr@shree.example", "Dr Shree");
  const tok = (await db.query("SELECT id FROM invitations WHERE email = 'dr@shree.example'")).rows[0];
  assert.ok(tok);
  await db.query("INSERT INTO memberships (org_id, user_id, role) SELECT $1, id, 'owner' FROM users WHERE email = 'dr@shree.example'", [S.client]);
  const b = (await call("GET", `/orgs/${S.client}/billing`, S.cowner)).body;
  assert.deepEqual(b.managedBy, { name: "Partner Mail", supportEmail: "help@partner.example" });
  assert.equal(b.subscription.status, "active"); assert.equal(b.usage.includedSends, 50000);
  const ch = await call("POST", `/orgs/${S.client}/billing/subscription`, S.cowner, { planId: "business", seats: 10 });
  assert.equal(ch.status, 409); assert.equal(ch.body.error, "managed_by_reseller");
  assert.equal((await call("GET", `/orgs/${S.client}/billing/invoices`, S.cowner)).body.length, 0, "clients get no SampMail invoices");
  // Clients can't see the reseller, and the reseller's staff don't show up as the client's members.
  assert.equal((await call("GET", `/orgs/${S.org}/reseller`, S.cowner)).status, 404);
  assert.equal((await call("GET", `/orgs/${S.client}/members`, S.cowner)).body.length, 1);
  // Someone with no link to either can't reach the client.
  const stranger = await reg("someone@else.example", "Someone");
  assert.equal((await call("GET", `/orgs/${S.client}`, stranger)).status, 404);
});

test("client changes: more seats charged now, fewer at period end; the monthly invoice covers reseller and clients", async () => {
  const up = await call("PUT", `/orgs/${S.org}/reseller/clients/${S.client}`, S.owner, { seats: 6 });
  assert.equal(up.body.change, "upgraded"); assert.ok(up.body.invoice);
  assert.equal((await call("PUT", `/orgs/${S.org}/reseller/clients/${S.client}`, S.owner, { seats: 3 })).body.error, "too_few_seats");
  const down = await call("PUT", `/orgs/${S.org}/reseller/clients/${S.client}`, S.owner, { planId: "starter", seats: 5 });
  assert.equal(down.body.change, "scheduled");
  assert.equal(down.body.clients[0].pending_plan_id, "starter");

  await db.query("UPDATE subscriptions SET current_period_end = now() - interval '1 minute' WHERE org_id = $1", [S.org]);
  await db.query("UPDATE subscriptions SET current_period_end = now() - interval '1 minute' WHERE org_id = $1", [S.client]);
  assert.equal((await billing.tick()).rolled, 1, "the client rolls with its reseller, not on its own");
  const list = (await call("GET", `/orgs/${S.org}/billing/invoices`, S.owner)).body;
  const latest = (await call("GET", `/orgs/${S.org}/billing/invoices/${list[0].id}`, S.owner)).body;
  assert.equal(latest.lines.length, 2);
  assert.match(latest.lines[0].description, /^Starter plan, 2 users/);
  assert.match(latest.lines[1].description, /^Client Shree Clinics: Starter plan, 5 users × ₹79\.00/);
  assert.equal(latest.subtotal_paise, 2 * 9900 + 5 * 7900);
  assert.equal(latest.igst_paise, Math.round((2 * 9900 + 5 * 7900) * 0.18), "Maharashtra buyer, Delhi seller: IGST");
  const cs = (await call("GET", `/orgs/${S.org}/reseller`, S.owner)).body.clients[0];
  assert.equal(cs.plan_id, "starter"); assert.equal(cs.seats, 5); assert.equal(cs.pending_plan_id, null);
  assert.equal(new Date(cs.current_period_end).getTime(), new Date((await db.query("SELECT current_period_end FROM subscriptions WHERE org_id = $1", [S.org])).rows[0].current_period_end).getTime());
});

test("pausing a client stops it; a reseller that stops paying stops its clients", async () => {
  await call("PUT", `/orgs/${S.org}/reseller/clients/${S.client}`, S.owner, { status: "suspended" });
  let b = (await call("GET", `/orgs/${S.client}/billing`, S.cowner)).body;
  assert.match(b.subscription.blocked, /Partner Mail has paused this organisation's service\. Contact Partner Mail \(help@partner\.example\)/);
  assert.equal((await call("POST", `/orgs/${S.client}/mailboxes`, S.cowner, { domainId: S.cdomain, localPart: "z", name: "Z", quotaMb: 1024 })).body.error, "plan_blocked");
  await call("PUT", `/orgs/${S.org}/reseller/clients/${S.client}`, S.owner, { status: "active" });
  b = (await call("GET", `/orgs/${S.client}/billing`, S.cowner)).body;
  assert.equal(b.subscription.blocked, null);

  await db.query("UPDATE invoices SET due_at = now() - interval '20 days' WHERE org_id = $1 AND status = 'open'", [S.org]);
  await billing.tick();
  b = (await call("GET", `/orgs/${S.client}/billing`, S.cowner)).body;
  assert.match(b.subscription.blocked, /Service through Partner Mail is paused/);
  assert.equal((await call("PUT", `/orgs/${S.org}/reseller/clients/${S.client}`, S.owner, { seats: 8 })).body.error, "reseller_plan");
  for (const i of (await call("GET", "/platform/invoices", S.ops)).body) await call("POST", `/platform/invoices/${i.id}/paid`, S.ops, { reference: "UTR1" });
  b = (await call("GET", `/orgs/${S.client}/billing`, S.cowner)).body;
  assert.equal(b.subscription.blocked, null);

  // The platform team can suspend a reseller: its brand page goes away and its clients stop.
  await call("POST", `/platform/resellers/${S.org}/status`, S.ops, { status: "suspended" });
  assert.equal((await call("GET", "/brand?host=mail.partner.example")).body.brand, null);
  assert.match((await call("GET", `/orgs/${S.client}/billing`, S.cowner)).body.subscription.blocked, /paused/);
  assert.equal((await call("POST", `/orgs/${S.org}/reseller/clients`, S.owner, { name: "New", ownerEmail: "n@n.example", planId: "starter", seats: 1 })).body.error, "reseller_suspended");
});

test("a client can't become a reseller, and another reseller can't take the same web address", async () => {
  assert.equal((await call("POST", `/orgs/${S.client}/reseller`, S.cowner, { ...brand, portalHost: "mail.shree.example" })).body.error, "is_client");
  const other = await reg("x@other.example", "X");
  const oid = (await call("POST", "/orgs", other, { name: "Other Partner" })).body.id;
  const r = await call("POST", `/orgs/${oid}/reseller`, other, brand);
  assert.equal(r.status, 409); assert.equal(r.body.error, "host_taken");
});
