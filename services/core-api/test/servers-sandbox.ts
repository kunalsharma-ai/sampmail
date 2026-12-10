/**
 * For the web app's browser test of the server wizard (apps/cloud-web/e2e/live-servers.mjs), not for production:
 * runs the API from the usual environment (DATABASE_URL, SAMPMAIL_SECRET_KEY, CORS_ORIGINS, PORT…) with
 *  - in-memory DNS where mx1.servers.example is 127.0.0.1 with matching reverse DNS,
 *  - a private sshd on 127.0.0.1 standing in for the new server (needs root), so the checks and deploy really
 *    connect over SSH with the key the wizard made,
 *  - local SMTP/IMAPS listeners standing in for the deployed Postfix and Dovecot,
 *  - a stand-in playbook program that prints Ansible-like progress, because the real playbook needs a whole
 *    machine (CI's mail-server job runs that one).
 * Prints one JSON line with the authorized_keys file the browser test appends the wizard's key to.
 *   node dist/test/servers-sandbox.js
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as tlsServer } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { SMTPServer } from "smtp-server";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { migrate } from "../src/db/migrate.js";
import { FakeDns } from "./fake-dns.js";
import { startSshd } from "./sshd.js";

const dir = mkdtempSync(join(tmpdir(), "sm-sandbox-"));
chmodSync(dir, 0o755);
writeFileSync(join(dir, "ansible-playbook"), `#!/bin/sh
echo "[stand-in playbook for the browser test; CI runs the real one]"
for t in "Check the required settings" "base : Packages" "tls : Self-signed certificate" "rspamd : Rspamd settings" "postfix : Lookups in SampMail's database (read-only views)" "postfix : main.cf and master.cf" "dovecot : SQL users" "sampmail_hooks : First DKIM sync now" "monitoring : Exporters" "backup : Backup timer"; do
  echo ""; echo "TASK [$t] ****"; sleep 0.4; echo "ok: [server]"
done
echo ""; echo "PLAY RECAP ****"; echo "server : ok=10 changed=10 unreachable=0 failed=0"
`, { mode: 0o755 });
writeFileSync(join(dir, "health"), "#!/bin/sh\necho postfix ok\necho dovecot ok\necho rspamd ok\necho queue 0\n", { mode: 0o755 });
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=mx1.servers.example"], { stdio: "ignore" });
const key = readFileSync(join(dir, "k.pem")), cert = readFileSync(join(dir, "c.pem"));
const listen = async (srv: any) => { await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)); return ((srv.server ?? srv).address() as AddressInfo).port; };
const p25 = await listen(new SMTPServer({ key, cert, authOptional: true, logger: false }));
const p587 = await listen(new SMTPServer({ key, cert, authOptional: true, logger: false }));
const p465 = await listen(new SMTPServer({ key, cert, secure: true, authOptional: true, logger: false }));
const p993 = await listen(tlsServer({ key, cert }, (s) => { s.write("* OK [CAPABILITY IMAP4rev1] ready\r\n"); }));
const out25 = await listen(new SMTPServer({ authOptional: true, logger: false, disabledCommands: ["STARTTLS"] }));
const ssh = await startSshd();

const dns = new FakeDns();
dns.a.set("mx1.servers.example", ["127.0.0.1"]);
dns.ptr.set("127.0.0.1", ["mx1.servers.example."]);
const config = loadConfig({ ...process.env, WEBHOOK_ALLOW_PRIVATE: "true", RELAY_INBOUND_TOKEN: process.env.RELAY_INBOUND_TOKEN ?? "sandbox-relay-token-0123456789" });
const port = config.port;
config.provisioning = {
  playbookDir: dir, ansibleBin: join(dir, "ansible-playbook"), db: { host: "127.0.0.1", port: 5432, name: "sampmail", user: "sampmail_mail", password: "sandbox" },
  apiUrl: `http://127.0.0.1:${port}`, apiNetworks: ["127.0.0.0/8"], tlsMode: "selfsigned", letsencryptEmail: null, monitoringNetworks: [],
};
config.serverChecks = { port25Hosts: [`127.0.0.1:${out25}`], dnsbl: [], healthMinutes: 60, healthCommand: join(dir, "health"),
  probePorts: { 22: ssh.port, 25: p25, 587: p587, 465: p465, 993: p993 } };
await migrate(config.databaseUrl);
const app = await createApp(config, dns);
await app.listen(port, "127.0.0.1");
console.log(JSON.stringify({ api: `http://127.0.0.1:${port}`, keysFile: ssh.keysFile, sshUser: ssh.user }));
