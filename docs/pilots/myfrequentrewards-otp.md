# Pilot: MyFrequentRewards OTP emails through SampMail Core

Goal: send MyFrequentRewards (MFR) registration and forgot-password codes through SampMail Core instead of MFR's own email service, for one site first, with an instant switch back.

Nothing here sends real email until the hosting developer has the relay running and the steps below are done.

## What changes where
- **SampMail Core** (this repo): `POST /v1/send` accepts ready-made `content` (subject + HTML), because MFR already builds its emails with its template service. A text part is generated from the HTML.
- **MFR**: a small, switched-off-by-default change in `Project/api` routes the two OTP emails to SampMail when three environment variables are set. If SampMail can't be reached or refuses, it falls back to the existing email service, so sign-ups never lose a code because of the pilot.

## 1. Hosting developer: before the pilot
1. Core API running with `SMTP_RELAY_*`, `MAIL_*`, `BOUNCE_DOMAIN` and `RELAY_INBOUND_TOKEN` set (see `services/core-api/.env.example` and README).
2. The Postfix relay forwards bounces to `/v1/relay/inbound` (README has the `master.cf` snippet).
3. An admin account in Core with MFA on, member of the Frequent Research organisation.

## 2. Create the module (once)
```bash
cd services/core-api
SAMPMAIL_API=https://core-api.yourdomain \
ADMIN_EMAIL=… ADMIN_PASSWORD=… ADMIN_MFA_CODE=123456 \
ORG=frequent-research MODULE_SLUG=mfr-otp MODULE_NAME="MyFrequentRewards OTP" \
FROM_EMAIL=verify@<mfr sending domain> FROM_NAME="My Frequent Rewards" \
HOURLY_LIMIT=5000 DAILY_LIMIT=50000 \
KEY_ALLOWED_IPS=<MFR API server IP>/32 \
WEBHOOK_URL=https://<mfr api>/… (optional) \
node scripts/pilot-setup.mjs
```
- First run on a new domain prints the DNS records (ownership TXT, SPF, DKIM, DMARC). Publish them, wait, run again.
- The script prints `SAMPMAIL_API_URL`, `SAMPMAIL_API_KEY` (shown once) and, with a webhook, `SAMPMAIL_WEBHOOK_SECRET`. Store them in MFR's secret store, never in a repo (MFR's repo is public).

## 3. MFR settings
| Variable | Example | Meaning |
|---|---|---|
| `SAMPMAIL_API_URL` | `https://core-api.yourdomain` | Core API base URL |
| `SAMPMAIL_API_KEY` | `smk_…` | key printed by the setup script |
| `SAMPMAIL_ORIGINS` | `https://myfrequentrewards.com` | comma-separated site origins that use SampMail; empty means none |
| `SAMPMAIL_OTP_EXPIRES_IN` | `3600` | optional, seconds; a code email not sent within this time is dropped (default 3600) |
| `SAMPMAIL_TIMEOUT_MS` | `8000` | optional; after this, fall back to the old email service |

All three of the first variables must be set, or MFR behaves exactly as today.

## 4. Rollout
1. Set the variables with `SAMPMAIL_ORIGINS` = one site. Register a test account and use forgot-password; check the message in Core (`GET /v1/messages/:id`) shows `accepted`, and the email arrives with DKIM pass.
2. Watch for a day: MFR logs `sampmail fallback` lines when it fell back; Core shows bounces and suppressions.
3. Add the other MFR origins one at a time. Each origin's sending domain must be verified in Core, or keep those origins out of the list.

## Rollback
Clear `SAMPMAIL_ORIGINS` (or any of the three variables) and restart the MFR API. Mail goes back to the old service immediately; nothing else changes. Pausing the module in Core makes MFR fall back too (Core refuses new sends, MFR uses the old service).

## Behaviour to know
- The idempotency key is a hash of recipient + subject + content, so a double click doesn't send twice, while "Resend code" with a new code does.
- An address suppressed in Core (hard bounce, complaint) is reported to MFR as not sent, with no fallback: the address doesn't receive mail.
- "Accepted" means the relay took the message, not that it reached the inbox.
