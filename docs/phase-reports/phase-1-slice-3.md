# Phase 1, slice 3 — report

Date: 2026-12-09

## Implemented (prototype, simulated data)
- **Delivery Intelligence**: 24-hour funnel, searchable message list, per-message timeline with SMTP responses, plain-language "What happened / Why / Is it temporary / What you can do / What SampMail did", per-provider acceptance table. "Accepted" is never presented as "inbox".
- **Template Studio** backed by a new `@sampmail/email-builder` package: block model, variable filling, table-based escaped HTML renderer (https-only links), plain-text renderer, and pre-send checks for marketing vs transactional mail. Desktop / mobile / dark / HTML / text previews.
- **Security centre**: checklist score, sign-in policy (MFA, passkeys, SMS fallback warning, new-country step-up, admin IP allowlist), SSO (SAML / OIDC / SCIM endpoints in Expert), sessions with risk flags and sign-out, append-only audit log, retention and legal hold, quarantine release / delete. No compliance claims.
- **Billing and reseller**: usage bars with "we ask before charging" wording, GST breakdown (18% IGST), invoices, UPI AutoPay and GSTIN, reseller client list, white-label preview, margin calculator. All prices are placeholders.
- **Super Admin** with a Cloud / Core switch. Cloud: platform totals, service health (Postfix, Dovecot, Rspamd, ClamAV, Postgres, vLLM), flagged organisation with automatic pause and two-person suspension. Core: **module mailer** for Sampledge modules with sender identity, daily and hourly limits, server pools (core-otp / core-tx / core-bulk), allowed email types, pause that holds mail (expired OTPs discarded), test send, and API example in Expert.
- SampGuide entries: security, billing, super-admin, module-mailer. Command palette intents for security, billing and the module mailer.

## Tested
- Unit tests: sampguide (3) and email-builder (5) pass. Typecheck and static build pass.
- Headless Chrome sweep of all 21 routes at 1440px and 390px: no console errors, no horizontal overflow.

## Not done
- Still simulated: nothing is sent, charged, deployed or stored. No backend or authentication.
- Remaining Phase 1 screens: email accounts list, developer centre, AI knowledge base and model management, shared inbox detail.

## Decisions needed
- Real price list and reseller price (placeholders: ₹99 / ₹249 per mailbox, reseller ₹199).
- Mail server hosting (port 25 + PTR) and GPU capacity.
- Confirm modular monolith, no MongoDB, Core first.
