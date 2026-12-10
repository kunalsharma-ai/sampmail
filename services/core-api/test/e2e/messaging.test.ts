/**
 * SMS and WhatsApp: a stand-in channel that says nothing leaves SampMail, a real SMS gateway over HTTP and the
 * WhatsApp Cloud API (both played by local servers here), retries and refunds, signed delivery reports, sends with
 * a module API key, and the communication wallet: top-up invoices that credit the wallet when paid, per-message
 * charges, a monthly cap, and unpaid top-ups that never make an organisation overdue.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import type { Config } from "../../src/config.js";
import { ChannelWorker } from "../../src/messaging/channels.js";
import { BillingService, settleInvoice } from "../../src/billing/billing.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
let base = "", close: () => Promise<void>, db: pg.Client, worker: ChannelWorker, billing: BillingService;
const servers: Server[] = [];
const graph: { path: string; auth: string; body: any }[] = [];
const sms: { headers: any; body: any }[] = [];
let graphUrl = "", smsUrl = "";

async function serve(handler: (body: string, req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void) {
  const s = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => handler(b, req, res)); });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

before(async () => {
  let n = 0;
  graphUrl = await serve((b, req, res) => {
    const body = JSON.parse(b); graph.push({ path: req.url!, auth: req.headers.authorization ?? "", body });
    if (body.to === "919800000099") return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Recipient phone number not in allowed list", code: 131030 } }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: `wamid.${++n}` }] }));
  });
  smsUrl = await serve((b, req, res) => {
    const body = JSON.parse(b); sms.push({ headers: req.headers, body });
    if (body.mobile === "919800000001") return res.writeHead(503).end("busy");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "success", data: { request_id: `sms-${++n}` } }));
  });
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 3), port: 0, product: "cloud", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: true, fxRatesUrl: null,
    publicApiUrl: "https://api.sampmail.example", whatsappGraphUrl: graphUrl,
    seller: { legalName: "Frequent Research Fieldwork Solutions Pvt Ltd", gstin: "07AAACB5343E1Z3", address: "New Delhi 110001", stateCode: "07", email: "billing@sampmail.example", invoicePrefix: "SM" },
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, new FakeDns());
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(ChannelWorker); billing = app.get(BillingService);
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); for (const s of servers) s.close(); });

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  let parsed: any = text; try { parsed = JSON.parse(text); } catch { /* plain text */ }
  return { status: res.status, body: parsed };
}
const S: Record<string, any> = {};
const balance = async () => (await call("GET", `/orgs/${S.org}/wallet`, S.owner)).body.balance as number;
const pay = async (invoiceId: string) => { await db.query("BEGIN"); const i = (await db.query("SELECT id, org_id FROM invoices WHERE id = $1", [invoiceId])).rows[0]; await settleInvoice(db as any, i, "UTR123456"); await db.query("COMMIT"); };
const msg = async (id: string) => (await db.query("SELECT * FROM channel_messages WHERE id = $1", [id])).rows[0];

test("a stand-in channel captures messages and never charges", async () => {
  S.owner = (await call("POST", "/auth/register", undefined, { email: "kunal@acme.example", name: "Kunal", password: "a long enough passphrase" })).body.token;
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme Retail" })).body.id;
  const st = await call("POST", `/orgs/${S.org}/channels`, S.owner, { provider: "standin", kind: "sms", name: "Practice SMS" });
  assert.equal(st.status, 201, JSON.stringify(st.body));
  assert.equal(st.body.standin, true); assert.equal(st.body.isDefault, true); assert.match(st.body.providerLabel, /nothing is sent/);
  const r = await call("POST", `/orgs/${S.org}/channels/${st.body.id}/send`, S.owner, { to: "+919812345678", text: "Your code is 1234" });
  assert.equal(r.status, 202); assert.equal(r.body.status, "captured"); assert.equal(r.body.standin, true);
  assert.match((await msg(r.body.id)).error, /not sent/);
  assert.equal(await balance(), 0);
  assert.equal((await call("POST", `/orgs/${S.org}/channels/${st.body.id}/send`, S.owner, { to: "98123", text: "x" })).status, 400, "international format");
  S.standin = st.body.id;
});

