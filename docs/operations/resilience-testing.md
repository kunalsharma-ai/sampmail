# Security, load and disaster-recovery testing

Three tools check that SampMail holds up, and CI runs all of them on every pull request.

| What | Tool | CI job |
|---|---|---|
| Every built-in role can do exactly what its permissions say, nothing more | `services/core-api/test/e2e/permissions.test.ts` | `build` |
| No high or critical known vulnerabilities in production dependencies; a CycloneDX bill of materials | `npm audit --omit=dev --audit-level=high`, `npm sbom` | `security` (SBOM kept as the `sbom` artifact) |
| The send API and delivery worker under load | `tools/load/setup.mjs`, `tools/load/send-load.mjs` | `resilience` |
| A database backup can be restored and used | `tools/dr/drill.mjs` | `resilience` |

## Permission matrix

Signs in as each of the 15 built-in organisation roles and tries eight things (view the organisation, change its settings,
read the audit log, security settings, check a domain, set a module's IP pool, see mail servers, create a custom role). Each answer
must be allowed or refused exactly as the role's permissions in `src/orgs/access.service.ts` say. It also checks
that someone outside the organisation gets 404 and a signed-out caller 401. When you change a role, change the
permissions with it; the test reads them from the role definitions, so a new probe is one line.

## Load test

Run against a test system only: every request is a real message.

```sh
# from the repository root, with the API running and pointed at a relay you control (or apps/cloud-web/e2e/smtp-sink.mjs)
API_URL=http://127.0.0.1:4000 DATABASE_URL=postgres://… node tools/load/setup.mjs | tail -1 > /tmp/load.json
KEY=$(node -pe 'require("/tmp/load.json").key') API_URL=http://127.0.0.1:4000 DATABASE_URL=postgres://… \
  TOTAL=2000 CONCURRENCY=40 MAX_P95_MS=1000 node tools/load/send-load.mjs
```

It reports request latency (p50/p95/p99), requests per second, and, with `DATABASE_URL`, how long the worker took to
hand every message to the relay. It exits 1 when the p95 latency or error rate is over the limit, or delivery doesn't
finish within `DELIVERY_TIMEOUT_S`.

Reference result on one small sandbox machine (one API process, Postgres on the same machine, 2,000 OTP emails, 40 at
a time): no errors, 190 requests a second, p95 260 ms, all 2,000 handed to the relay in under 6 seconds.

The first run found a real fault: under load the send API stopped answering. A send holds a lock on its module while
it counts limits, and the feature-switch check inside it took a second database connection; once every connection was
waiting on that lock, nothing could finish. Inside a transaction the check now uses the transaction's own connection,
and the pool size is set with `DB_POOL_MAX` (default 20 per API process; keep processes × pool below Postgres's
`max_connections`).

## Disaster-recovery drill

Proves backups are usable, not just present. Run it monthly against a copy of production, and after any change to how
the database is backed up.

```sh
SOURCE_DATABASE_URL=postgres://…/sampmail_core \
RESTORE_DATABASE_URL=postgres://…/sampmail_drill \
SAMPMAIL_SECRET_KEY=<the production key> \
DRILL_EMAIL=<an account without two-step sign-in> DRILL_PASSWORD=… \
node tools/dr/drill.mjs
```

Use `pg_dump`/`pg_restore` of the same major version as the server: set `PG_BIN=/usr/lib/postgresql/16/bin` when a
newer client is installed (the drill stops with that advice otherwise).

1. Backs up the source with `pg_dump -Fc` (or set `BACKUP_FILE` to test one of your real nightly backups instead).
2. Drops and recreates the restore database, then restores into it. The name must contain `drill`, `restore` or
   `scratch`, so it can't be pointed at production by mistake.
3. Compares the row count of every table (`DRILL_COUNT_TOLERANCE` allows a few rows of difference on a live source).
4. Starts the API on the restored copy with no workers (so nothing queued in the copy is ever sent), signs in, checks
   the audit chain of every organisation the account can audit, and checks every verified domain's DKIM key decrypts
   with `SAMPMAIL_SECRET_KEY`. A wrong or lost key fails here: without it, DKIM keys, SSO secrets and SSH keys in the
   backup can't be used, so keep the key in a separate, safe place from the backups.
5. Prints a JSON report with backup and restore times (your recovery time for a database of that size) and exits 1 on
   any failure.

Mail server data (Maildirs, DKIM signing keys on disk) has its own nightly backup and restore on each server
(`sampmail-backup`, `sampmail-restore`), tested by the `mail-server` CI job; see `docs/infrastructure/server-wizard.md`.

### Recovery order after losing the main database

1. Create a new Postgres server and restore the newest good backup (`pg_restore --no-owner -d …`).
2. Start the API with the same `SAMPMAIL_SECRET_KEY` and the new `DATABASE_URL`; migrations bring the schema up to date.
3. Update the database address mail servers read (`/etc/postfix/pgsql/*.cf`, `/etc/dovecot/dovecot-sql.conf.ext`) by
   re-running **Deploy** for each server in Mail servers.
4. Check Delivery: messages queued before the failure are retried by the worker; messages accepted after the backup
   was taken are lost and their senders got a 202, so tell module owners the time window.
