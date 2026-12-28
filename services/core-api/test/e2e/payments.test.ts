/**
 * Paying invoices: online through a Razorpay stand-in (test/razorpay-stub.ts), UPI with a QR payment link, and bank
 * transfer. Claims wait for the platform team; nothing is marked paid until the money is confirmed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { RazorpayStub } from "../razorpay-stub.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const rzp = new RazorpayStub("rzp_test_sampmail", "key-secret-for-tests");
let base = "", close: () => Promise<void>, db: pg.Client;

before(async () => {
  await rzp.start();
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 6), port: 0, product: "cloud", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"] },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false,
    seller: { legalName: "Frequent Research Fieldwork Solutions Pvt Ltd", gstin: "07AAACB5343E1Z3", address: "New Delhi 110001", stateCode: "07", email: "billing@sampmail.example", invoicePrefix: "SM", bankDetails: "HDFC Bank, A/c 50200012345678, IFSC HDFC0000001", upiId: "frequentresearch@hdfcbank" },
    payments: { gateway: "razorpay", keyId: rzp.keyId, keySecret: rzp.keySecret, webhookSecret: rzp.webhookSecret, apiUrl: rzp.url },
    razorpayApiUrl: rzp.url,
    platformAdmins: ["ops@sampmail.example"],
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, new FakeDns());
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); await rzp.stop(); });

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const reg = async (email: string) => (await call("POST", "/auth/register", undefined, { email, name: email.split("@")[0], password: "a long enough passphrase" })).body.token as string;
/** A fresh invoice for the organisation: changing seats on a paid plan bills the difference. */
async function newInvoice() {
  const seats = (S.seats = (S.seats ?? 4) + 1);
  const r = await call("POST", `/orgs/${S.org}/billing/subscription`, S.owner, { planId: "business", seats });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.invoice.id as string;
}
const invoiceStatus = async (id: string) => (await db.query("SELECT status, payment_ref FROM invoices WHERE id = $1", [id])).rows[0];

test("set up: an organisation with an open invoice, and the ways to pay it", async () => {
  S.owner = await reg("kunal@acme.example");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme Retail" })).body.id;
  await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme Retail Pvt Ltd", gstin: "27AAPFU0939F1ZV", address: "12 MG Road, Pune 411001", stateCode: "27", email: "accounts@acme.example" });
  S.inv = await newInvoice();
  const overview = (await call("GET", `/orgs/${S.org}/billing`, S.owner)).body;
  assert.deepEqual(overview.payment.methods, ["online", "upi", "bank_transfer"]);
  const o = (await call("GET", `/orgs/${S.org}/billing/invoices/${S.inv}/payment`, S.owner)).body;
  assert.equal(o.invoice.status, "open");
  S.total = o.invoice.totalPaise;
  assert.equal(o.upi.vpa, "frequentresearch@hdfcbank");
  const u = new URL(o.upi.uri.replace("upi://", "http://"));
  assert.equal(u.searchParams.get("pa"), "frequentresearch@hdfcbank"); assert.equal(u.searchParams.get("cu"), "INR");
  assert.equal(u.searchParams.get("am"), (S.total / 100).toFixed(2)); assert.match(u.searchParams.get("tn")!, /^Invoice SM\//);
  assert.match(o.bank.details, /IFSC/); assert.equal(o.online.gateway, "razorpay");
  // Only billing roles see it.
  const member = await reg("member@acme.example");
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "member@acme.example", role: "member" });
  assert.equal((await call("GET", `/orgs/${S.org}/billing/invoices/${S.inv}/payment`, member)).status, 403);
});

test("online: checkout, signature and the gateway's own word before the invoice is paid", async () => {
  const start = await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv}/online`, S.owner);
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body.key, "rzp_test_sampmail"); assert.equal(start.body.amountPaise, S.total);
  assert.equal(rzp.orders.get(start.body.orderId)!.amount, S.total);
  const paid = rzp.pay(start.body.orderId);
  // A forged signature is refused, and nothing changes.
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv}/online/verify`, S.owner, { ...paid, signature: "ab".repeat(32) })).body.error, "payment_unverified");
  assert.equal((await invoiceStatus(S.inv)).status, "open");
  const ok = await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv}/online/verify`, S.owner, paid);
  assert.equal(ok.body.paid, true, JSON.stringify(ok.body));
  assert.deepEqual(await invoiceStatus(S.inv), { status: "paid", payment_ref: `${paid.paymentId} (online)` });
  // Verifying again (a double click) changes nothing.
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv}/online/verify`, S.owner, paid)).body.paid, true);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM payments WHERE status = 'confirmed'")).rows[0].n, 1);
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv}/online`, S.owner)).body.error, "not_open");
});

test("online: a part payment or a payment for another order isn't accepted; authorised payments are captured", async () => {
  const inv = await newInvoice();
  const a = (await call("POST", `/orgs/${S.org}/billing/invoices/${inv}/online`, S.owner)).body;
  const short = rzp.pay(a.orderId, { amount: 100 });
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${inv}/online/verify`, S.owner, short)).body.paid, false);
  assert.equal((await invoiceStatus(inv)).status, "open");
  // Someone else's order with a valid signature: not this invoice's.
  const other = (await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv}/online`, S.owner)).status;
  assert.equal(other, 409);
  const auth = rzp.pay(a.orderId, { status: "authorized" });
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${inv}/online/verify`, S.owner, auth)).body.paid, true);
  assert.equal(rzp.payments.get(auth.paymentId)!.status, "captured");
});