test("wallet: top-up invoice, credited when paid; an empty wallet stops paid messages", async () => {
  const ch = await call("POST", `/orgs/${S.org}/channels`, S.owner, { provider: "http_sms", name: "MSG91", url: `${smsUrl}/api/v5/flow`, senderId: "ACMERT",
    bodyTemplate: '{"sender":"{{sender}}","mobile":"{{to_digits}}","message":"{{text}}","template_id":"{{dlt}}"}', idPath: "data.request_id", authHeader: "authkey: secret-123" });
  assert.equal(ch.status, 201, JSON.stringify(ch.body));
  assert.equal(ch.body.isDefault, false, "the stand-in came first");
  assert.match(ch.body.statusUrl, /^https:\/\/api\.sampmail\.example\/v1\/channels\/.+\/status\?token=/);
  S.sms = ch.body.id; S.smsToken = new URL(ch.body.statusUrl).searchParams.get("token");
  assert.equal((await call("PATCH", `/orgs/${S.org}/channels/${S.sms}`, S.owner, { isDefault: true })).body.isDefault, true);
  const empty = await call("POST", `/orgs/${S.org}/channels/${S.sms}/send`, S.owner, { to: "+919812345678", text: "Hi" });
  assert.equal(empty.status, 402); assert.equal(empty.body.error, "wallet_empty");

  assert.equal((await call("POST", `/orgs/${S.org}/wallet/topup`, S.owner, { amount: 50 })).status, 400, "minimum top-up");
  assert.equal((await call("POST", `/orgs/${S.org}/wallet/topup`, S.owner, { amount: 10000 })).body.error, "billing_profile_needed");
  await call("PUT", `/orgs/${S.org}/billing/profile`, S.owner, { legalName: "Acme Retail Pvt Ltd", address: "12 MG Road, New Delhi 110001", stateCode: "07", email: "accounts@acme.example" });
  const t = await call("POST", `/orgs/${S.org}/wallet/topup`, S.owner, { amount: 10000 });
  assert.equal(t.status, 201, JSON.stringify(t.body)); assert.equal(t.body.total, 11800, "18% GST on the top-up");
  let w = (await call("GET", `/orgs/${S.org}/wallet`, S.owner)).body;
  assert.equal(w.balance, 0); assert.equal(w.pending.length, 1);
  await pay(t.body.invoiceId);
  await pay(t.body.invoiceId).catch(() => null);
  w = (await call("GET", `/orgs/${S.org}/wallet`, S.owner)).body;
  assert.equal(w.balance, 10000, "credited once"); assert.equal(w.pending.length, 0);
  assert.deepEqual(w.prices.map((p: any) => [p.kind, p.price]), [["sms", 25], ["whatsapp", 90]]);
});

