/**
 * Browser test of Mail Servers → SampMail platform → Infrastructure, against a Core API started with
 * PLATFORM_ADMIN_EMAILS=infra-admin@fr.example and its workers on. A stand-in for Hetzner Cloud's API runs inside this
 * script (the sandbox can't buy machines); everything else is the real API: a machine is created there and becomes a
 * mail server by itself, an auto-scaling policy proposes a server from real load and the approval creates it,
 * self-healing takes an unreachable server out of sending, and the digital twin runs a failure scenario.
 * MFA for the admin is turned on in the database (the MFA flow has its own test).
 *   WEB_URL=http://127.0.0.1:8766/ API_URL=http://127.0.0.1:4100 DATABASE_URL=postgres://… node e2e/live-infra.mjs
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
mkdirSync(OUT, { recursive: true });
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const RUN = Date.now(), ADMIN = "infra-admin@fr.example", ZONE = `i${RUN}.fr.example`, TOKEN = "hcloud-browser-test-token";
const fail = (m) => { throw new Error(m); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
const call = async (method, path, body, auth) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body && JSON.stringify(body) }); const t = await r.text(); const out = { status: r.status, body: t ? JSON.parse(t) : null }; if (r.status >= 400) fail(`${method} ${path}: ${t}`); return out; };

// Stand-in Hetzner Cloud API: machines get 198.51.100.x and are running on the second look.
const hz = new Map(); let next = 5000;
const stub = createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const send = (code, d) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { message: "unable to authenticate" } });
    const m = /^\/servers\/(\d+)/.exec(req.url);
    if (req.url === "/locations") return send(200, { locations: [{ name: "fsn1" }, { name: "nbg1" }, { name: "hel1" }] });
    if (req.method === "POST" && req.url === "/servers") { const id = next++; hz.set(id, { looks: 0, n: hz.size + 20 }); return send(201, { server: { id, status: "initializing", public_net: {} } }); }
    if (m && req.method === "GET") { const s = hz.get(Number(m[1])); if (!s) return send(404, {}); s.looks++; return send(200, { server: { id: Number(m[1]), status: s.looks > 1 ? "running" : "starting", public_net: s.looks > 1 ? { ipv4: { ip: `198.51.100.${s.n}` }, ipv6: { ip: `2001:db8:${s.n}::/64` } } : {} } }); }
    if (m && req.method === "POST") return send(201, { action: { status: "running" } });
    if (m && req.method === "DELETE") { hz.delete(Number(m[1])); return send(200, { action: {} }); }
    send(404, {});
  });
});
await new Promise((r) => stub.listen(8794, "127.0.0.1", r));

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: Number(process.env.SCALE ?? 1) })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => void d.accept());
const shot = async (n, sel = "section[aria-labelledby=infra-h]") => { await p.waitForTimeout(600); await p.locator(sel).screenshot({ path: `${OUT}/${n}.png` }); };

// The platform admin.
await db.query("DELETE FROM users WHERE email = $1", [ADMIN]);
await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Ravi Infra"); await p.fill("#email", ADMIN); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await db.query("UPDATE users SET totp_enabled = true WHERE email = $1", [ADMIN]);
const tok = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
if (!tok) fail("no session token");

// Two platform sending servers in pool tx, one of them unreachable, and real mail records through tx.
// Leftovers from an earlier run of this test.
await db.query("DELETE FROM scaling_policies WHERE name = 'App emails EU'");
await db.query("DELETE FROM mail_servers WHERE cloud_machine_id IN (SELECT m.id FROM cloud_machines m JOIN cloud_accounts a ON a.id = m.account_id WHERE a.name = 'Hetzner EU')");
await db.query("DELETE FROM cloud_machines WHERE account_id IN (SELECT id FROM cloud_accounts WHERE name = 'Hetzner EU')");
await db.query("DELETE FROM cloud_accounts WHERE name = 'Hetzner EU'");
await db.query("DELETE FROM mail_servers WHERE org_id IS NULL AND hostname LIKE 'mta_.i%.fr.example'");
await db.query("DELETE FROM ip_pools WHERE name IN ('tx', 'news')");
const tx = (await call("POST", "/platform/pools", { name: "tx", purpose: "transactional", description: "App emails" }, tok)).body.id;
const answers = (n, ip) => ({ name: `Sending ${n}`, kind: "shared", hosting: "Hetzner", region: "Falkenstein", purpose: "transactional", users: 0, emailsPerDay: 24_000, storageGb: 20, domains: [],
  security: { clamav: true, pop3: false, mtaSts: "enforce", dnsblChecks: true, backupKeepDays: 14 }, hostname: `mta${n}.${ZONE}`, ipv4: ip, sshPort: 22, sshUser: "root" });
const s1 = (await call("POST", "/platform/servers", answers(1, "203.0.113.11"), tok)).body.id;
const s2 = (await call("POST", "/platform/servers", answers(2, "203.0.113.12"), tok)).body.id;
for (const [s, ip] of [[s1, "203.0.113.11"], [s2, "203.0.113.12"]]) {
  await db.query("UPDATE mail_servers SET status = 'deployed', deployed_version = 1, deployed_at = now(), auto_heal = true WHERE id = $1", [s]);
  await db.query("INSERT INTO pool_ips (pool_id, server_id, ip, ehlo, deployed_at) VALUES ($1, $2, $3, $4, now())", [tx, s, ip, `mta${s === s1 ? 1 : 2}.${ZONE}`]);
}
const orgId = (await db.query("SELECT o.id FROM organisations o JOIN memberships m ON m.org_id = o.id JOIN users u ON u.id = m.user_id WHERE u.email = $1", [ADMIN])).rows[0].id;
await call("POST", `/orgs/${orgId}/domains`, { name: ZONE }, tok);
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [ZONE]);
const mod = (await call("POST", `/orgs/${orgId}/modules`, { slug: "otp", name: "OTP", fromEmail: `otp@${ZONE}`, fromName: "FR", hourlyLimit: 5000, dailyLimit: 50000 }, tok)).body.id;
const seed = (n, at, via) => db.query(`INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, pool, relayed_via, created_at)
  SELECT $1, $2, 'otp', 'u' || g || '@example.com', 'Code', '<p>1</p>', '1', $3 || g, 'accepted', 'tx', $5, ${at} FROM generate_series(1, $4::int) g`, [orgId, mod, `${RUN}-${at.length}-`, n, via]);
await seed(1400, "date_trunc('hour', now() - interval '1 day')", s1);
await seed(1700, "now() - interval '20 minutes'", s1);
// mta2 stops answering on SSH and every mail port.
const failc = (id) => ({ id, title: id, status: "fail", message: "Connection timed out" });
await db.query("UPDATE mail_servers SET status = 'degraded', last_health = $2, last_health_at = now() WHERE id = $1",
  [s2, JSON.stringify([failc("smtp25"), failc("submission"), failc("submissions"), failc("imaps"), { ...failc("services"), data: { reached: false, down: [] } }])]);
// The cloud account (its API address points at the stand-in, which only the API allows on test servers).
await call("POST", "/platform/infra/clouds", { name: "Hetzner EU", provider: "hetzner", token: TOKEN, apiUrl: "http://127.0.0.1:8794" }, tok);

await p.goto(base + "#servers"); await p.click("role=tab[name='SampMail platform']");
await p.waitForSelector("text=Infrastructure");
await p.waitForSelector("article[aria-label='Cloud account Hetzner EU']");

// A new machine from the screen.
await p.click("article[aria-label='Cloud account Hetzner EU'] >> text=New machine");
await p.fill("#m-name", "Sending 3"); await p.fill("#m-host", `mta3.${ZONE}`); await p.selectOption("#m-pool", tx);
await shot("i1-new-machine");
await p.click("button:has-text('Create at Hetzner Cloud')");
await p.waitForSelector("td >> text=Booting", { timeout: 30_000 });
await p.waitForSelector("td >> text=/Mail server/", { timeout: 90_000 });
await p.click("tr:has-text('Sending 3') >> button:has-text('Log')");
await shot("i2-machine-registered");

// Auto-scaling: a policy for pool tx, measured from the real load.
await p.click("role=tab[name='Auto-scaling']");
await p.click("text=New scaling policy");
await p.fill("#p-name", "App emails EU"); await p.selectOption("#p-pool", tx); await p.fill("#p-pattern", `mta{n}.${ZONE}`);
await p.click("button:has-text('Create policy')");
await p.waitForSelector("article[aria-label='Policy App emails EU']");
await p.click("article[aria-label='Policy App emails EU'] >> text=Measure now");
await p.waitForSelector("[aria-label='Waiting for approval']", { timeout: 20_000 });
await shot("i3-scaling-proposal");
await p.click("[aria-label='Waiting for approval'] >> button:has-text('Approve')");
await p.waitForSelector("td >> text=/^Add mta\\d/", { timeout: 20_000 });
await shot("i4-scaling-approved");

// Self-healing took mta2 out of sending (within a minute of its failed check).
await p.click("role=tab[name='Self-healing']");
for (let i = 0; i < 40 && !(await p.locator("text=Taken out of sending").count()); i++) { await p.waitForTimeout(3000); await p.click("role=tab[name='Auto-scaling']"); await p.click("role=tab[name='Self-healing']"); }
await p.waitForSelector("text=Taken out of sending");
await p.waitForSelector("b.mono:text-is('isolate')");
const paused = (await db.query("SELECT status FROM pool_ips WHERE server_id = $1", [s2])).rows[0].status;
if (paused !== "paused") fail(`mta2's address is ${paused}`);
await shot("i5-self-healing");

// Digital twin.
await p.click("role=tab[name='Digital twin']");
await p.waitForSelector("[aria-label='Today, at the busiest hour']");
await p.check(`label:has-text('mta1.${ZONE}') >> input`);
await p.click("button:has-text('Simulate')");
await p.waitForSelector("[aria-label='With these changes']");
await shot("i6-twin");

await b.close(); stub.close(); await db.end();
if (errs.length) fail(`page errors: ${errs.join(" | ")}`);
console.log("all steps passed");
