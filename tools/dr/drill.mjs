/**
 * Disaster-recovery drill: proves a SampMail database backup can really be restored and used.
 *   1. Takes a backup of SOURCE_DATABASE_URL with pg_dump (or uses BACKUP_FILE, a pg_dump -Fc file you already have).
 *   2. Restores it into RESTORE_DATABASE_URL (dropped and created again, so it must be a scratch database).
 *   3. Compares the row count of every table between source and restore (skipped with BACKUP_FILE alone).
 *   4. Starts the API on the restored database with the same SAMPMAIL_SECRET_KEY and checks: an account can sign in,
 *      every organisation it belongs to has an intact audit chain, and every verified domain's DKIM key decrypts.
 *   5. Reports how long the restore took (your recovery time for a database this size) and exits 1 on any failure.
 *
 *   SOURCE_DATABASE_URL=postgres://… RESTORE_DATABASE_URL=postgres://…/sampmail_drill SAMPMAIL_SECRET_KEY=… \
 *   DRILL_EMAIL=… DRILL_PASSWORD=… node tools/dr/drill.mjs
 * PG_BIN: folder with pg_dump/pg_restore of the same major version as the server (e.g. /usr/lib/postgresql/16/bin);
 * a newer pg_dump writes settings an older server can't restore.
 * Run from the repository root after building services/core-api (npm run build there). The drill account must not
 * need a second sign-in step; make one for the purpose (tools/load/setup.mjs does). docs/operations/disaster-recovery.md
 */
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const require = createRequire(resolve("services/core-api/package.json"));
const pg = require("pg");
const env = process.env;
const need = (k) => env[k] || (console.error(`Set ${k}. See the comment at the top of tools/dr/drill.mjs.`), process.exit(2));

const RESTORE = need("RESTORE_DATABASE_URL");
const SOURCE = env.SOURCE_DATABASE_URL ?? null;
if (!SOURCE && !env.BACKUP_FILE) need("SOURCE_DATABASE_URL");
const restoreUrl = new URL(RESTORE), restoreDb = restoreUrl.pathname.slice(1);
if (SOURCE && new URL(SOURCE).pathname === restoreUrl.pathname && new URL(SOURCE).host === restoreUrl.host) {
  console.error("RESTORE_DATABASE_URL is the source database. The drill drops it, so point it at a scratch database."); process.exit(2);
}
if (!/drill|restore|scratch/i.test(restoreDb) && env.DRILL_ALLOW_ANY_NAME !== "1") {
  console.error(`The drill drops and recreates “${restoreDb}”. Use a name containing drill, restore or scratch (or set DRILL_ALLOW_ANY_NAME=1).`); process.exit(2);
}
need("SAMPMAIL_SECRET_KEY"); need("DRILL_EMAIL"); need("DRILL_PASSWORD");
const PORT = Number(env.DRILL_API_PORT ?? 4199);
const bin = (name) => (env.PG_BIN ? join(env.PG_BIN, name) : name);

const report = { checks: [] };
const check = (name, ok, detail) => { report.checks.push({ name, ok, ...(detail ? { detail } : {}) }); console.error(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${typeof detail === "string" ? detail : JSON.stringify(detail)})` : ""}`); };
const t0 = Date.now();
const work = mkdtempSync(join(tmpdir(), "sampmail-drill-"));

async function counts(url) {
  const c = new pg.Client({ connectionString: url }); await c.connect();
  try {
    const tables = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows.map((r) => r.tablename);
    const out = {};
    for (const t of tables) out[t] = (await c.query(`SELECT count(*)::bigint AS n FROM "${t}"`)).rows[0].n;
    return out;
  } finally { await c.end(); }
}

