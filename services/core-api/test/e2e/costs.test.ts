/**
 * Cost intelligence: what an organisation pays, what it uses, where the money goes by application, and suggestions
 * with the arithmetic behind them (spare seats, yearly billing, idle mailboxes, running out of sends, bounces).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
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
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 3), port: 0, product: "cloud", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"] },
    relay: null, bounceDomain: null, relayInboundToken: null, allowPrivateWebhooks: false, fxRatesUrl: null,
    seller: { legalName: "Frequent Research Fieldwork Solutions Pvt Ltd", gstin: "07AAACB5343E1Z3", address: "New Delhi 110001", stateCode: "07", email: "billing@sampmail.example", invoicePrefix: "SM" },
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  close = () => app.close();
});
after(async () => { await close?.(); await db?.end(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const register = async (email: string) => (await call("POST", "/auth/register", undefined, { email, name: email.split("@")[0], password: "a long enough passphrase" })).body.token;

test("costs: plan, usage, where the money goes, and suggestions with savings", async () => {
  S.owner = await register("kunal@acme.example");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Acme Retail" })).body.id;
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "acme.example" })).body;
  for (const r of d.records) if (r.type === "TXT") dns.txt.set(r.host, [...(dns.txt.get(r.host) ?? []), [r.value]]);
  await call("POST", `/orgs/${S.org}/domains/${d.id}/check`, S.owner);
  for (const l of ["anita", "ravi"]) assert.equal((await call("POST", `/orgs/${S.org}/mailboxes`, S.owner, { domainId: d.id, localPart: l, name: l, quotaMb: 1024 })).status, 201);
  // Ravi's mailbox is old and has never been opened in SampMail.
  await db.query("UPDATE mailboxes SET created_at = now() - interval '40 days' WHERE local_part = 'ravi'");
  const shop = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "shop", name: "Shop", fromEmail: "orders@acme.example", fromName: "Acme", hourlyLimit: 100000, dailyLimit: 100000 })).body.id;
  const otp = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "otp", name: "Login codes", fromEmail: "otp@acme.example", fromName: "Acme", hourlyLimit: 100000, dailyLimit: 100000 })).body.id;
  // A paid Business subscription on monthly billing for 6 seats, a third of the way through its month.
  await db.query(`UPDATE subscriptions SET status = 'active', plan_id = 'business', seats = 6, billing_cycle = 'monthly', currency = 'INR',
                  current_period_start = now() - interval '10 days', current_period_end = now() + interval '20 days' WHERE org_id = $1`, [S.org]);
  // 5,000 sends so far (300 bounced): 4,000 from the shop, 1,000 login codes.
  await db.query(`INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, created_at)
                  SELECT $1, CASE WHEN g <= 4000 THEN $2::uuid ELSE $3::uuid END, 'x', 'p' || g || '@people.example', 's', 'h', 't', 'c-' || g,
                         CASE WHEN g % 50 < 3 THEN 'bounced' ELSE 'accepted' END, now() - interval '1 day' FROM generate_series(1, 5000) g`, [S.org, shop, otp]);

  const c = await call("GET", `/orgs/${S.org}/costs`, S.owner);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const b = c.body;
  assert.equal(b.product, "cloud");
  assert.equal(b.plan.name, "Business"); assert.equal(b.plan.seats, 6); assert.equal(b.plan.currency, "INR");
  const rate = (await db.query("SELECT coalesce(monthly_price_paise, price_paise) AS r, price_paise AS y FROM plans WHERE id = 'business'")).rows[0];
  assert.equal(b.plan.ratePerSeat, rate.r); assert.equal(b.plan.monthly, rate.r * 6); assert.equal(b.plan.total, rate.r * 6);
  assert.equal(b.usage.sends, 5000); assert.equal(b.usage.bounced, 300); assert.equal(b.usage.mailboxes, 2); assert.equal(b.usage.idleMailboxes, 1);
  assert.ok(b.usage.projectedSends > 14000 && b.usage.projectedSends < 16000, `projected ${b.usage.projectedSends}`);
  assert.equal(b.usage.includedSends, 12000, "2,000 a seat × 6");

  assert.deepEqual(b.byModule.map((m: any) => [m.name, m.sends, m.share]), [["Shop", 4000, 80], ["Login codes", 1000, 20]]);
  assert.equal(b.byModule[0].costShare, Math.round(b.plan.total * 0.8));
  assert.equal(b.months.length, 6);
  // The sends are a day old, so on the 1st they belong to the month before.
  const sentIn = (await db.query("SELECT to_char(now() - interval '1 day', 'YYYY-MM') AS m")).rows[0].m;
  assert.deepEqual(b.months.filter((m: any) => m.sends).map((m: any) => [m.month, m.sends]), [[sentIn, 5000]]);

  const ins = Object.fromEntries(b.insights.map((i: any) => [i.id, i]));
  assert.equal(ins["spare-seats"].saveMinor, 4 * rate.r, "6 seats, 2 mailboxes");
  if (rate.r > rate.y) assert.equal(ins.yearly.saveMinor, (rate.r - rate.y) * 6);
  assert.match(ins.idle.detail, /ravi@acme\.example/); assert.doesNotMatch(ins.idle.detail, /anita/);
  assert.equal(ins["sends-over"].tone, "warn"); assert.match(ins["sends-over"].detail, /extra-sends pack/);
  assert.match(ins.bounces.title, /^6% /);
  assert.equal(b.possibleSavingMinor, ins["spare-seats"].saveMinor + (ins.yearly?.saveMinor ?? 0));

  // Opening the mailbox in SampMail makes it count as used.
  await db.query(`INSERT INTO webmail_sessions (mailbox_id, token_hash, secret_enc, last_seen_at, expires_at) SELECT id, 'h', 'x', now(), now() + interval '1 hour' FROM mailboxes WHERE local_part = 'ravi'`);
  assert.equal((await call("GET", `/orgs/${S.org}/costs`, S.owner)).body.usage.idleMailboxes, 0);

  // Only people who manage billing see it.
  const m = await register("m@acme.example");
  assert.equal((await call("POST", `/orgs/${S.org}/members`, S.owner, { email: "m@acme.example", role: "member" })).status, 201);
  assert.equal((await call("GET", `/orgs/${S.org}/costs`, m)).status, 403);
});
