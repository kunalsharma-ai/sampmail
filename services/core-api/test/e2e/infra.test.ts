/**
 * Infrastructure end to end: cloud accounts checked against a provider API (a stand-in speaking Hetzner Cloud's API,
 * since the sandbox can't buy machines), a machine created there with cloud-init carrying SampMail's key, registered as
 * a mail server with reverse DNS set; auto-scaling proposing, approving and adding machines for a pool; self-healing
 * restarting a stopped service over real SSH (a private sshd whose PATH has a stand-in systemctl), and isolating and
 * restoring an unreachable server; the digital twin and its what-if scenarios. The SSH part needs root and sshd.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { ServersService } from "../../src/servers/servers.js";
import { CloudsService } from "../../src/infra/clouds.js";
import { HealingService } from "../../src/infra/healing.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { canRunSshd, startSshd } from "../sshd.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const TOKEN = "hcloud-test-token-0123456789";
const dir = mkdtempSync(join(tmpdir(), "sm-infra-"));
chmodSync(dir, 0o755);
let base = "", db: pg.Client, app: Awaited<ReturnType<typeof createApp>>;
const closers: (() => unknown)[] = [];
const S: Record<string, any> = {};

// The stand-in provider: Hetzner Cloud's API shape, every machine at 127.0.0.1, running on the second look.
const hz = { servers: new Map<number, any>(), ptr: [] as any[], deleted: [] as number[], next: 100, calls: [] as string[] };
const body = (req: IncomingMessage) => new Promise<any>((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b ? JSON.parse(b) : null)); });

// What the server's health script and systemctl do, kept in files so the test can break and fix things.
writeFileSync(join(dir, "health"), `#!/bin/sh
rc=0
for s in postfix dovecot; do if [ -e ${dir}/$s-down ]; then echo "$s down"; rc=1; else echo "$s ok"; fi; done
echo "queue 0"
echo "disk_free_pct 60"
exit $rc
`, { mode: 0o755 });
writeFileSync(join(dir, "systemctl"), `#!/bin/sh
echo "systemctl $*" >> ${dir}/systemctl.log
[ "$1" = restart ] && rm -f ${dir}/$2-down
exit 0
`, { mode: 0o755 });

before(async () => {
  const api = createServer(async (req, res) => {
    const send = (code: number, data: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
    hz.calls.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: "unauthorized", message: "unable to authenticate" } });
    const b = await body(req);
    const m = /^\/servers\/(\d+)(\/actions\/change_dns_ptr)?$/.exec(req.url ?? "");
    if (req.method === "GET" && req.url === "/locations") return send(200, { locations: [{ name: "fsn1" }, { name: "nbg1" }] });
    if (req.method === "POST" && req.url === "/servers") {
      const id = hz.next++;
      hz.servers.set(id, { id, name: b.name, user_data: b.user_data, server_type: b.server_type, location: b.location, looks: 0 });
      return send(201, { server: { id, status: "initializing", public_net: { ipv4: null, ipv6: null } } });
    }
    if (m && req.method === "GET") {
      const s = hz.servers.get(Number(m[1]));
      if (!s) return send(404, { error: { code: "not_found", message: "not found" } });
      s.looks++;
      return send(200, { server: { id: s.id, status: s.looks > 1 ? "running" : "starting", public_net: s.looks > 1 ? { ipv4: { ip: "127.0.0.1" }, ipv6: { ip: "2001:db8:1::/64" } } : { ipv4: null, ipv6: null } } });
    }
    if (m?.[2] && req.method === "POST") { hz.ptr.push({ id: Number(m[1]), ...b }); return send(201, { action: { status: "running" } }); }
    if (m && req.method === "DELETE") { hz.deleted.push(Number(m[1])); hz.servers.delete(Number(m[1])); return send(200, { action: { status: "running" } }); }
    send(404, { error: { code: "not_found", message: "no such route" } });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  closers.push(() => api.close());
  S.apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

  // sshd whose sessions find the stand-in systemctl first.
  const ssh = canRunSshd ? await startSshd([`SetEnv PATH=${dir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`]) : null;
  if (ssh) closers.push(ssh.stop);
  S.ssh = ssh;

  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 7), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: "bounces.mail.example.com", relayInboundToken: "relay-token-0123456789-abcdef", allowPrivateWebhooks: true, platformAdmins: ["root@sampmail.example"],
    provisioning: { playbookDir: dir, ansibleBin: "/bin/false", db: { host: "db.internal", port: 5432, name: "sampmail_core", user: "sampmail_mail", password: "pw" },
      apiUrl: "http://placeholder", apiNetworks: ["10.0.0.0/24"], tlsMode: "selfsigned", letsencryptEmail: null, monitoringNetworks: [] },
    // Mail ports point at nothing listening except where a test says; SSH goes to the private sshd.
    serverChecks: { port25Hosts: [], dnsbl: [], healthMinutes: 0, healthCommand: join(dir, "health"), probePorts: { 22: ssh?.port ?? 1, 25: 1, 587: 1, 465: 1, 993: 1 } },
  };
  app = await createApp(config, new FakeDns());
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  closers.unshift(() => app.close());
});
after(async () => { await app?.get(ServersService).settle(); for (const c of closers) await c(); await db?.end(); rmSync(dir, { recursive: true, force: true }); });

async function call(method: string, path: string, token?: string, b?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const reg = async (email: string) => (await call("POST", "/auth/register", undefined, { email, name: email.split("@")[0], password: "a long enough passphrase" })).body.token as string;

test("cloud accounts: platform team only, token checked with the provider, never returned", async () => {
  S.root = await reg("root@sampmail.example");
  S.other = await reg("someone@acme.example");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'root@sampmail.example'");
  assert.equal((await call("GET", "/platform/infra/clouds", S.other)).status, 403);

  const wrong = await call("POST", "/platform/infra/clouds", S.root, { name: "Hetzner EU", provider: "hetzner", token: "wrong-token-123456", apiUrl: S.apiUrl });
  assert.equal(wrong.status, 400); assert.match(wrong.body.message, /refused the API token/);
  const badRegion = await call("POST", "/platform/infra/clouds", S.root, { name: "Hetzner EU", provider: "hetzner", token: TOKEN, apiUrl: S.apiUrl, region: "mars1" });
  assert.match(badRegion.body.message, /no region “mars1”.*fsn1, nbg1/);
  const outside = await call("POST", "/platform/infra/clouds", S.root, { name: "X", provider: "hetzner", token: TOKEN, apiUrl: "http://10.1.2.3/v1" });
  assert.equal(outside.status, 400, "plain HTTP only to this machine");

  const a = await call("POST", "/platform/infra/clouds", S.root, { name: "Hetzner EU", provider: "hetzner", token: TOKEN, apiUrl: S.apiUrl });
  assert.equal(a.status, 201, JSON.stringify(a.body)); assert.deepEqual(a.body.regions, ["fsn1", "nbg1"]);
  S.account = a.body.id;
  const list = (await call("GET", "/platform/infra/clouds", S.root)).body;
  assert.equal(list.accounts[0].default_size, "cx32");
  assert.match(list.accounts[0].port25Note, /Hetzner blocks outgoing port 25/);
  assert.ok(!JSON.stringify(list).includes(TOKEN));
  assert.equal(list.providers.length, 3);
});

test("a machine is created with SampMail's key, registered as a mail server with reverse DNS set, and removed", async () => {
  const pool = await db.query("INSERT INTO ip_pools (name, purpose) VALUES ('tx', 'transactional') RETURNING id");
  S.pool = pool.rows[0].id;
  const r = await call("POST", "/platform/infra/machines", S.root, { accountId: S.account, name: "Send 1", hostname: "send1.infra.example", purpose: "transactional", emailsPerDay: 24_000, poolId: S.pool });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  S.machine = r.body.id;
  const made = [...hz.servers.values()][0];
  assert.equal(made.name, "send1.infra.example"); assert.equal(made.location, "fsn1"); assert.equal(made.server_type, "cx32");
  assert.match(made.user_data, /^#cloud-config[\s\S]*ssh_authorized_keys:\n\s+- ssh-ed25519 /);
  assert.equal((await call("POST", "/platform/infra/machines", S.root, { accountId: S.account, name: "Dup", hostname: "send1.infra.example", purpose: "transactional", emailsPerDay: 1000 })).body.error, "hostname_taken");

  const clouds = app.get(CloudsService);
  await clouds.advance(); // first look: still starting
  let m = (await call("GET", "/platform/infra/machines", S.root)).body.find((x: any) => x.id === S.machine);
  assert.equal(m.status, "booting");
  await clouds.advance();
  m = (await call("GET", "/platform/infra/machines", S.root)).body.find((x: any) => x.id === S.machine);
  assert.equal(m.status, "registered", m.log); assert.equal(m.ipv4, "127.0.0.1"); assert.equal(m.ipv6, "2001:db8:1::1");
  assert.deepEqual(hz.ptr.map((p) => [p.ip, p.dns_ptr]), [["127.0.0.1", "send1.infra.example"], ["2001:db8:1::1", "send1.infra.example"]]);
  const s = (await call("GET", `/platform/servers/${m.server_id}`, S.root)).body;
  assert.equal(s.hostname, "send1.infra.example"); assert.equal(s.status, "draft"); assert.equal(s.sizing.emailsPerDay, 24_000);
  assert.equal(s.setup.authorizedKey.trim(), made.user_data.match(/- (ssh-ed25519 .+)/)[1].trim(), "the server keeps the key the machine was made with");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM pool_ips WHERE server_id = $1 AND pool_id = $2", [m.server_id, S.pool])).rows[0].n, 1);
  S.server = m.server_id;
  S.publicKey = s.setup.authorizedKey;
});

test("auto-scaling: proposes in recommend mode, adds a machine when approved, never past the maximum", async () => {
  const bad = await call("POST", "/platform/infra/scaling", S.root, { name: "TX", purpose: "transactional", poolId: S.pool, accountId: S.account, hostnamePattern: "send.infra.example", emailsPerDay: 24_000, maxServers: 3 });
  assert.equal(bad.status, 400);
  const p = await call("POST", "/platform/infra/scaling", S.root, { name: "TX", purpose: "transactional", poolId: S.pool, accountId: S.account, hostnamePattern: "tx{n}.infra.example", emailsPerDay: 24_000, minServers: 1, maxServers: 2 });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  S.policy = p.body.id;
  // No deployed server in the pool yet (send1 is a draft): below the minimum.
  const e = (await call("POST", `/platform/infra/scaling/${S.policy}/evaluate`, S.root)).body;
  assert.equal(e.decision.direction, "up"); assert.match(e.decision.reason, /below the minimum of 1/);
  const list = (await call("GET", "/platform/infra/scaling", S.root)).body;
  const action = list.actions[0];
  assert.equal(action.status, "proposed");
  assert.equal(hz.servers.size, 1, "nothing bought before a person approves");
  // Asking again while one waits for approval doesn't stack up proposals.
  assert.equal((await call("POST", `/platform/infra/scaling/${S.policy}/evaluate`, S.root)).body.decision.direction, null);

  const ok = await call("POST", `/platform/infra/scaling-actions/${action.id}`, S.root, { approve: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(hz.servers.size, 2);
  const made = [...hz.servers.values()][1];
  assert.equal(made.name, "tx1.infra.example");
  const after = (await call("GET", "/platform/infra/scaling", S.root)).body.actions.find((x: any) => x.id === action.id);
  assert.equal(after.status, "running"); assert.equal(after.machine, "tx1.infra.example");
  // A machine on its way counts: no second one.
  const again = (await call("POST", `/platform/infra/scaling/${S.policy}/evaluate`, S.root)).body;
  assert.equal(again.decision.direction, null);
  assert.equal((await db.query("SELECT auto_deploy, policy_id FROM cloud_machines WHERE hostname = 'tx1.infra.example'")).rows[0].auto_deploy, true);
  // Audit trail.
  const actions = (await db.query("SELECT action FROM audit_events WHERE action LIKE 'scaling.%' OR action LIKE 'cloud.%' ORDER BY id")).rows.map((r) => r.action);
  for (const a of ["cloud.account_added", "cloud.machine_created", "scaling.policy_created", "scaling.proposed_up"]) assert.ok(actions.includes(a), a);
});

test("self-healing restarts a stopped service over SSH and records that it worked", { skip: !canRunSshd && "needs root and /usr/sbin/sshd" }, async () => {
  S.ssh.authorize(S.publicKey);
  const hostKey = readFileSync(join(dirname(S.ssh.keysFile), "host_ed25519.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ");
  await db.query("UPDATE mail_servers SET status = 'deployed', deployed_version = 1, ssh_host_key = $2, ssh_user = $3, deployed_at = now() WHERE id = $1", [S.server, hostKey, S.ssh.user]);
  writeFileSync(join(dir, "dovecot-down"), "");
  const servers = app.get(ServersService), healing = app.get(HealingService);
  const run = await servers.health(null, { orgId: null }, S.server);
  await servers.waitFor(run.id);
  const done = await healing.healServer(S.server);
  assert.deepEqual(done, [{ action: "restart dovecot", outcome: "done" }]);
  assert.match(readFileSync(join(dir, "systemctl.log"), "utf8"), /systemctl restart dovecot/);
  assert.ok(!existsSync(join(dir, "dovecot-down")));
  // It looked at that check: nothing more to do until a new one.
  assert.deepEqual(await healing.healServer(S.server), []);
  const h = (await call("GET", "/platform/infra/healing", S.root)).body;
  const a = h.actions.find((x: any) => x.action === "restart dovecot");
  assert.equal(a.outcome, "done"); assert.match(a.problem, /dovecot is not running/); assert.match(a.output, /\$ systemctl restart dovecot/);
  assert.equal((await call("PATCH", `/platform/infra/healing/${S.server}`, S.other, { autoHeal: false })).status, 403);
});

test("self-healing takes an unreachable server out of sending and puts it back when it answers", async () => {
  await db.query("UPDATE mail_servers SET status = 'degraded' WHERE id = $1", [S.server]);
  await db.query("UPDATE pool_ips SET deployed_at = now() WHERE server_id = $1", [S.server]);
  const healing = app.get(HealingService);
  const fail = (id: string) => ({ id, title: id, status: "fail", message: "connection refused" });
  const unreachable = [fail("smtp25"), fail("submission"), fail("submissions"), fail("imaps"), { ...fail("services"), data: { reached: false, down: [] } }];
  await db.query("UPDATE mail_servers SET last_health = $2, last_health_at = now() WHERE id = $1", [S.server, JSON.stringify(unreachable)]);
  assert.deepEqual(await healing.healServer(S.server), [{ action: "isolate", outcome: "isolated" }]);
  assert.deepEqual((await db.query("SELECT status, paused_by_healing FROM pool_ips WHERE server_id = $1", [S.server])).rows, [{ status: "paused", paused_by_healing: true }]);
  assert.ok((await db.query("SELECT 1 FROM relay_health WHERE target = $1 AND down_until > now()", [S.server])).rowCount);

  // Still unreachable on the next check: a person is told, once.
  await db.query("UPDATE mail_servers SET last_health_at = now() + interval '1 second' WHERE id = $1", [S.server]);
  assert.deepEqual(await healing.healServer(S.server), [{ action: "escalate: unreachable", outcome: "escalated" }]);
  await db.query("UPDATE mail_servers SET last_health_at = now() + interval '2 seconds' WHERE id = $1", [S.server]);
  assert.deepEqual(await healing.healServer(S.server), []);

  const pass = (id: string) => ({ id, title: id, status: "pass", message: "ok" });
  const back = [pass("smtp25"), pass("submission"), pass("submissions"), pass("imaps"), { ...pass("services"), data: { reached: true, down: [], queue: 0, diskFreePct: 60 } }];
  await db.query("UPDATE mail_servers SET last_health = $2, last_health_at = now() + interval '3 seconds' WHERE id = $1", [S.server, JSON.stringify(back)]);
  assert.deepEqual(await healing.healServer(S.server), [{ action: "restore", outcome: "restored" }]);
  assert.deepEqual((await db.query("SELECT status, paused_by_healing FROM pool_ips WHERE server_id = $1", [S.server])).rows, [{ status: "active", paused_by_healing: false }]);
  assert.ok(!(await db.query("SELECT 1 FROM relay_health WHERE target = $1 AND down_until > now()", [S.server])).rowCount);
  // Turned off: its checks are left alone.
  assert.equal((await call("PATCH", `/platform/infra/healing/${S.server}`, S.root, { autoHeal: false })).status, 200);
  assert.equal((await call("GET", "/platform/infra/healing", S.root)).body.servers.find((s: any) => s.id === S.server).auto_heal, false);
});

test("digital twin: the platform's lanes from real records, and what-if scenarios", async () => {
  await db.query("UPDATE mail_servers SET status = 'deployed' WHERE id = $1", [S.server]);
  // 600 mails through the tx pool in one hour yesterday.
  const org = (await db.query("INSERT INTO organisations (name, slug) VALUES ('Acme', 'acme') RETURNING id")).rows[0].id;
  const dom = (await db.query("INSERT INTO domains (org_id, name, verification_token, dkim_selector, dkim_public_key, dkim_private_enc) VALUES ($1, 'acme.example', 't', 's', 'k', 'x') RETURNING id", [org])).rows[0].id;
  const mod = (await db.query("INSERT INTO mail_modules (org_id, slug, name, from_email, from_name, domain_id, hourly_limit, daily_limit) VALUES ($1, 'app', 'App', 'a@acme.example', 'Acme', $2, 1000, 10000) RETURNING id", [org, dom])).rows[0].id;
  await db.query(`INSERT INTO messages (org_id, module_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, pool, relayed_via, created_at)
                  SELECT $1, $3, 'otp', 'x' || g || '@example.com', 's', '<p>s</p>', 's', 'k' || g, 'accepted', 'tx', $2, date_trunc('hour', now() - interval '1 day') FROM generate_series(1, 600) g`, [org, S.server, mod]).catch(async (e) => {
    throw new Error(`seed messages: ${(e as Error).message}`);
  });
  const t = (await call("GET", "/platform/infra/twin", S.root)).body;
  const tx = t.now.lanes.find((l: any) => l.name === "tx");
  assert.equal(tx.capacityPerHour, 500); assert.equal(tx.demandPerHour, 600); assert.equal(tx.status, "over");
  assert.ok(t.now.recommendations.some((r: string) => r.startsWith("tx:")));
  assert.equal(t.weakPoints[0].hostname, "send1.infra.example");
  const sim = (await call("POST", "/platform/infra/twin/simulate", S.root, { addServers: [{ pool: "tx", emailsPerDay: 24_000 }] })).body;
  assert.equal(sim.after.lanes.find((l: any) => l.name === "tx").status, "ok");
  const down = (await call("POST", "/platform/infra/twin/simulate", S.root, { serversDown: [S.server] })).body;
  assert.equal(down.after.lanes.find((l: any) => l.name === "tx").status, "fallback");
  assert.equal((await call("POST", "/platform/infra/twin/simulate", S.other, {})).status, 403);
});

test("removing a machine deletes it at the provider and the server from SampMail", async () => {
  const r = await call("DELETE", `/platform/infra/machines/${S.machine}`, S.root);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(hz.deleted, [100]);
  assert.equal((await call("GET", `/platform/servers/${S.server}`, S.root)).status, 404);
  assert.equal((await call("DELETE", `/platform/infra/clouds/${S.account}`, S.root)).status, 409, "a policy and a machine still use it");
});
