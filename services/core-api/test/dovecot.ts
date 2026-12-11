import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const hasDovecot = (() => { try { execFileSync("dovecot", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

/**
 * Starts a real Dovecot (IMAP, no TLS, localhost only) that signs mailboxes in through the API's mail_users view,
 * configured the way docs/infrastructure/mail-servers.md describes. For tests on machines where Dovecot is installed.
 */
export async function startDovecot(databaseUrl: string, opts: { submissionPort?: number; master?: { user: string; password: string }; holds?: boolean; scan?: { apiUrl: string; token: string } } = {}): Promise<{ port: number; sievePort: number; lmtpPort: number; dir: string; stop: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "sm-dovecot-"));
  const u = new URL(databaseUrl);
  const port = 20000 + Math.floor(Math.random() * 20000), sievePort = port + 1, lmtpPort = port + 2;
  writeFileSync(join(dir, "sql.conf"), [
    "driver = pgsql",
    `connect = host=${u.hostname} port=${u.port || 5432} dbname=${u.pathname.slice(1)} user=${decodeURIComponent(u.username)}${u.password ? ` password=${decodeURIComponent(u.password)}` : ""}`,
    "default_pass_scheme = SHA512-CRYPT",
    "password_query = SELECT username AS user, password FROM mail_users WHERE username = '%u'",
    `user_query = SELECT 'maildir:${dir}/mail/' || maildir AS mail, '${dir}/home/' || maildir AS home, quota_rule${opts.holds ? ", lazy_expunge" : ""} FROM mail_users WHERE username = '%u'`,
  ].join("\n"));
  writeFileSync(join(dir, "dovecot.conf"), [
    `base_dir = ${dir}/run`, `log_path = ${dir}/log`, "protocols = imap sieve lmtp", "listen = 127.0.0.1", "postmaster_address = postmaster@sampmail.test", "hostname = mx.sampmail.test",
    ...(opts.submissionPort ? [`submission_host = 127.0.0.1:${opts.submissionPort}`] : []),
    ...(opts.holds ? ["mail_plugins = $mail_plugins acl lazy_expunge", `plugin {\n  acl = vfile:${dir}/global-acl\n  acl_user = %u\n  lazy_expunge_only_last_instance = yes\n}`] : []),
    "protocol lmtp {\n  mail_plugins = $mail_plugins sieve\n}",
    "plugin {\n  sieve = file:~/sieve;active=~/.dovecot.sieve\n  sieve_vacation_dont_check_recipient = no\n}",
    // Threat protection, as infrastructure/ansible/roles/dovecot sets it up.
    ...(opts.scan ? [`plugin {\n  sieve_before = ${dir}/sieve/sampmail-scan.sieve\n  sieve_plugins = sieve_extprograms\n  sieve_global_extensions = +vnd.dovecot.filter\n  sieve_filter_bin_dir = ${dir}/sieve-filter\n  sieve_filter_exec_timeout = 60s\n}`] : []),
    `service managesieve-login {\n  inet_listener sieve {\n    port = ${sievePort}\n  }\n}`,
    `service lmtp {\n  inet_listener lmtp {\n    address = 127.0.0.1\n    port = ${lmtpPort}\n  }\n}`, "ssl = no",
    "disable_plaintext_auth = no", "auth_mechanisms = plain login", "mail_uid = nobody", "mail_gid = nogroup", "first_valid_uid = 0",
    "namespace inbox {\n  inbox = yes\n  separator = /\n  mailbox Sent {\n    special_use = \\Sent\n    auto = subscribe\n  }\n  mailbox Trash {\n    special_use = \\Trash\n    auto = subscribe\n  }\n  mailbox Drafts {\n    special_use = \\Drafts\n    auto = subscribe\n  }\n}",
    ...(opts.master ? ["auth_master_user_separator = *", `passdb {\n  driver = passwd-file\n  args = ${dir}/master-users\n  master = yes\n}`] : []),
    `passdb {\n  driver = sql\n  args = ${dir}/sql.conf\n}`, `userdb {\n  driver = sql\n  args = ${dir}/sql.conf\n}`,
    `service imap-login {\n  inet_listener imap {\n    port = ${port}\n  }\n  inet_listener imaps {\n    port = 0\n  }\n}`,
    "service pop3-login {\n  inet_listener pop3 {\n    port = 0\n  }\n}",
  ].join("\n"));
  // Deleted mail kept for a legal hold can be read but not changed or deleted, by the owner or anyone signing in as them.
  if (opts.holds) writeFileSync(join(dir, "global-acl"), "\"Legal Hold\" owner lr\n");
  if (opts.scan) {
    const files = new URL("../../../../infrastructure/ansible/roles/dovecot/files/", import.meta.url);
    mkdirSync(join(dir, "sieve")); mkdirSync(join(dir, "sieve-filter"));
    writeFileSync(join(dir, "sieve", "sampmail-scan.sieve"), readFileSync(new URL("sampmail-scan.sieve", files)));
    writeFileSync(join(dir, "scan.env"), `SAMPMAIL_API_URL=${opts.scan.apiUrl}\nSAMPMAIL_RELAY_TOKEN=${opts.scan.token}\n`);
    writeFileSync(join(dir, "sieve-filter", "sampmail-scan"), readFileSync(new URL("sampmail-scan", files), "utf8").replace("/etc/sampmail/scan.env", join(dir, "scan.env")), { mode: 0o755 });
    execFileSync("sievec", ["-c", join(dir, "dovecot.conf"), join(dir, "sieve", "sampmail-scan.sieve")]);
  }
  if (opts.master) writeFileSync(join(dir, "master-users"), `${opts.master.user}:{PLAIN}${opts.master.password}\n`);
  execFileSync("chmod", ["-R", "a+rwx", dir]);
  // Dovecot refuses to run filter programs anyone can change.
  if (opts.scan) execFileSync("chmod", ["0755", join(dir, "sieve-filter"), join(dir, "sieve-filter", "sampmail-scan")]);
  const proc: ChildProcess = spawn("dovecot", ["-F", "-c", join(dir, "dovecot.conf")], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 1500));
  return { port, sievePort, lmtpPort, dir, stop: () => proc.kill("SIGTERM") };
}