let api;
try {
  // 1. Backup.
  let file = env.BACKUP_FILE;
  if (!file) {
    file = join(work, "sampmail.dump");
    const b0 = Date.now();
    execFileSync(bin("pg_dump"), ["-Fc", "--no-owner", "-f", file, SOURCE], { stdio: ["ignore", "inherit", "inherit"] });
    report.backup = { seconds: (Date.now() - b0) / 1000, bytes: statSync(file).size };
  }
  // Counts are taken right after the dump; on a live source, rows written in between make small differences.
  const before = SOURCE ? await counts(SOURCE) : null;

  // A pg_restore newer than the server fails on settings the server doesn't know; say so plainly.
  const clientMajor = Number(/(\d+)/.exec(execFileSync(bin("pg_restore"), ["--version"]).toString().replace(/^\D+/, ""))?.[1]);
  const probe = new pg.Client({ connectionString: Object.assign(new URL(RESTORE), { pathname: "/postgres" }).toString() }); await probe.connect();
  const serverMajor = Math.floor(Number((await probe.query("SHOW server_version_num")).rows[0].server_version_num) / 10000); await probe.end();
  if (clientMajor > serverMajor) throw new Error(`pg_restore ${clientMajor} is newer than the PostgreSQL ${serverMajor} server. Set PG_BIN to the version ${serverMajor} tools (for example /usr/lib/postgresql/${serverMajor}/bin).`);

  // 2. Restore into a fresh database.
  const r0 = Date.now();
  const admin = new pg.Client({ connectionString: Object.assign(new URL(RESTORE), { pathname: "/postgres" }).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${restoreDb}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${restoreDb}"`);
  await admin.end();
  execFileSync(bin("pg_restore"), ["--no-owner", "--no-privileges", "--exit-on-error", "-d", RESTORE, file], { stdio: ["ignore", "inherit", "inherit"] });
  report.restore = { seconds: (Date.now() - r0) / 1000 };
  check("backup restored", true, `${report.restore.seconds}s`);

  // 3. Every table has the same rows.
  const after = await counts(RESTORE);
  if (before) {
    const tolerance = Number(env.DRILL_COUNT_TOLERANCE ?? 0);
    const diff = Object.keys({ ...before, ...after }).filter((t) => Math.abs(Number(before[t] ?? -1) - Number(after[t] ?? -1)) > tolerance)
      .map((t) => `${t}: ${before[t] ?? "missing"} → ${after[t] ?? "missing"}`);
    check("row counts match", diff.length === 0, diff.length ? diff.slice(0, 10).join("; ") : `${Object.keys(after).length} tables`);
  }
  report.rows = { tables: Object.keys(after).length, messages: Number(after.messages ?? 0), users: Number(after.users ?? 0), organisations: Number(after.organisations ?? 0) };

  // 4. The API works on the restored database with the same secret key.
  const token = "drill-relay-token-" + Math.random().toString(36).slice(2).padEnd(12, "x");
  api = spawn(process.execPath, ["dist/src/main.js"], {
    cwd: resolve("services/core-api"),
    env: { PATH: env.PATH, NODE_ENV: "production", DATABASE_URL: RESTORE, SAMPMAIL_SECRET_KEY: env.SAMPMAIL_SECRET_KEY, PORT: String(PORT),
      SAMPMAIL_PRODUCT: env.SAMPMAIL_PRODUCT ?? "core", MAIL_SPF_INCLUDE: env.MAIL_SPF_INCLUDE ?? "_spf.drill.invalid",
      MAIL_MX_HOSTS: env.MAIL_MX_HOSTS ?? "mx.drill.invalid", MAIL_DMARC_REPORT_TO: env.MAIL_DMARC_REPORT_TO ?? "dmarc@drill.invalid",
      // No workers: a restored database holds queued mail and server addresses, and a drill must never send anything.
      RELAY_INBOUND_TOKEN: token, RUN_DELIVERY_WORKER: "false" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let apiErr = ""; api.stderr.on("data", (d) => { apiErr += d; });
  const base = `http://127.0.0.1:${PORT}/v1`;
  const call = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  for (let i = 0; ; i++) {
    try { await fetch(`http://127.0.0.1:${PORT}/health`); break; } catch {}
    if (i > 60 || api.exitCode !== null) throw new Error(`The API didn't start on the restored database:\n${apiErr.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const login = await call("/auth/login", { method: "POST", body: JSON.stringify({ email: env.DRILL_EMAIL, password: env.DRILL_PASSWORD }) });
  const signedIn = login.status === 200 && login.body.mfaRequired === false;
  check("sign-in works", signedIn, signedIn ? undefined : `HTTP ${login.status} ${login.body.message ?? (login.body.mfaRequired ? "account needs a second step" : "")}`);
  if (signedIn) {
    const auth = { authorization: `Bearer ${login.body.token}` };
    const orgs = await call("/me", { headers: auth });
    const list = (orgs.body.organisations ?? []).filter((o) => o.permissions?.includes("audit.read"));
    check("organisations readable", orgs.status === 200 && list.length > 0, `${list.length}`);
    for (const o of list) {
      const v = await call(`/orgs/${o.id}/audit/verify`, { headers: auth });
      check(`audit chain intact: ${o.name ?? o.id}`, v.status === 200 && v.body.intact === true, v.body.intact === false ? `first broken event ${v.body.firstBrokenEvent}` : v.status !== 200 ? `HTTP ${v.status}` : undefined);
    }
  }
  const keys = await call("/relay/dkim-keys", { headers: { authorization: `Bearer ${token}` } });
  const okKeys = keys.status === 200 && keys.body.keys.every((k) => /BEGIN (RSA )?PRIVATE KEY/.test(k.privateKey));
  check("DKIM keys decrypt with SAMPMAIL_SECRET_KEY", okKeys, keys.status === 200 ? `${keys.body.keys.length} verified domains` : `HTTP ${keys.status}: wrong secret key?`);
} catch (e) {
  check("drill ran to the end", false, String(e.message ?? e).slice(0, 500));
} finally {
  if (api && api.exitCode === null) api.kill();
  rmSync(work, { recursive: true, force: true });
}
report.totalSeconds = (Date.now() - t0) / 1000;
report.passed = report.checks.every((c) => c.ok);
console.log(JSON.stringify(report, null, 2));
process.exit(report.passed ? 0 : 1);