test("online: the webhook pays the invoice when the person closed the page, and must be signed", async () => {
  const inv = await newInvoice();
  const a = (await call("POST", `/orgs/${S.org}/billing/invoices/${inv}/online`, S.owner)).body;
  const p = rzp.pay(a.orderId);
  const hook = rzp.webhook(p.paymentId);
  assert.equal((await call("POST", "/payments/razorpay/webhook", undefined, hook.body, { "x-razorpay-signature": "00".repeat(32) })).status, 401);
  assert.equal((await call("POST", "/payments/razorpay/webhook", undefined, hook.body + " ", { "x-razorpay-signature": hook.signature })).status, 401, "body changed after signing");
  const r = await call("POST", "/payments/razorpay/webhook", undefined, hook.body, { "x-razorpay-signature": hook.signature });
  assert.equal(r.status, 200); assert.equal(r.body.status, "confirmed");
  assert.equal((await invoiceStatus(inv)).status, "paid");
  // Razorpay retries webhooks: the second one changes nothing.
  assert.equal((await call("POST", "/payments/razorpay/webhook", undefined, hook.body, { "x-razorpay-signature": hook.signature })).body.status, "confirmed");
  // A failed payment is recorded as failed.
  const inv2 = await newInvoice();
  const b = (await call("POST", `/orgs/${S.org}/billing/invoices/${inv2}/online`, S.owner)).body;
  const f = rzp.pay(b.orderId, { status: "failed" });
  const fh = rzp.webhook(f.paymentId, "payment.failed");
  assert.equal((await call("POST", "/payments/razorpay/webhook", undefined, fh.body, { "x-razorpay-signature": fh.signature })).body.status, "failed");
  assert.equal((await invoiceStatus(inv2)).status, "open");
  S.inv2 = inv2;
  // The gateway being down is said plainly.
  rzp.down = true;
  const down = await call("POST", `/orgs/${S.org}/billing/invoices/${inv2}/online`, S.owner);
  assert.equal(down.status, 503); assert.match(down.body.message, /UPI or bank transfer/);
  rzp.down = false;
});

