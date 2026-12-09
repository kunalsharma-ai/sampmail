import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const hasDovecot = (() => { try { execFileSync("dovecot", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

/**
 * Starts a real Dovecot (IMAP, no TLS, localhost only) that signs mailboxes in through the API's mail_users view,
 * configured the way docs/infrastructure/mail-servers.md describes. For tests on machines where Dovecot is installed.
 */
export async function startDovecot(databaseUrl: string): Promise<{ port: number; stop: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "sm-dovecot-"));
  const u = new URL(databaseUrl);
  const port = 20000 + Math.floor(Math.random() * 20000);
  writeFileSync(join(dir, "sql.conf"), [
    "driver = pgsql",
    `connect = host=${u.hostname} port=${u.port || 5432} dbname=${u.pathname.slice(1)} user=${decodeURIComponent(u.username)}${u.password ? ` password=${decodeURIComponent(u.password)}` : ""}`,
    "default_pass_scheme = SHA512-CRYPT",
    "password_query = SELECT username AS user, password FROM mail_users WHERE username = '%u'",
    `user_query = SELECT 'maildir:${dir}/mail/' || maildir AS mail, quota_rule FROM mail_users WHERE username = '%u'`,
  ].join("\n"));
  writeFileSync(join(dir, "dovecot.conf"), [
    `base_dir = ${dir}/run`, `log_path = ${dir}/log`, "protocols = imap", "listen = 127.0.0.1", "ssl = no",
    "disable_plaintext_auth = no", "auth_mechanisms = plain login", "mail_uid = nobody", "mail_gid = nogroup", "first_valid_uid = 0",
    "namespace inbox {\n  inbox = yes\n  separator = /\n  mailbox Sent {\n    special_use = \\Sent\n    auto = subscribe\n  }\n  mailbox Trash {\n    special_use = \\Trash\n    auto = subscribe\n  }\n  mailbox Drafts {\n    special_use = \\Drafts\n    auto = subscribe\n  }\n}",
    `passdb {\n  driver = sql\n  args = ${dir}/sql.conf\n}`, `userdb {\n  driver = sql\n  args = ${dir}/sql.conf\n}`,
    `service imap-login {\n  inet_listener imap {\n    port = ${port}\n  }\n  inet_listener imaps {\n    port = 0\n  }\n}`,
    "service pop3-login {\n  inet_listener pop3 {\n    port = 0\n  }\n}",
  ].join("\n"));
  execFileSync("chmod", ["-R", "a+rwx", dir]);
  const proc: ChildProcess = spawn("dovecot", ["-F", "-c", join(dir, "dovecot.conf")], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 1500));
  return { port, stop: () => proc.kill("SIGTERM") };
}
