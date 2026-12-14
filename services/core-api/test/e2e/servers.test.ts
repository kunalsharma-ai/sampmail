/**
 * Mail server wizard end to end: plan, add, check (real DNS logic over in-memory DNS, real SSH to a private sshd,
 * real commands on the machine), deploy (the API runs the playbook program over that SSH key; here a stand-in
 * program, since the real playbook needs a whole machine: CI's mail-server job runs that one), outside checks of
 * SMTP/IMAP with TLS, failure never marked as deployed, configuration versions and rollback, a changed host key
 * refused, permissions for platform and organisation servers, and the DKIM keys mail servers fetch.
 * The SSH parts need root and /usr/sbin/sshd and are skipped elsewhere.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as tlsServer } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { ServersService } from "../../src/servers/servers.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";
import { canRunSshd, startSshd } from "../sshd.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const dns = new FakeDns();
const dir = mkdtempSync(join(tmpdir(), "sm-servers-"));
chmodSync(dir, 0o755);
let base = "", db: pg.Client, servers: ServersService;
const closers: (() => unknown)[] = [];
const S: Record<string, any> = {};
const TOKEN = "relay-token-0123456789-abcdef";

// The stand-in playbook: prints what it was given and exits with the code in exit-code.
writeFileSync(join(dir, "ansible-playbook"), `#!/bin/sh
echo "PLAY [SampMail mail server] (stand-in)"
for a in "$@"; do case "$a" in @*) echo "vars: $(cat "\${a#@}")";; esac; done
echo "args: $*"
exit $(cat ${dir}/exit-code)
`, { mode: 0o755 });
writeFileSync(join(dir, "exit-code"), "0");
writeFileSync(join(dir, "health"), "#!/bin/sh\necho postfix ok\necho dovecot ok\necho queue 0\nexit $(cat " + dir + "/health-code)\n", { mode: 0o755 });
writeFileSync(join(dir, "health-code"), "0");

before(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=mx1.servers.example"], { stdio: "ignore" });
  const key = readFileSync(join(dir, "k.pem")), cert = readFileSync(join(dir, "c.pem"));
  // What a deployed mail server answers on 25, 587 (STARTTLS), 465 (TLS) and 993 (IMAPS).
  const listen = async (srv: { listen: (port: number, host: string, cb: () => void) => unknown; server?: { address(): unknown }; address?: () => unknown; close: (cb?: () => void) => unknown }) => {
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    closers.push(() => srv.close());
    return ((srv.server ?? srv).address!() as AddressInfo).port;
  };
  const p25 = await listen(new SMTPServer({ key, cert, authOptional: true, logger: false }));
  const p587 = await listen(new SMTPServer({ key, cert, authOptional: true, logger: false }));
  const p465 = await listen(new SMTPServer({ key, cert, secure: true, authOptional: true, logger: false }));
  const p993 = await listen(tlsServer({ key, cert }, (s) => { s.write("* OK [CAPABILITY IMAP4rev1] ready\r\n"); }) as never);
  // Something the "server" can reach as its outgoing port 25 test.
  const out25 = await listen(new SMTPServer({ authOptional: true, logger: false, disabledCommands: ["STARTTLS"] }));

  const ssh = canRunSshd ? await startSshd() : null;
  if (ssh) closers.push(ssh.stop);
  S.ssh = ssh;

  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 6), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: null, bounceDomain: "bounces.mail.example.com", relayInboundToken: TOKEN, allowPrivateWebhooks: true, platformAdmins: ["root@sampmail.example"],
    provisioning: { playbookDir: dir, ansibleBin: join(dir, "ansible-playbook"), db: { host: "db.internal", port: 5432, name: "sampmail_core", user: "sampmail_mail", password: "pw" },
      apiUrl: "http://placeholder", apiNetworks: ["10.0.0.0/24"], tlsMode: "selfsigned", letsencryptEmail: null, monitoringNetworks: [] },
    serverChecks: { port25Hosts: [`127.0.0.1:${out25}`], dnsbl: ["bl.test.example"], healthMinutes: 0, healthCommand: join(dir, "health"),
      probePorts: { 22: ssh?.port ?? 1, 25: p25, 587: p587, 465: p465, 993: p993 } },
  };
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  config.provisioning!.apiUrl = base.replace(/\/v1$/, "");
  servers = app.get(ServersService);
  closers.unshift(() => app.close());

  dns.a.set("mx1.servers.example", ["127.0.0.1"]);
  dns.ptr.set("127.0.0.1", ["mx1.servers.example."]);
});
after(async () => { await servers?.settle(); for (const c of closers) await c(); await db?.end(); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const answers = (over: Record<string, unknown> = {}) => ({
  name: "MX 1", kind: "dedicated", hosting: "Hetzner", region: "Falkenstein", purpose: "mailboxes", users: 50, emailsPerDay: 1000, storageGb: 1, domains: [],
  security: { clamav: false, pop3: false, mtaSts: "enforce", dnsblChecks: true, backupKeepDays: 14 }, hostname: "mx1.servers.example", ipv4: "127.0.0.1",
  sshPort: 22, sshUser: S.ssh?.user ?? "root", ...over,
});
const waitRun = async (path: string, runId: string) => {
  await servers.settle();
  return (await call("GET", `${path}/runs/${runId}`, S.root)).body;
};

test("platform team only, with MFA: plan and add a server", async () => {
  S.root = await reg("root@sampmail.example", "Root");
  S.other = await reg("someone@acme.example", "Someone");
  assert.equal((await call("POST", "/platform/servers/plan", S.other, answers())).status, 403);
  assert.equal((await call("POST", "/platform/servers/plan", S.root, answers())).body.error, "mfa_required");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'root@sampmail.example'");

  const bad = await call("POST", "/platform/servers", S.root, answers({ hostname: "not a host", ipv4: "999.1.1.1" }));
  assert.equal(bad.status, 400); assert.deepEqual(bad.body.fields.map((f: any) => f.field).sort(), ["hostname", "ipv4"]);
  const plan = await call("POST", "/platform/servers/plan", S.root, answers({ purpose: "all", emailsPerDay: 50_000 }));
  assert.equal(plan.status, 200); assert.ok(plan.body.warmup.length > 2); assert.ok(plan.body.dns.some((d: any) => d.type === "PTR"));

  const s = await call("POST", "/platform/servers", S.root, answers());
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal(s.body.status, "draft"); assert.match(s.body.setup.authorizedKey, /^ssh-ed25519 /);
  assert.equal(s.body.ssh_private_enc, undefined, "the private key never leaves the API");
  assert.equal(s.body.can_deploy, false); assert.match(s.body.deploy_blocker, /Run the checks first/);
  S.server = s.body.id;
  assert.equal((await call("POST", "/platform/servers", S.root, answers())).body.error, "hostname_taken");
  assert.equal((await call("POST", `/platform/servers/${S.server}/deploy`, S.root)).body.error, "not_ready", "can't deploy before the checks pass");
});

test("checks fail honestly when SSH isn't set up, DNS is wrong or the address is blocklisted", async () => {
  dns.ptr.set("127.0.0.1", ["static.provider.example"]);
  dns.a.set("1.0.0.127.bl.test.example", ["127.0.0.2"]);
  if (!S.ssh) dns.a.set("mx1.servers.example", ["127.0.0.1"]);
  const run = (await call("POST", `/platform/servers/${S.server}/validate`, S.root)).body;
  const r = await waitRun(`/platform/servers/${S.server}`, run.id);
  assert.equal(r.status, "failed");
  const by = Object.fromEntries(r.checks.map((c: any) => [c.id, c]));
  assert.equal(by.dns_a.status, "pass");
  assert.equal(by.ptr.status, "fail"); assert.match(by.ptr.fix, /reverse DNS \(PTR\) of 127\.0\.0\.1 to mx1\.servers\.example/);
  assert.equal(by["dnsbl_bl.test.example"].status, "fail");
  assert.equal(by.ssh.status, "fail", "our key isn't authorised yet (or no SSH server here)");
  assert.match(r.log, /FAIL Reverse DNS/);
  assert.equal((await call("GET", `/platform/servers/${S.server}`, S.root)).body.status, "invalid");
  dns.ptr.set("127.0.0.1", ["mx1.servers.example."]);
  dns.a.delete("1.0.0.127.bl.test.example");
});

test("checks pass on a real machine over SSH, then the deploy runs the playbook and checks the server from outside", { skip: !canRunSshd && "needs root and /usr/sbin/sshd" }, async () => {
  const s = (await call("GET", `/platform/servers/${S.server}`, S.root)).body;
  S.ssh.authorize(s.setup.authorizedKey);
  let r = await waitRun(`/platform/servers/${S.server}`, (await call("POST", `/platform/servers/${S.server}/validate`, S.root)).body.id);
  const by = Object.fromEntries(r.checks.map((c: any) => [c.id, c]));
  for (const id of ["dns_a", "ptr", "ssh", "sudo", "os", "ip", "resources", "outbound25", "api", "port25_free"]) assert.notEqual(by[id]?.status, "fail", `${id}: ${by[id]?.message}`);
  assert.equal(r.status, "succeeded", r.log);
  assert.match(by.ssh.message, /SHA256:/);
  let v = (await call("GET", `/platform/servers/${S.server}`, S.root)).body;
  assert.equal(v.status, "validated"); assert.ok(v.ssh_host_fingerprint); assert.equal(v.can_deploy, true);

  // A failing playbook: never deployed.
  writeFileSync(join(dir, "exit-code"), "2");
  r = await waitRun(`/platform/servers/${S.server}`, (await call("POST", `/platform/servers/${S.server}/deploy`, S.root)).body.id);
  assert.equal(r.status, "failed"); assert.match(r.log, /PLAY \[SampMail mail server\]/); assert.match(r.log, /NOT deployed/);
  assert.equal((await call("GET", `/platform/servers/${S.server}`, S.root)).body.status, "failed");

  // A working playbook: the API passes the right settings, then checks 25/587/465/993 and the services.
  writeFileSync(join(dir, "exit-code"), "0");
  const started = await call("POST", `/platform/servers/${S.server}/deploy`, S.root);
  assert.equal(started.status, 202);
  assert.equal((await call("POST", `/platform/servers/${S.server}/deploy`, S.root)).status, 409, "one deploy at a time");
  r = await waitRun(`/platform/servers/${S.server}`, started.body.id);
  assert.equal(r.status, "succeeded", r.log);
  const vars = JSON.parse(/vars: (.*)/.exec(r.log)![1]);
  assert.equal(vars.sampmail_hostname, "mx1.servers.example"); assert.equal(vars.sampmail_relay_token, TOKEN); assert.equal(vars.tls_mode, "selfsigned");
  assert.equal(vars.clamav_enabled, false); assert.equal(vars.sampmail_config_version, "1"); assert.deepEqual(vars.sampmail_api_networks, ["10.0.0.0/24"]);
  assert.match(r.log, /--private-key/); assert.match(r.log, /is deployed and answering/);
  for (const id of ["smtp25", "submission", "submissions", "imaps", "services"]) assert.equal(r.checks.find((c: any) => c.id === id)?.status, "pass", id);
  v = (await call("GET", `/platform/servers/${S.server}`, S.root)).body;
  assert.equal(v.status, "deployed"); assert.equal(v.deployed_version, 1);

  // Health: a stopped service makes the server degraded; back to deployed when it's up.
  writeFileSync(join(dir, "health-code"), "1");
  r = await waitRun(`/platform/servers/${S.server}`, (await call("POST", `/platform/servers/${S.server}/health`, S.root)).body.id);
  assert.equal(r.status, "failed"); assert.equal((await call("GET", `/platform/servers/${S.server}`, S.root)).body.status, "degraded");
  writeFileSync(join(dir, "health-code"), "0");
  await waitRun(`/platform/servers/${S.server}`, (await call("POST", `/platform/servers/${S.server}/health`, S.root)).body.id);
  assert.equal((await call("GET", `/platform/servers/${S.server}`, S.root)).body.status, "deployed");

  // A change makes version 2; deploying it, then rolling back to 1.
  v = (await call("PUT", `/platform/servers/${S.server}`, S.root, { security: { clamav: true }, users: 400 })).body;
  assert.equal(v.config_version, 2); assert.deepEqual(v.versions.map((x: any) => x.version), [2, 1]);
  r = await waitRun(`/platform/servers/${S.server}`, (await call("POST", `/platform/servers/${S.server}/deploy`, S.root)).body.id);
  assert.equal(JSON.parse(/vars: (.*)/.exec(r.log)![1]).clamav_enabled, true);
  assert.equal((await call("GET", `/platform/servers/${S.server}`, S.root)).body.deployed_version, 2);
  r = await waitRun(`/platform/servers/${S.server}`, (await call("POST", `/platform/servers/${S.server}/rollback/1`, S.root)).body.id);
  assert.equal(r.status, "succeeded"); assert.equal(JSON.parse(/vars: (.*)/.exec(r.log)![1]).clamav_enabled, false);
  assert.equal((await call("GET", `/platform/servers/${S.server}`, S.root)).body.deployed_version, 1);
});

test("a different machine answering at the address is refused", { skip: !canRunSshd && "needs root and /usr/sbin/sshd" }, async () => {
  await db.query("UPDATE mail_servers SET ssh_host_key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' WHERE id = $1", [S.server]);
  const r = await waitRun(`/platform/servers/${S.server}`, (await call("POST", `/platform/servers/${S.server}/validate`, S.root)).body.id);
  assert.equal(r.status, "failed");
  assert.match(r.checks.find((c: any) => c.id === "ssh").message, /identity changed/);
  assert.equal((await call("GET", `/platform/servers/${S.server}`, S.root)).body.status, "deployed", "a failed re-check doesn't undo a deploy");
});

test("organisations' own servers: Infrastructure Admins only, their own domains, their own list", async () => {
  const owner = await reg("owner@acme.example", "Owner");
  const org = (await call("POST", "/orgs", owner, { name: "Acme" })).body.id;
  const d = (await call("POST", `/orgs/${org}/domains`, owner, { name: "acme.example" })).body;
  void d;
  const infra = await reg("infra@acme.example", "Infra");
  await call("POST", `/orgs/${org}/members`, owner, { email: "infra@acme.example", role: "infrastructure_admin" });
  await call("POST", `/orgs/${org}/members`, owner, { email: "someone@acme.example", role: "campaign_manager" });
  assert.equal((await call("POST", `/orgs/${org}/servers`, S.other, answers({ hostname: "mail.acme.example" }))).status, 403);
  const wrong = await call("POST", `/orgs/${org}/servers`, infra, answers({ hostname: "mail.acme.example", domains: ["notmine.example"] }));
  assert.equal(wrong.body.error, "unknown_domain");
  const s = await call("POST", `/orgs/${org}/servers`, infra, answers({ hostname: "mail.acme.example", kind: "customer_vps", domains: ["acme.example"] }));
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal((await call("GET", `/orgs/${org}/servers`, infra)).body.length, 1);
  assert.equal((await call("GET", "/platform/servers", S.root)).body.length, 1, "platform and organisation servers are separate lists");
  assert.equal((await call("GET", `/platform/servers/${s.body.id}`, S.root)).status, 404);
  // Scopes can name a server.
  const members = (await call("GET", `/orgs/${org}/members`, owner)).body;
  const infraId = members.find((m: any) => m.email === "infra@acme.example").id;
  const sc = await call("PUT", `/orgs/${org}/members/${infraId}/scopes`, owner, { scopes: [{ type: "server", id: s.body.id }] });
  assert.deepEqual(sc.body, [{ type: "server", id: s.body.id, name: "MX 1" }]);
  const audit = (await call("GET", `/orgs/${org}/audit`, owner)).body.map((e: any) => e.action);
  assert.ok(audit.includes("server.created"));
});

test("mail servers fetch DKIM keys with the relay token, and learn their own outgoing address", async () => {
  assert.equal((await call("GET", "/relay/dkim-keys")).status, 401);
  assert.equal((await call("GET", "/relay/dkim-keys", "wrong-token-wrong-token-wrong")).status, 401);
  await db.query("UPDATE domains SET verified_at = now() WHERE name = 'acme.example'");
  const k = await call("GET", "/relay/dkim-keys", TOKEN);
  assert.equal(k.status, 200);
  assert.equal(k.body.keys.length, 1); assert.equal(k.body.keys[0].domain, "acme.example"); assert.match(k.body.keys[0].privateKey, /BEGIN PRIVATE KEY/);
  assert.deepEqual((await call("GET", "/servers/whoami")).body, { ip: "127.0.0.1" });
});

test("hosting providers: the platform team defines each provider's inputs, and the wizard asks for and checks them", async () => {
  // Everyone who is signed in sees the active catalogue (the wizard needs it); the starting catalogue is there.
  const cat = await call("GET", "/hosting-providers", S.other);
  assert.equal(cat.status, 200);
  const hetzner = cat.body.find((p: any) => p.slug === "hetzner");
  assert.ok(hetzner.regions.some((r: any) => r.label === "Falkenstein"));
  assert.deepEqual(hetzner.fields.filter((f: any) => ["region", "additional_ipv4", "ptr", "mx"].includes(f.key)).map((f: any) => f.key), ["region", "additional_ipv4", "ptr", "mx"]);

  const def = (over: Record<string, unknown> = {}) => ({
    slug: "test-cloud", name: "Test Cloud", port25: "on_request", ptrHelp: "Panel → Network → Reverse DNS.", notes: "Ask support to open port 25.",
    regions: [{ code: "bom1", label: "Mumbai" }, { code: "del1", label: "Delhi" }],
    fields: [
      { key: "region", label: "Region", type: "select", required: true },
      { key: "additional_ipv4", label: "Floating IPs", type: "ipv4_list" },
      { key: "ptr", label: "Reverse DNS name", type: "hostname", required: true },
      { key: "mx", label: "MX host", type: "hostname" },
      { key: "project", label: "Project", type: "text", required: true },
      { key: "tier", label: "Network tier", type: "select", options: ["standard", "premium"] },
    ], ...over,
  });
  assert.equal((await call("POST", "/platform/hosting-providers", S.other, def())).status, 403, "only the platform team");
  const wrong = await call("POST", "/platform/hosting-providers", S.root, def({
    regions: [], fields: [{ key: "region", label: "Region", type: "select" }, { key: "ptr", label: "PTR", type: "text" }, { key: "x", label: "Dup", type: "text" }, { key: "tier", label: "Tier", type: "select" }, { key: "tier", label: "Tier 2", type: "text" }],
  }));
  assert.equal(wrong.status, 400);
  for (const k of ["regions", "fields.1.type", "fields.3.options", "fields.4.key"]) assert.ok(wrong.body.fields.some((f: any) => f.field === k), `problem reported for ${k}`);
  const made = await call("POST", "/platform/hosting-providers", S.root, def());
  assert.equal(made.status, 201, JSON.stringify(made.body));
  S.provider = made.body.id;
  assert.equal((await call("POST", "/platform/hosting-providers", S.root, def())).body.error, "slug_taken");

  // The wizard: every missing or wrong input is reported against its own box.
  const ask = (inputs: Record<string, unknown>, over: Record<string, unknown> = {}) => answers({ hosting: "", region: "", providerId: S.provider, providerInputs: inputs, hostname: "mx2.servers.example", ...over });
  const missing = await call("POST", "/platform/servers/plan", S.root, ask({ region: "lon1", additional_ipv4: "127.0.0.1, nope", tier: "gold", colour: "blue" }));
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body.fields.map((f: any) => f.field).sort(),
    ["providerInputs.additional_ipv4", "providerInputs.colour", "providerInputs.project", "providerInputs.ptr", "providerInputs.region", "providerInputs.tier"]);
  assert.equal((await call("POST", "/platform/servers/plan", S.root, answers({ hosting: "", hostname: "mx2.servers.example" }))).body.fields[0].field, "hosting", "without a provider, its name is needed");

  const good = { region: "bom1", additional_ipv4: "127.0.0.9", ptr: "mail.servers.example", mx: "in.servers.example", project: "panel-mail", tier: "premium" };
  const plan = await call("POST", "/platform/servers/plan", S.root, ask(good));
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const rows = plan.body.dns.map((d: any) => `${d.type} ${d.host} ${d.value}`);
  for (const r of ["PTR 127.0.0.1 mail.servers.example", "PTR 127.0.0.9 mail.servers.example", "A mail.servers.example 127.0.0.1", "A in.servers.example 127.0.0.1"]) assert.ok(rows.includes(r), `${r} in ${rows.join(" | ")}`);
  assert.match(plan.body.dns.find((d: any) => d.type === "PTR").where, /Test Cloud: Panel → Network → Reverse DNS/);
  assert.ok(plan.body.notes.some((n: string) => /Test Cloud opens outgoing port 25 only on request/.test(n)));

  const s = await call("POST", "/platform/servers", S.root, ask(good));
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal(s.body.hosting, "Test Cloud"); assert.equal(s.body.region, "Mumbai (bom1)");
  assert.deepEqual(s.body.extra_ipv4, ["127.0.0.9"]); assert.equal(s.body.ptr_host, "mail.servers.example"); assert.equal(s.body.mx_host, "in.servers.example");
  assert.deepEqual(s.body.provider_inputs, { project: "panel-mail", tier: "premium", region: "bom1" });

  // The checks look at the extra address and both names too.
  dns.a.set("mx2.servers.example", ["127.0.0.1"]);
  dns.a.set("in.servers.example", ["127.0.0.1"]);
  dns.ptr.set("127.0.0.1", ["mail.servers.example."]);
  const run = (await call("POST", `/platform/servers/${s.body.id}/validate`, S.root)).body;
  const r = await waitRun(`/platform/servers/${s.body.id}`, run.id);
  const by = Object.fromEntries(r.checks.map((c: any) => [c.id, c]));
  assert.equal(by.ptr.status, "pass", "127.0.0.1 points back to the reverse DNS name");
  assert.equal(by.ptr_forward.status, "fail"); assert.match(by.ptr_forward.fix, /mail\.servers\.example → 127\.0\.0\.1/);
  assert.equal(by["ptr_127.0.0.9"].status, "fail"); assert.match(by["ptr_127.0.0.9"].fix, /127\.0\.0\.9 to mail\.servers\.example/);
  assert.equal(by.mx_host.status, "pass");
  assert.equal(by["dnsbl_bl.test.example_127.0.0.9"].status, "pass");
  dns.ptr.set("127.0.0.1", ["mx1.servers.example."]);

  // Providers in use can't be deleted, only switched off; switched-off ones can't be chosen.
  const list = (await call("GET", "/platform/hosting-providers", S.root)).body;
  assert.equal(list.find((p: any) => p.id === S.provider).servers, 1);
  assert.equal((await call("DELETE", `/platform/hosting-providers/${S.provider}`, S.root)).body.error, "in_use");
  assert.equal((await call("PUT", `/platform/hosting-providers/${S.provider}`, S.root, def({ active: false }))).status, 200);
  assert.ok(!(await call("GET", "/hosting-providers", S.other)).body.some((p: any) => p.id === S.provider));
  assert.equal((await call("POST", "/platform/servers/plan", S.root, ask(good, { hostname: "mx3.servers.example" }))).body.fields[0].field, "providerId");
  const spare = await call("POST", "/platform/hosting-providers", S.root, def({ slug: "spare", name: "Spare" }));
  assert.equal((await call("DELETE", `/platform/hosting-providers/${spare.body.id}`, S.root)).status, 200);
  const audit = (await db.query("SELECT action FROM audit_events WHERE action LIKE 'platform.provider_%' ORDER BY id")).rows.map((x) => x.action);
  assert.deepEqual(audit, ["platform.provider_created", "platform.provider_changed", "platform.provider_created", "platform.provider_deleted"]);
});
