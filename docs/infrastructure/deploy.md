# Deploying SampMail

One guide for the hosting team, from empty servers to a working SampMail. Cloud (commercial) and Core (Frequent
Research's own) are **separate deployments** with separate databases, secrets and servers; do everything below once
for each. Details for the mail servers and the AI model server are in [mail-servers.md](mail-servers.md) and
[ai-server.md](ai-server.md); every setting is explained in [`services/core-api/.env.example`](../../services/core-api/.env.example).

**Everything on one server behind NGINX Proxy Manager, with Stalwart for mail:** use the root `docker-compose.yml` and
[docker-compose.md](docker-compose.md) instead.

## What runs where

| Part | What it is | Image / package |
|---|---|---|
| API | NestJS service: web API, send API, SMTP submission, background workers | `services/core-api/Dockerfile` |
| Web app | Static files (Next.js export) served by nginx | `apps/cloud-web/Dockerfile` |
| PostgreSQL 16 | All data and the background job queues | managed or your own |
| Redis 7 | Shared sign-in limits, only when running more than one API server | optional |
| Postfix + Dovecot + Rspamd + ClamAV | Outgoing relay, mailboxes, inbound mail | your mail servers ([mail-servers.md](mail-servers.md)) |
| Prometheus + Alertmanager + Grafana | Metrics, alerts and dashboards (`METRICS_TOKEN` on the API) | `infrastructure/monitoring` ([monitoring.md](../operations/monitoring.md)) |
| vLLM | SampMail's own AI model server | GPU server ([ai-server.md](ai-server.md)), optional |

Both images are built and started in CI on every change (the `docker` job in `.github/workflows/ci.yml`).

## 1. Build the images

```bash
docker build -f services/core-api/Dockerfile -t sampmail-core-api .
docker build -f apps/cloud-web/Dockerfile --build-arg NEXT_PUBLIC_SAMPMAIL_API_URL=https://api.mail.example.com -t sampmail-web .
```
The web app has the API address built in, so build one web image per deployment.

## 2. Database and secrets

1. Create a PostgreSQL database and a user that owns it. Extension used: `citext` (the migrations create it, so the user needs permission, or create it first as a superuser). Recommended: `vector` (pgvector) for fast knowledge search by meaning, see [ai-server.md](ai-server.md); without it that search still works, more slowly.
2. Make the encryption key and keep it in your secret store: `openssl rand -base64 32` → `SAMPMAIL_SECRET_KEY`. It encrypts DKIM keys, TOTP secrets, SSO client secrets and webmail sessions; **losing it means re-creating all of those**, and changing it needs a planned migration.
3. Migrations: run the API once with `MIGRATE_ON_START=true`, or `node dist/src/db/migrate-cli.js` inside the image. They're safe to run again.

## 3. Start the API

Minimum settings:

```
DATABASE_URL=postgres://…   SAMPMAIL_SECRET_KEY=…   SAMPMAIL_PRODUCT=core|cloud   PORT=4000
CORS_ORIGINS=https://app.mail.example.com   WEB_APP_URL=https://app.mail.example.com   PUBLIC_API_URL=https://api.mail.example.com
MAIL_SPF_INCLUDE=…   MAIL_MX_HOSTS=…   TRUST_PROXY=<load balancer hops or subnet>
```

Put it behind a load balancer that ends TLS. Ports: 4000 (HTTP API), and `SMTP_SUBMISSION_PORT` (587) if apps send over SMTP. `/health` answers `{"ok":true}` when the database is reachable.

**Several API servers:** point them all at the same database and set `REDIS_URL` on each. Set `RUN_DELIVERY_WORKER=false` on servers that should only answer web requests; at least one server must run the workers.

## 4. Start the web app

`docker run -p 8080:8080 sampmail-web` behind the same TLS load balancer, on the address in `WEB_APP_URL`. It must be a real host name with https: passkeys and single sign-on depend on it.

The web app is installable (a Progressive Web App): `manifest.webmanifest`, `icons/` and `sw.js` are served from the
web root, and browsers only allow service workers over https. nginx sends `sw.js` with `expires -1`, so a new version
reaches people on their next visit. The service worker keeps only the app's own files and web fonts, never API answers.
Offline mail reading is a separate choice each person makes for their mailbox on that device (My Email → Mail settings
→ This device). It keeps what they open in the browser's IndexedDB, and closing the mailbox or signing out deletes it.
Test: `apps/cloud-web/e2e/live-offline.mjs`. If the icon changes, run `node scripts/make-icons.mjs` in `apps/cloud-web`.

## 5. Turn features on

Each feature stays off, and says so in the app, until its settings are present.

| Feature | Settings | Notes |
|---|---|---|
| Sending (all email) | `SMTP_RELAY_HOST/PORT/USER/PASS/TLS` | Your Postfix relay. Mail stays queued until this is set. |
| Bounces and complaints | `BOUNCE_DOMAIN`, `RELAY_INBOUND_TOKEN` | Postfix pipes reports to `/v1/relay/inbound` ([mail-servers.md](mail-servers.md)). |
| SampMail's own email (resets, invitations) | `SYSTEM_MAIL_MODULE=<org>/<module>`, `WEB_APP_URL` | Better chosen in Super Admin → Services; this variable applies only until something is saved there. |
| SMTP submission for apps | `SMTP_SUBMISSION_PORT`, `SMTP_SUBMISSION_PUBLIC_HOST`, `SMTP_TLS_KEY_FILE`, `SMTP_TLS_CERT_FILE` | |
| Mailboxes in mail apps | `MAIL_IMAP_HOST`, `MAIL_SMTP_HOST` | Dovecot/Postfix read SampMail's database views. |
| Webmail | `WEBMAIL_IMAP_*`, `WEBMAIL_SMTP_*` | Better set in Super Admin → Services; these apply only until it's saved there. |
| Shared inboxes | `RELAY_INBOUND_TOKEN` | Postfix pipes to `/v1/relay/shared`. |
| Campaigns (one-click unsubscribe) | `PUBLIC_API_URL` | `/v1/unsubscribe` must be reachable without signing in. |
| Single sign-on | `PUBLIC_API_URL` | OpenID Connect providers return to `/v1/auth/sso/callback`; SAML providers post to `/v1/auth/saml/<org>/acs`. |
| Provisioning (SCIM) | `PUBLIC_API_URL` | Providers call `/v1/scim/v2`. Allow `PATCH` and bodies up to 1 MB on that path at the load balancer. |
| Billing and invoices (Cloud) | `SELLER_LEGAL_NAME`, `SELLER_GSTIN`, `SELLER_ADDRESS`, `SELLER_EMAIL`, `INVOICE_PREFIX` | Better set in Super Admin → Seller and payments; these variables apply only until it's saved there. |
| Paying invoices | `SELLER_BANK_DETAILS` (bank transfer), `SELLER_UPI_ID` (UPI QR), `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (online) | Razorpay webhook: `PUBLIC_API_URL/v1/payments/razorpay/webhook`. The web app loads checkout.razorpay.com. |
| Worldwide prices | `GEOIP_HEADER` (country header from your CDN or proxy, e.g. `cf-ipcountry`) or `GEOIP_DB` (path to a MaxMind/DB-IP country `.mmdb`), `DEFAULT_BILLING_COUNTRY` (default `IN`), `FX_RATES_URL` (default: ECB daily rates; `off` to disable), `SELLER_LUT_ARN` (export Letter of Undertaking) | India is billed in ₹ with GST; every other country in US$. Without `SELLER_LUT_ARN`, export invoices carry 18% IGST: ask your CA. The local-currency amount on the pricing pages is for guidance only. |
| Super admin | `PLATFORM_ADMIN_EMAILS` | Those accounts must turn on MFA. |
| AI Centre | `AI_BASE_URL`, `AI_MODEL` (+ `AI_API_KEY`) | Own vLLM only; hosted AI services are refused. |
| Mail server wizard (deploying servers) | `MAIL_DB_HOST`, `MAIL_DB_PORT`, `MAIL_DB_NAME`, `MAIL_DB_USER`, `MAIL_DB_PASSWORD` (the read-only `sampmail_mail` role mail servers use), `MAIL_SERVER_API_URL` (or `PUBLIC_API_URL`), `MAIL_SERVER_API_NETWORKS` (API servers' addresses), `RELAY_INBOUND_TOKEN`, `LETSENCRYPT_EMAIL` (or `PROVISION_TLS_MODE=selfsigned` for tests), optional `MONITORING_NETWORKS`, `PORT25_PROBE_HOSTS`, `DNSBL_ZONES`, `SERVER_HEALTH_MINUTES` | The API image has `ssh` and `ansible-playbook`; [server-wizard.md](server-wizard.md). Without these the wizard still plans and checks servers but can't deploy. |
| MTA-STS and TLS reports | `MTA_STS_HOST` (e.g. `mta-sts.mail.example.com`), `PUBLIC_API_URL` or `TLSRPT_RUA` | HTTPS proxy with on-demand certificates in front of `/.well-known/mta-sts.txt` ([mta-sts.md](mta-sts.md)). |
| Mailbox backups and ransomware recovery | `BACKUP_DIR` (durable storage shared by every API server running workers), `MAIL_MASTER_USER`, `MAIL_MASTER_PASSWORD` | Backups are encrypted with each organisation's key. Back this folder up off-site too. |
| Shared sign-in limits | `REDIS_URL` | Only needed with more than one API server. |

Never set `WEBHOOK_ALLOW_PRIVATE`, `SMTP_SUBMISSION_INSECURE`, `WEBMAIL_TLS_INSECURE` or `SSO_ALLOW_HTTP_ISSUERS` in production: they're for local testing.

## 6. First sign-in

1. Open the web app and create the first account; it creates the first organisation and becomes its owner.
2. Turn on MFA for that account, then add the domain(s) and publish the DNS records the Domains screen shows.
3. For Core: run `services/core-api/scripts/pilot-setup.mjs` for the MyFrequentRewards OTP pilot ([docs/pilots/myfrequentrewards-otp.md](../pilots/myfrequentrewards-otp.md)).

## 7. Before going live

- [ ] `/health` is ok on every API server; the CI `docker` job is green for the commit you deploy.
- [ ] Database backups run daily, and `tools/dr/drill.mjs` has restored one ([resilience testing](../operations/resilience-testing.md)).
- [ ] `SAMPMAIL_SECRET_KEY` is stored outside the servers.
- [ ] A test email reaches Gmail and Outlook with SPF, DKIM and DMARC passing.
- [ ] A bounce to a made-up address shows as bounced in SampMail.
- [ ] Ports 25, 465 and 587 are open only on the mail servers; the API database and Redis aren't reachable from the internet.
- [ ] Logs from the API containers are collected (stdout).