test("SMS through an HTTP gateway: sent, delivery report, retries then refund", async () => {
  const r = await call("POST", `/orgs/${S.org}/channels/${S.sms}/send`, S.owner, { to: "+919812345678", text: "Order 1042 is on its way", idempotencyKey: "order-1042-shipped" });
  assert.equal(r.status, 202); assert.equal(r.body.status, "queued");
  assert.equal(await balance(), 9975);
  assert.equal((await call("POST", `/orgs/${S.org}/channels/${S.sms}/send`, S.owner, { to: "+919812345678", text: "Order 1042 is on its way", idempotencyKey: "order-1042-shipped" })).body.duplicate, true);
  assert.equal(await balance(), 9975, "a repeat isn't charged");
  await worker.tick();
  const m = await msg(r.body.id);
  assert.equal(m.status, "sent"); assert.match(m.provider_id, /^sms-/);
  const req = sms.at(-1)!;
  assert.equal(req.headers.authkey, "secret-123"); assert.deepEqual(req.body, { sender: "ACMERT", mobile: "919812345678", message: "Order 1042 is on its way", template_id: "" });

  assert.equal((await call("POST", `/channels/${S.sms}/status?token=wrong-token-xxxxxxxxxxx`, undefined, { id: m.provider_id, status: "delivered" })).status, 403);
  // Gateways often post forms.
  const form = await fetch(`${base}/channels/${S.sms}/status?token=${S.smsToken}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `request_id=${m.provider_id}&status=DELIVRD` });
  assert.equal(form.status, 200);
  assert.equal((await msg(r.body.id)).status, "delivered");

  // A gateway that keeps saying it's busy: retried, then failed, and the money comes back.
  const bad = await call("POST", `/orgs/${S.org}/channels/${S.sms}/send`, S.owner, { to: "+919800000001", text: "Hello" });
  assert.equal(await balance(), 9950);
  for (let i = 0; i < 4; i++) { await db.query("UPDATE channel_messages SET next_attempt_at = now() WHERE id = $1", [bad.body.id]); await worker.tick(); }
  const f = await msg(bad.body.id);
  assert.equal(f.status, "failed"); assert.equal(f.attempts, 4); assert.match(f.error, /503/);
  assert.equal(await balance(), 9975, "refunded");
  const list = (await call("GET", `/orgs/${S.org}/channel-messages?status=failed`, S.owner)).body;
  assert.equal(list.length, 1); assert.equal(list[0].to_phone, "+919800000001");
});

test("WhatsApp Cloud API: templates, signed status webhooks, refused numbers refunded", async () => {
  const ch = await call("POST", `/orgs/${S.org}/channels`, S.owner, { provider: "whatsapp_cloud", name: "Acme WhatsApp", phoneNumberId: "106540352242922", accessToken: "EAAG-test-access-token-123456", appSecret: "app-secret-abc123" });
  assert.equal(ch.status, 201, JSON.stringify(ch.body));
  S.wa = ch.body.id; const hook = ch.body.whatsappWebhook;
  assert.equal(hook.signed, true); assert.ok(hook.verifyToken);
  assert.equal(ch.body.isDefault, true, "first WhatsApp channel");
  assert.ok(!JSON.stringify(ch.body).includes("EAAG"), "tokens never come back");

  const r = await call("POST", `/orgs/${S.org}/channels/${S.wa}/send`, S.owner, { to: "+919812345678", template: { name: "order_update", language: "en", params: ["Priya", "1042"] } });
  assert.equal(r.status, 202);
  await worker.tick();
  const sent = graph.at(-1)!;
  assert.equal(sent.path, "/106540352242922/messages"); assert.equal(sent.auth, "Bearer EAAG-test-access-token-123456");
  assert.deepEqual(sent.body, { messaging_product: "whatsapp", to: "919812345678", type: "template", template: { name: "order_update", language: { code: "en" }, components: [{ type: "body", parameters: [{ type: "text", text: "Priya" }, { type: "text", text: "1042" }] }] } });
  const m = await msg(r.body.id); assert.equal(m.status, "sent"); assert.equal(Number(m.cost_minor), 90);

  // Meta's webhook check, then signed status updates.
  const v = await fetch(`${base}/channels/${S.wa}/whatsapp?hub.mode=subscribe&hub.verify_token=${hook.verifyToken}&hub.challenge=12345`);
  assert.equal(v.status, 200); assert.equal(await v.text(), "12345");
  assert.equal((await fetch(`${base}/channels/${S.wa}/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`)).status, 403);
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ value: { statuses: [{ id: m.provider_id, status: "delivered" }, { id: m.provider_id, status: "read" }] } }] }] });
  const sig = "sha256=" + createHmac("sha256", "app-secret-abc123").update(payload).digest("hex");
  assert.equal((await call("POST", `/channels/${S.wa}/whatsapp`, undefined, payload, { "x-hub-signature-256": "sha256=" + "0".repeat(64) })).status, 403);
  assert.equal((await call("POST", `/channels/${S.wa}/whatsapp`, undefined, payload, { "x-hub-signature-256": sig })).status, 200);
  assert.equal((await msg(r.body.id)).status, "read");

  const before = await balance();
  const refused = await call("POST", `/orgs/${S.org}/channels/${S.wa}/send`, S.owner, { to: "+919800000099", text: "Hello" });
  await worker.tick();
  const x = await msg(refused.body.id);
  assert.equal(x.status, "failed"); assert.match(x.error, /not in allowed list/); assert.equal(x.attempts, 1, "a 400 isn't retried");
  assert.equal(await balance(), before);
});

test("applications send with their module key; sandbox keys never send", async () => {
  const d = await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "acme.example" });
  await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.body.id]);
  const mod = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "shop", name: "Shop", fromEmail: "orders@acme.example", fromName: "Acme", hourlyLimit: 1000, dailyLimit: 1000 })).body.id;
  const key = (await call("POST", `/orgs/${S.org}/modules/${mod}/keys`, S.owner, { name: "shop" })).body.key;
  const test_ = (await call("POST", `/orgs/${S.org}/modules/${mod}/keys`, S.owner, { name: "shop test", sandbox: true })).body.key;
  const r = await call("POST", "/messages/channel", key, { channel: "whatsapp", to: "+919812345678", text: "Your order shipped", idempotency_key: "shop-1042-wa" });
  assert.equal(r.status, 202, JSON.stringify(r.body)); assert.equal(r.body.status, "queued");
  assert.equal((await msg(r.body.id)).module_id, mod);
  if (test_) {
    const s = await call("POST", "/messages/channel", test_, { channel: "sms", to: "+919812345678", text: "Test", idempotency_key: "shop-test-1" });
    assert.equal(s.body.status, "captured");
  }
  assert.equal((await call("POST", "/messages/channel", "smk_nope", { channel: "sms", to: "+919812345678", text: "x", idempotency_key: "zzzzzzzz" })).status, 401);
});

test("monthly cap, unpaid top-ups void without debt, and only managers change channels", async () => {
  const w = (await call("PUT", `/orgs/${S.org}/wallet/settings`, S.owner, { lowBalance: 9990, monthlyCap: 200 })).body;
  assert.equal(w.monthlyCap, 200);
  const capped = await call("POST", `/orgs/${S.org}/channels/${S.sms}/send`, S.owner, { to: "+919812345678", text: "Over the cap" });
  assert.equal(capped.status, 429); assert.equal(capped.body.error, "wallet_cap");
  await call("PUT", `/orgs/${S.org}/wallet/settings`, S.owner, { lowBalance: 9990, monthlyCap: null });
  assert.equal((await call("POST", `/orgs/${S.org}/channels/${S.sms}/send`, S.owner, { to: "+919812345678", text: "Fine now" })).status, 202);
  const audit = (await db.query("SELECT action FROM audit_events WHERE org_id = $1 AND action = 'wallet.low_balance'", [S.org])).rows;
  assert.equal(audit.length, 1, "low balance noted once");

  await db.query("UPDATE subscriptions SET status = 'active', current_period_end = now() + interval '20 days' WHERE org_id = $1", [S.org]);
  const t = await call("POST", `/orgs/${S.org}/wallet/topup`, S.owner, { amount: 20000 });
  await db.query("UPDATE invoices SET due_at = now() - interval '30 days' WHERE id = $1", [t.body.invoiceId]);
  await billing.tick();
  assert.equal((await db.query("SELECT status FROM invoices WHERE id = $1", [t.body.invoiceId])).rows[0].status, "void");
  assert.equal((await db.query("SELECT status FROM subscriptions WHERE org_id = $1", [S.org])).rows[0].status, "active", "not overdue");

  const m = (await call("POST", "/auth/register", undefined, { email: "m@acme.example", name: "M", password: "a long enough passphrase" })).body.token;
  await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "m@acme.example", role: "member" });
  assert.equal((await call("POST", `/orgs/${S.org}/channels`, m, { provider: "standin", kind: "sms", name: "Mine" })).status, 403);
  assert.equal((await call("GET", `/orgs/${S.org}/wallet`, m)).status, 403);
  assert.equal((await call("GET", `/orgs/${S.org}/channels`, m)).status, 200);
});