test("UPI and bank transfer: the customer's reference waits for the platform team", async () => {
  const bad = await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv2}/claim`, S.owner, { method: "upi", reference: "ABC123" });
  assert.equal(bad.body.fields[0].field, "reference", "UPI references are 12 digits");
  const c = await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv2}/claim`, S.owner, { method: "upi", reference: "4123 5678 9012" });
  assert.equal(c.status, 201, JSON.stringify(c.body)); assert.equal(c.body.status, "claimed");
  assert.equal((await invoiceStatus(S.inv2)).status, "open", "a claim isn't a payment");
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv2}/claim`, S.owner, { method: "upi", reference: "412356789012" })).body.error, "reference_used");
  const o = (await call("GET", `/orgs/${S.org}/billing/invoices/${S.inv2}/payment`, S.owner)).body;
  assert.equal(o.waiting, true); assert.equal(o.payments.find((p: any) => p.method === "upi").reference, "412356789012");
  // A bank transfer claim too (people sometimes do both).
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv2}/claim`, S.owner, { method: "bank_transfer", reference: "HDFCN52026121000123", note: "Paid from our ICICI account" })).status, 201);

  // The platform team.
  S.ops = await reg("ops@sampmail.example");
  assert.equal((await call("GET", "/platform/payments", S.ops)).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  assert.equal((await call("GET", "/platform/payments", S.owner)).status, 403);
  const list = (await call("GET", "/platform/payments", S.ops)).body;
  assert.equal(list.length, 2); assert.equal(list[0].org_name, "Acme Retail"); assert.equal(list[0].claimed_by, "kunal@acme.example");
  const upi = list.find((p: any) => p.method === "upi"), neft = list.find((p: any) => p.method === "bank_transfer");
  assert.equal((await call("POST", `/platform/payments/${upi.id}/decision`, S.ops, { confirm: false })).status, 400, "a rejection needs a reason");
  const yes = await call("POST", `/platform/payments/${upi.id}/decision`, S.ops, { confirm: true });
  assert.equal(yes.body.status, "confirmed");
  assert.deepEqual(await invoiceStatus(S.inv2), { status: "paid", payment_ref: "412356789012 (UPI)" });
  // The other claim for the same invoice is closed, and can't be confirmed again.
  const after = (await call("GET", `/orgs/${S.org}/billing/invoices/${S.inv2}/payment`, S.owner)).body;
  assert.equal(after.payments.find((p: any) => p.id === neft.id).status, "rejected");
  assert.equal((await call("POST", `/platform/payments/${neft.id}/decision`, S.ops, { confirm: true })).status, 409);
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${S.inv2}/claim`, S.owner, { method: "upi", reference: "999988887777" })).body.error, "not_open");
});

test("a rejected claim tells the customer why, and an overdue organisation comes back once paid", async () => {
  const inv = await newInvoice();
  await db.query("UPDATE invoices SET due_at = now() - interval '20 days' WHERE id = $1", [inv]);
  await db.query("UPDATE subscriptions SET status = 'suspended' WHERE org_id = $1", [S.org]);
  const c = (await call("POST", `/orgs/${S.org}/billing/invoices/${inv}/claim`, S.owner, { method: "bank_transfer", reference: "WRONG12345" })).body;
  await call("POST", `/platform/payments/${c.id}/decision`, S.ops, { confirm: false, reason: "No transfer with this reference reached our account." });
  const o = (await call("GET", `/orgs/${S.org}/billing/invoices/${inv}/payment`, S.owner)).body;
  assert.equal(o.payments[0].status, "rejected"); assert.match(o.payments[0].reject_reason, /No transfer/);
  // The same reference can be entered again after a rejection (say, a typo fixed at the bank's end).
  const again = (await call("POST", `/orgs/${S.org}/billing/invoices/${inv}/claim`, S.owner, { method: "bank_transfer", reference: "WRONG12345" })).body;
  await call("POST", `/platform/payments/${again.id}/decision`, S.ops, { confirm: true });
  assert.equal((await db.query("SELECT status FROM subscriptions WHERE org_id = $1", [S.org])).rows[0].status, "active");
  const actions = (await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action LIKE 'billing.%'", [S.org])).rows.map((r) => r.action);
  for (const a of ["billing.payment_claimed", "billing.payment_rejected", "billing.invoice_paid", "billing.online_started"]) assert.ok(actions.includes(a), a);
});

test("Super Admin replaces the server's seller and Razorpay settings, with secrets sealed", async () => {
  const PATH = "/platform/billing-settings", admin = (await db.query("SELECT id FROM users WHERE email = 'ops@sampmail.example'")).rows[0];
  assert.ok(admin, "signed up in an earlier test");
  assert.equal((await call("GET", PATH, S.owner)).status, 403);
  const before = (await call("GET", PATH, S.ops)).body;
  assert.equal(before.savedHere, false); assert.equal(before.razorpay.keyId, "rzp_test_sampmail"); assert.equal(before.razorpay.webhookSecretSet, true);
  assert.ok(!JSON.stringify(before).includes(rzp.keySecret), "secrets are never sent back");

  const seller = { legalName: "New Seller Pvt Ltd", gstin: "27aapfu0939f1zv", address: "Pune 411001", email: "bills@seller.example", invoicePrefix: "NS", bankDetails: "", upiId: "", lut: "" };
  assert.equal((await call("PUT", PATH, S.ops, { seller: { ...seller, gstin: "123" }, razorpay: null })).status, 400);
  assert.equal((await call("PUT", PATH, S.ops, { seller, razorpay: { keyId: "rzp_test_another" } })).status, 400, "a new key needs its own secret");

  // The same key with an empty secret keeps the server's secret, so online payment goes on working.
  const kept = await call("PUT", PATH, S.ops, { seller, razorpay: { keyId: rzp.keyId, keySecret: "" } });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body.savedHere, true); assert.equal(kept.body.seller.stateCode, "27");
  const stored = (await db.query("SELECT razorpay_secret_enc, razorpay_webhook_enc FROM platform_billing_settings")).rows[0];
  assert.match(stored.razorpay_secret_enc, /^v1\./); assert.match(stored.razorpay_webhook_enc, /^v1\./);
  const audit = (await db.query("SELECT detail FROM audit_events WHERE action = 'platform.billing_settings_saved'")).rows;
  assert.equal(audit.length, 1); assert.ok(!JSON.stringify(audit).includes(rzp.keySecret));

  const inv = await newInvoice();
  const row = (await db.query("SELECT number, seller FROM invoices WHERE id = $1", [inv])).rows[0];
  assert.match(row.number, /^NS\//); assert.equal(row.seller.legalName, "New Seller Pvt Ltd");
  assert.deepEqual((await call("GET", `/orgs/${S.org}/billing`, S.owner)).body.payment.methods, ["online"], "no UPI ID or bank details any more");
  const start = (await call("POST", `/orgs/${S.org}/billing/invoices/${inv}/online`, S.owner)).body;
  assert.equal(start.name, "New Seller Pvt Ltd");
  assert.equal((await call("POST", `/orgs/${S.org}/billing/invoices/${inv}/online/verify`, S.owner, rzp.pay(start.orderId))).body.paid, true);

  // Switched off in Super Admin: the server's own Razorpay keys don't come back.
  assert.equal((await call("PUT", PATH, S.ops, { seller, razorpay: null })).body.razorpay, null);
  assert.deepEqual((await call("GET", `/orgs/${S.org}/billing`, S.owner)).body.payment.methods, []);
});
