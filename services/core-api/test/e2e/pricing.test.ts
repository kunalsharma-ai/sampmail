/**
 * Prices worldwide: one US$ list for every country outside India and the rupee list for India. The visitor's country
 * comes from the CDN's country header here; US$ prices are also shown in the local currency from the daily ECB rates.
 * An organisation outside India is billed in US$, without IGST under the seller's Letter of Undertaking, can't pay
 * by UPI, and can't move to the rupee list once invoiced.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { FxRates } from "../../src/billing/geo.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const ECB = `<?xml version="1.0"?><gesmes:Envelope><Cube><Cube time='2026-12-09'>
  <Cube currency='USD' rate='1.0500'/><Cube currency='JPY' rate='162.00'/><Cube currency='GBP' rate='0.8400'/><Cube currency='INR' rate='92.40'/>
</Cube></Cube></gesmes:Envelope>`;
let base = "", close: () => Promise<void>, db: pg.Client, rates: Server, fx: FxRates, fetches = 0;

before(async () => {
  rates = createServer((_q, r) => { fetches++; r.writeHead(200, { "content-type": "text/xml" }).end(ECB); });
  await new Promise<void>((r) => rates.listen(0, "127.0.0.1", r));
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 3), port: 0, product: "cloud", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    seller: { legalName: "Frequent Research Fieldwork Solutions Pvt Ltd", gstin: "07AAACB5343E1Z3", address: "New Delhi 110001", stateCode: "07", email: "billing@sampmail.example", invoicePrefix: "SM", upiId: "frequentresearch@icici", bankDetails: "Account 123", lut: "AD0703250012345" },
    geo: { header: "cf-ipcountry", dbPath: null, defaultCountry: "IN" },
    fxRatesUrl: `http://127.0.0.1:${(rates.address() as AddressInfo).port}/eurofxref-daily.xml`,
    platformAdmins: ["ops@sampmail.example"],
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, new FakeDns());
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  fx = app.get(FxRates);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await new Promise<void>((r) => rates.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown, country?: string) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(country ? { "cf-ipcountry": country } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};

test("the approved price list, in US$ worldwide and rupees in India", async () => {
  await fx.refreshIfStale();
  assert.ok(fetches >= 1);
  assert.equal(await fx.refreshIfStale(), false, "fetched at most once a day");

  const de = (await call("GET", "/pricing", undefined, undefined, "DE")).body;
  assert.equal(de.country, "DE"); assert.equal(de.currency, "USD");
  assert.equal(de.local.currency, "EUR"); assert.ok(Math.abs(de.local.perUsd - 1 / 1.05) < 1e-5);
  const byId = (r: any) => Object.fromEntries(r.plans.map((p: any) => [p.id, p]));
  assert.deepEqual(Object.keys(byId(de)), ["starter", "business", "pro", "enterprise"]);
  assert.equal(byId(de).starter.price, 199); assert.equal(byId(de).business.price, 499); assert.equal(byId(de).pro.price, 899); assert.equal(byId(de).enterprise.price, null);
  assert.equal(byId(de).business.mailbox_quota_mb, 30720); assert.equal(byId(de).starter.features.campaigns, false);

  const jp = (await call("GET", "/pricing", undefined, undefined, "JP")).body;
  assert.equal(jp.local.currency, "JPY"); assert.ok(Math.abs(jp.local.perUsd - 162 / 1.05) < 1e-3);
  assert.equal((await call("GET", "/pricing", undefined, undefined, "AE")).body.local.perUsd, 3.6725, "dollar-pegged currencies");
  assert.equal((await call("GET", "/pricing", undefined, undefined, "US")).body.local, null, "already in US$");

  const ind = (await call("GET", "/pricing", undefined, undefined, "IN")).body;
  assert.equal(ind.currency, "INR"); assert.equal(ind.local, null); assert.equal(byId(ind).business.price, 14900); assert.equal(byId(ind).pro.price, 29900);

  const none = (await call("GET", "/pricing")).body;
  assert.equal(none.country, null); assert.equal(none.currency, "INR", "unknown country: the default billing country's list");
});

test("an organisation outside India is billed in US$, with no IGST under the LUT, and no UPI", async () => {
  S.owner = (await call("POST", "/auth/register", undefined, { email: "sam@acme.example", name: "Sam", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme Inc" }, "US")).body.id;
  const o = (await call("GET", `/orgs/${S.org}/billing`, S.owner)).body;
  assert.equal(o.subscription.currency, "USD"); assert.deepEqual(o.payment.methods, ["bank_transfer"], "no UPI for US$");

  const noState = await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme Inc", address: "1 Market St, San Francisco CA 94105", country: "IN", email: "ap@acme.example" });
  assert.equal(noState.status, 400, "India needs a state");
  assert.equal((await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme Inc", gstin: "27AAPFU0939F1ZV", address: "1 Market St, San Francisco CA 94105", country: "US", email: "ap@acme.example" })).status, 400, "no GSTIN outside India");
  const p = await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme Inc", address: "1 Market St, San Francisco CA 94105", country: "US", taxId: "EIN 12-3456789", email: "ap@acme.example" });
  assert.equal(p.status, 200, JSON.stringify(p.body)); assert.equal(p.body.profile.state_code, "96"); assert.equal(p.body.profile.country, "US");

  const c = await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "business", seats: 3 });
  assert.equal(c.status, 200, JSON.stringify(c.body)); assert.equal(c.body.invoice.currency, "USD");
  const inv = (await call("GET", `/orgs/${S.org}/billing/invoices/${c.body.invoice.id}`, S.owner)).body;
  assert.equal(inv.currency, "USD"); assert.equal(inv.subtotal_paise, 1497); assert.equal(inv.igst_paise, 0); assert.equal(inv.total_paise, 1497);
  assert.match(inv.lines[0].description, /Business plan, 3 users × US\$4\.99 per month/);
  assert.equal(inv.seller.exportLut, "AD0703250012345"); assert.equal(inv.buyer.country, "US"); assert.equal(inv.buyer.taxId, "EIN 12-3456789");
  const pay = (await call("GET", `/orgs/${S.org}/billing/invoices/${inv.id}/payment`, S.owner)).body;
  assert.equal(pay.invoice.currency, "USD"); assert.ok(!pay.methods.includes("upi"));
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${inv.id}/claim`, S.owner, { method: "upi", reference: "123456789012" })).body.error, "method_unavailable");

  const move = await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme India", address: "12 MG Road, Pune 411001", country: "IN", stateCode: "27", email: "ap@acme.example" });
  assert.equal(move.body.error, "currency_locked", "invoiced in US$: only support moves it");
});

test("an Indian organisation stays on the rupee list with GST; the country can change before the first invoice", async () => {
  const t = (await call("POST", "/auth/register", undefined, { email: "riya@shop.example", name: "Riya", password: "a long enough passphrase" })).body.token;
  const org = (await call("POST", "/orgs", t, { name: "Riya Stores" }, "GB")).body.id;
  assert.equal((await call("GET", `/orgs/${org}/billing`, t)).body.subscription.currency, "USD");
  const p = await call("PUT", `/orgs/${org}/billing/profile`, t, { legalName: "Riya Stores Pvt Ltd", address: "12 MG Road, Pune 411001", country: "IN", stateCode: "27", email: "ac@shop.example" });
  assert.equal(p.status, 200); assert.equal(p.body.subscription.currency, "INR", "billing in India moves it to rupees before any invoice");
  const c = (await call("POST", `/orgs/${org}/billing/subscription`, t, { planId: "pro", seats: 2 })).body;
  const inv = (await call("GET", `/orgs/${org}/billing/invoices/${c.invoice.id}`, t)).body;
  assert.equal(inv.currency, "INR"); assert.equal(inv.subtotal_paise, 59800); assert.equal(inv.igst_paise, 10764);
  assert.ok((await call("GET", `/orgs/${org}/billing`, t)).body.payment.methods.includes("upi"));
});

test("the platform overview keeps rupees and dollars apart; plans need a US$ price", async () => {
  const ops = (await call("POST", "/auth/register", undefined, { email: "ops@sampmail.example", name: "Ops", password: "a long enough passphrase" })).body.token;
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  const o = (await call("GET", "/platform/overview", ops)).body;
  assert.equal(o.billing.usd.mrr_cents, 1497); assert.equal(o.billing.mrr_paise, 59800); assert.equal(o.billing.usd.open_cents, 1497);
  const plan = { id: "team", name: "Team", active: true, pricePaise: 9900, resellerPricePaise: null, priceConfirmed: true, mailboxQuotaMb: 20480, includedSends: 0, features: { transactional: false, campaigns: false, automation: false, sharedInboxes: true, templates: false, deliveryReports: false, ai: true, sso: false } };
  assert.equal((await call("POST", "/platform/plans", ops, plan)).status, 400, "a US$ price is needed");
  const r = await call("POST", "/platform/plans", ops, { ...plan, priceUsdCents: 349 });
  assert.equal(r.status, 201); assert.equal(r.body.find((x: any) => x.id === "team").price_usd_cents, 349);
  const de = (await call("GET", "/pricing", undefined, undefined, "DE")).body;
  assert.equal(de.plans.find((x: any) => x.id === "team").price, 349);
});
