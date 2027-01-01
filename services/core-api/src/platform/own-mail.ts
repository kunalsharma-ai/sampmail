import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

/**
 * SampMail's own mail server (infrastructure/mail, started by docker-compose.yml). Nobody has to choose its passwords:
 * the API makes them on its first start and leaves them in a folder only the two containers share (OWN_MAIL_DIR).
 */
export const OWN_MAIL_VIEWS = ["mail_domains", "mail_users", "mail_alias_map", "mail_sender_logins", "mail_shared_inboxes"];
const DB_USER = "sampmail_mail";

interface Secrets { dbUser: string; dbPassword: string; relayToken: string; masterUser: string; masterPassword: string }

/** Fills in the environment variables that point webmail, mail apps and incoming mail at the own mail server. Call before loadConfig. */
export async function useOwnMail(env: NodeJS.ProcessEnv): Promise<Secrets | null> {
  const dir = env.OWN_MAIL_DIR, host = env.OWN_MAIL_HOST || "samp-email-mail";
  if (!dir) return null;
  const file = join(dir, "secrets.json");
  let s: Secrets;
  try { s = JSON.parse(await readFile(file, "utf8")); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    const make = () => randomBytes(32).toString("hex");
    s = { dbUser: DB_USER, dbPassword: make(), relayToken: make(), masterUser: "sampmail-background", masterPassword: make() };
    await mkdir(dir, { recursive: true });
    await writeFile(`${file}.new`, JSON.stringify(s), { mode: 0o600 });
    await rename(`${file}.new`, file);
  }
  // The mail server reads the token from the same file, so a different one in the environment would cut it off.
  Object.assign(env, {
    RELAY_INBOUND_TOKEN: s.relayToken,
    WEBMAIL_IMAP_HOST: host, WEBMAIL_IMAP_PORT: "993", WEBMAIL_IMAP_TLS: "tls",
    WEBMAIL_SMTP_HOST: host, WEBMAIL_SMTP_PORT: "465", WEBMAIL_SMTP_TLS: "tls",
    WEBMAIL_SIEVE_HOST: host, WEBMAIL_SIEVE_PORT: "4190", WEBMAIL_SIEVE_TLS: "starttls",
    // The certificate is for the public name, and this connection never leaves the containers' private network.
    WEBMAIL_TLS_INSECURE: "true",
    MAIL_MASTER_USER: s.masterUser, MAIL_MASTER_PASSWORD: s.masterPassword, MAIL_MASTER_SEPARATOR: "*",
  });
  env.WEBMAIL_MAX_ATTACHMENT_MB ||= "25";
  return s;
}

/** The mail server's database user: it can read the mail views and nothing else. Call after the migrations. */
export async function grantOwnMail(databaseUrl: string, s: Secrets) {
  const c = new pg.Client({ connectionString: databaseUrl });
  await c.connect();
  try {
    const user = pg.escapeIdentifier(s.dbUser), password = pg.escapeLiteral(s.dbPassword);
    if (!(await c.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [s.dbUser])).rowCount) await c.query(`CREATE ROLE ${user} LOGIN`);
    await c.query(`ALTER ROLE ${user} LOGIN PASSWORD ${password}`);
    await c.query(`GRANT USAGE ON SCHEMA public TO ${user}`);
    await c.query(`GRANT SELECT ON ${OWN_MAIL_VIEWS.join(", ")} TO ${user}`);
  } finally { await c.end(); }
}

/** What the mail server last wrote about itself. */
export async function ownMailStatus(dir: string): Promise<{ name: string; certificate: "found" | "self-signed"; expires: string } | null> {
  try { const { name, certificate, expires } = JSON.parse(await readFile(join(dir, "status.json"), "utf8")); return { name, certificate, expires }; } catch { return null; }
}
