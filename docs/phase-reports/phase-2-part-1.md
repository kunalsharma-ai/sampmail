# Phase 2, part 1 — Core backend foundation

Date: 2026-12-09

## Implemented (real, not simulated)
`services/core-api`: NestJS 12 modular monolith on PostgreSQL 16 with SQL migrations.
- Registration, sign-in, sessions (hashed tokens, list and revoke), logout.
- TOTP MFA with replay protection; organisations can require MFA for all members.
- Organisations, members, five roles, last-owner protection, 404 for non-members.
- Domains: DKIM key generation (private key encrypted at rest), verification token, DNS records to publish, live ownership / SPF / DKIM / DMARC / MX checks with plain-language results and fixes.
- Append-only, hash-chained audit log with tamper detection.
- Plain-language validation errors on every endpoint.

## Tested
- 13 unit tests (including RFC 6238 test vectors).
- 11 end-to-end tests run the real API against a real PostgreSQL database, covering registration, sign-in, access control, roles, domains, MFA, audit tamper detection, sessions and lock-out. CI now runs them on a PostgreSQL service.
- Not tested: live DNS against real domains (this build environment has no outbound DNS; the logic is covered with a fake resolver), and the Dockerfile build.

## Decisions taken
- Kunal's developer handles mail-server hosting. The DNS values customers publish come from environment variables they set.
- Password hashing uses scrypt (built into Node) rather than a native argon2 module, to keep builds simple; parameters are stored per hash so they can be raised later.

## Next
- Connect the Cloud web app's sign-in, organisation and domain screens to this API.
- Password reset and invitations once outgoing mail exists.
- Phase 5 for Core: the module mailer (API keys, templates, queue) feeding the hosting team's Postfix.

## Part 2 — web app connected (same day)
- Live mode in `apps/cloud-web` when built with `NEXT_PUBLIC_SAMPMAIL_API_URL`: sign in, register, MFA code step, create/switch organisation, sign out, real Domains screen (add, records to publish with copy, live check), MFA setup with QR code, signed-in devices with remote sign-out.
- API: `CORS_ORIGINS` allow-list (exact origins only), covered by an e2e test.
- Browser test `apps/cloud-web/e2e/live-flow.mjs` passed against a real API and PostgreSQL: register (including a validation error), create organisation, add and check a domain, turn on MFA (including a wrong code), sign out, sign in with a code. No unexpected console errors; no overflow at 390px.
- The shared preview stays in simulated mode, since it can't reach an API.
- Session tokens are kept in sessionStorage (cleared when the tab closes). Moving to HttpOnly cookies is planned once the web app and API share a domain.

## Part 3 — Core module mailer (same day)
- Modules with sender on a verified domain, hourly/daily limits, pause/resume; API keys (hashed, shown once, optional IP ranges, revocable); templates with `{{variables}}` (HTML-escaped, subject header-injection safe; OTP templates must contain `{{code}}`) and preview; suppression list.
- `POST /v1/send` with idempotency keys, required-variable checks, rate limits, suppression and OTP expiry; `GET /v1/messages/:id` with event timeline.
- Delivery worker: claims work with `SKIP LOCKED` (safe on several nodes), DKIM-signs with the domain key, hands to the configured SMTP relay, retries temporary errors, fails and suppresses "user unknown", drops expired OTPs, respects pauses. All actions audited.
- Tested end to end against PostgreSQL and a real SMTP server: 10 mailer scenarios, including a cryptographic DKIM verification of the relayed message. Total: 15 unit and 22 e2e tests.
- Not yet: bounce/complaint processing from the relay, webhooks back to modules, the web screens for the module mailer.

## Part 4 — bounces, complaints and webhooks (same day)
- Per-message return address (VERP) and `POST /v1/relay/inbound` for the relay to forward bounce reports (RFC 3464) and spam complaints (RFC 5965). Address problems and complaints suppress; policy rejections don't.
- Signed (HMAC-SHA256 with timestamp), retried webhooks per module for every message event. SSRF protection: https only, no private/internal addresses, no redirects, no credentials in URLs.
- Tests: 21 unit, 31 e2e (adds VERP envelope, signature verification, bounce, policy bounce, complaint, webhook retry). Known gap: DNS rebinding between the URL check and the request is still possible; a pinned-address HTTP agent is planned.

## Part 5 — MyFrequentRewards OTP pilot prep (same day)
- `POST /v1/send` accepts ready-made `content` (subject + HTML, optional text; text generated otherwise) for modules that build their own emails. Exactly one of `template` or `content`.
- `services/core-api/scripts/pilot-setup.mjs`: domain check with DNS records to publish, module, API key, webhook; prints the module's settings.
- Guide: `docs/pilots/myfrequentrewards-otp.md` (setup, MFR variables, rollout one site at a time, rollback).
- Tests: 22 unit, 32 e2e.
- Not run against real infrastructure: needs the hosting developer's relay and a verified MFR sending domain.

## Part 6 — module mailer in the web app (same day)
- Live **Transactional Emails** screen: modules (create, limits, pause/resume), API keys (shown once, IP ranges, revoke), templates (editor, sandboxed preview with sample values), webhook (secret shown once, delivery log), message log (search, status filter, paging, event timeline), real test sends, suppression list. Role-aware: viewers can't change anything; only owners and admins can remove suppressions.
- API: message filters and paging, message detail, test-send endpoint; module list shows the webhook URL. OTP codes are masked in logs; bodies are never returned. CORS now allows PUT (templates and webhooks were blocked from the browser).
- Tests: 22 unit, 33 e2e; browser test `live-modules.mjs` passed against the real API, PostgreSQL and an SMTP sink (the test email reached the sink and the log showed "Accepted by relay").

## Part 7 — password reset, invitations and the Team screen (same day)
- SampMail's own emails (reset, change notice, invitations) are sent through a normal module named by `SYSTEM_MAIL_MODULE`, with links to `WEB_APP_URL`.
- Password reset: same answer for every email, 3 per hour per account, one-use 30-minute links, MFA code required for MFA accounts (5 wrong codes end the link), all sessions signed out, change notice emailed. Without email set up the API says so (503) instead of pretending.
- Invitations: owners/admins invite by email with a role; 7-day one-use links bound to the invited email; re-invite replaces; withdraw; the list shows whether the email went out. Without email set up the inviter gets the link to pass on.
- Web app: "Forgot your password?", reset page, invitation page (sign in or create the account with the email filled in, then accept), and a Team section in Settings (invite, roles, remove, leave, withdraw).
- Tests: 22 unit, 41 e2e (8 new for resets, invitations and leaving). Browser test `live-accounts.mjs` passed: invite emailed → link opened → account created → joined as developer → forgot password → emailed link → new password → signed in; a used link is refused.

## Part 8 — SMTP submission (same day)
- SMTP submission server inside Core (`SMTP_SUBMISSION_PORT`): STARTTLS required before AUTH (a certificate is mandatory outside local tests), any username + module API key, each recipient queued through the same pipeline as the HTTP API. Limits/pauses return 451, duplicates by Message-ID are ignored, attachments refused for now.
- `GET /v1/meta` (public). The module Overview shows the SMTP settings; "Forgot your password?" only appears when the server can email resets.
- Tests: 22 unit, 47 e2e (6 new with a real SMTP client, including a STARTTLS-only instance with a generated certificate). Browser tests live-flow, live-modules and live-accounts all pass.
- Hosting note: open the submission port (587) on the API host or put an SMTP-aware TCP proxy in front.

## Part 9 — mailboxes and aliases (same day)
- Mailboxes (generated or typed passwords, storage quota, suspend, new password, delete) and aliases on verified domains; owners/admins manage, everyone in the organisation can see. All audited.
- Passwords in Dovecot's `{SHA512-CRYPT}` format (own implementation, checked against the specification's vectors, `openssl passwd -6`, the system crypt(3) and `doveadm pw`).
- Read-only views for Postfix and Dovecot plus a hosting guide (`docs/infrastructure/mail-servers.md`). A real Dovecot 2.3 signed in over IMAP through the views in the tests: new mailbox works, wrong password refused, reset takes effect, suspended refused. Postfix maps are documented but not run here.
- Web app: live Email Accounts screen (mailboxes, aliases, mail app settings). Browser test `live-mailboxes.mjs` passes, no overflow on a phone.
- Tests: 27 unit, 54 e2e.
- Not yet: webmail inside SampMail (people use a mail app until then), per-plan mailbox limits.

## Part 10 — webmail (same day)
- "My Email" is now real: people open their mailbox with its address and password, then read, search, flag, download attachments, delete (Trash, then for good), write, reply, reply all and forward. The API speaks IMAP to Dovecot and SMTP to Postfix submission as the person; sent mail is copied to Sent and replies are marked answered.
- Security: separate `smw_` webmail sessions (2 hours idle, 12 hours max), mailbox password stored only encrypted under a key that needs the session token too, session ends as soon as Dovecot refuses the password, sign-in throttled. HTML mail is shown with no scripts and with internet pictures removed until "Show pictures" (the browser test caught a tracking picture loading through the CSP tag alone, so the app now strips them before showing the message).
- Tests: 27 unit, 57 e2e (3 new; the full flow runs against a real Dovecot when installed). Browser test `live-webmail.mjs` passed against real Dovecot 2.3 + PostgreSQL + an SMTP server: the reply arrived signed in as the mailbox, with In-Reply-To set.
- Not yet: attachments when writing, drafts, rich-text writing. Not run here: Postfix submission (the test used an SMTP server that accepts any login).

## Part 11 — webmail attachments and drafts (same day)
- Attach files when writing (up to 20 files, 7 MB in total by default, configurable), forward with the original attachments, save drafts (with Bcc) and finish them later from Drafts; sending a draft removes it. HTML-only mail now has a text version for quoting.
- Tests: 27 unit, 57 e2e (the webmail flow now covers forwarding attachments, size and format checks, and the draft lifecycle against real Dovecot). Browser test `live-webmail.mjs` also attaches a PDF to a reply and forwards an invoice through a saved draft; both arrived at the SMTP server with their files.
- Not yet: rich-text writing, automatic draft saving.

## Part 12 — campaigns (same day)
- Contact lists with consent: add a person or import a CSV (header detection, quoted fields, `;`/tab files, invalid rows reported with line numbers, duplicates merged), consent source recorded per membership, unsubscribed people can't be re-subscribed by imports or staff.
- Campaigns: drafts with placeholders and a live preview, test send, send now or schedule, unschedule, cancel, duplicate. Sending goes through a module, so it's DKIM-signed and shares the module's hourly and daily limits with transactional mail; suppressed addresses are skipped.
- One-click unsubscribe (RFC 8058 `List-Unsubscribe` + `List-Unsubscribe-Post`) with signed links; opening the link only asks, the button or the mail app's POST unsubscribes. Needs `PUBLIC_API_URL`.
- Results per campaign: emails made, waiting, accepted by relay, bounced, marked as spam, unsubscribed, not sent. No open or click tracking.
- Tests: 29 unit, 63 e2e (6 new campaign tests, including the limit-paced send, the unsubscribe link and cancelling mid-send). Browser test `live-campaigns.mjs` passed: CSV import, test send, send to 4 people, all 4 accepted by the SMTP server with DKIM and one-click unsubscribe headers, unsubscribed through the link, list updated.
- Not yet: segments and custom fields, rich editor (template studio), A/B subject tests, a postal address footer setting, open/click tracking (deliberately off for now).

## Part 13 — automation (same day)
- Automations start when someone joins a list or when an app posts an event to `/v1/events` with its module API key. Steps: emails to the person or to the team, waits, and checks (still subscribed, or a data field value). Once per person by default, history per person, stop by hand, pause to edit.
- Unsubscribe links in automation emails stop the person: off the list for list automations, or out of that automation only for app events. Shares sender limits and skips suppressed addresses; waits when out of room.
- Web app: live Automation screen (builder with reorderable steps, switch on/pause, people and their step-by-step history, start-from-your-app example, start for one person).
- Tests: 29 unit, 68 e2e (5 new automation tests). Browser test `live-automation.mjs` passed: welcome + team emails on list join, event automation started by the API key and by hand, data placeholders and the country check, all emails received by the SMTP server.

## Part 14 — delivery reports (same day)
- `GET /v1/orgs/:org/reports/delivery`: totals, bounce and spam-report rates, per day in the reader's time zone, receiving domains, bounce reasons by status code, sources and suppressions, with warnings at the published 0.1%/0.3% spam and 2%/5% bounce lines (only after 100 emails handed over).
- Web app: live Delivery Intelligence screen (period and sender filters, tiles, daily chart, domain table, reasons in plain language). Looking up a single email stays in Transactional Emails.
- Tests: 72 e2e (4 new report tests). Browser test `live-delivery.mjs` passed: real sends through the relay plus recorded bounces and complaints, filters, 24-hour view, mobile.

## Part 15 — Template Studio (same day)
- Designs stored with version history (`/v1/orgs/:org/designs`): validated blocks, save with the version you started from (a save over someone else's newer version is refused with their name), restore, duplicate, delete, audit log.
- Web app: live Template Studio. List, create from blank or a starter, the block editor and previews from the prototype, unsaved-changes marker, versions with restore. "Use this design": send a test, create a campaign draft, or save as an app template that apps send by name.
- Email builder: pictures now take a real https address (and optional link); the footer's unsubscribe link no longer adds a "Preferences" link to a page that doesn't exist; new checks for picture addresses and for unsubscribe links in transactional designs.
- Tests: 7 builder unit tests, 76 e2e (4 new design tests). Browser test `live-templates.mjs` passed: versions, restore, conflict refusal, a real test email with the picture, an OTP app template sent with an API key and received, a campaign draft.

## Part 16 — shared inboxes (same day)
- Shared inbox addresses on verified domains; Postfix hands their mail to `/v1/relay/shared` (pipe script and config in the hosting guide §6, new `mail_shared_inboxes` view). Messages are threaded by headers, then by sender and subject; duplicates are ignored; spam-flagged mail is set aside; attachments are stored.
- Team work: statuses, assignment, tags, internal notes, replies and new emails sent as the inbox through the delivery worker with thread headers, signature, quoting, Cc, an hourly limit and delivery status per reply.
- Web app: My Email now has "My mailbox" and "Shared inboxes". Inbox setup and settings for admins, conversation list with filters and search, conversation view (HTML in the same locked-down frame as webmail, pictures blocked until allowed), notes, replies, new email.
- Tests: 82 e2e (6 new shared inbox tests). Browser test `live-shared-inbox.mjs` passed: inbox added in the app, mail delivered as Postfix would, assigned, tagged, noted, replied (checked at the relay: From, In-Reply-To, signature), the customer's answer threaded back and reopened the conversation, a new email sent.
- Not yet: Postfix itself hasn't been run here; no per-person read/unread state, collision warnings or canned replies yet.

## Part 17 — billing for SampMail Cloud (same day)
- Plans (Starter, Business, Enterprise; prices are placeholders marked "to be confirmed"), a 14-day Business trial, and limits enforced in the API: seats for mailboxes, mailbox size, features per plan, and a monthly allowance of app/campaign/automation emails. Core deployments are never limited or billed.
- GST invoices: billing details with GSTIN checking, CGST/SGST or IGST by place of supply, SAC 998315, numbering per financial year, first month on start, prorated upgrades, downgrades at period end, renewals, cancel at period end, past due and suspension after 14 days, payments recorded by platform admins (with MFA).
- Web app: live Billing screen (plan and usage, plan cards, choose seats, invoices with a printable tax invoice, how to pay by bank transfer, billing details).
- Tests: 33 unit (4 new money/GST tests), 90 e2e (8 new billing tests). Browser test `live-billing.mjs` passed: trial shown, bad GSTIN refused, details saved, Business chosen for 5 seats, invoice ₹1,245 + IGST ₹224.10 = ₹1,469.10 opened and checked, paid → plan active.
- Not yet: online payment (waiting on the gateway choice), resellers, and a super admin screen for prices and payments.

## Part 18 — resellers (same day)
- Organisations apply to resell under their brand; platform admins approve or suspend them. Approved resellers on a paid plan create client organisations with an invited owner, choose plans and seats, pause and resume clients, and work inside them as admins.
- Billing: wholesale prices per plan (placeholders), a prorated charge when a client is added or grows, reductions at period end, and one monthly invoice covering the reseller's plan and every active client. Clients see who provides their plan and get no SampMail invoices. A reseller that stops paying, or is suspended, stops its clients.
- Branding: a reseller's own web address shows its name and colour on sign-in and in the app, and points new people to the reseller for an invitation. Invitations name the brand.
- Web app: Billing → Reseller tab (apply, wholesale prices, clients with cost, price and margin, add/change/pause, open a client, brand settings). The organisation switcher marks clients.
- Tests: 96 e2e (6 new reseller tests). Browser test `live-reseller.mjs` passed: apply with a bad web address refused, pending, approved (set in the database: needs a platform admin with MFA), client added and invited, seats raised with the prorated invoice line checked, client opened as reseller, branded sign-in on "localhost" standing in for the reseller's address.
- Not yet: a platform admin screen for approvals (API only), custom logos, and the reseller's own address needs DNS and TLS set up by the hosting team.

## Part 19 — super admin (same day)
- For SampMail's platform team (PLATFORM_ADMIN_EMAILS with MFA), on Cloud and Core: platform overview (counts, 24-hour mail health, queue, busiest organisations; on Cloud revenue, trials and unpaid invoices), organisation search and detail, suspend/restore with a reason, people search with disable/enable, and on Cloud plans by agreement (Enterprise), longer trials and the price list (list and reseller prices, confirmation, limits, features).
- Suspension stops everything an organisation sends: the API refuses, queued mail is held, and Postfix sender logins drop its mailboxes (migration 013 updates `mail_sender_logins`). Reading mail keeps working.
- Web app: live Super Admin, shown only to the platform team: Overview, Organisations, People, Plans and prices, Invoices to record (bank payments with UTR, cancel), Resellers (approve, suspend).
- Tests: 103 e2e (7 new super admin tests, including Core). Browser test `live-admin.mjs` passed: real sends in the overview, search by domain, suspend (send refused with the reason) and restore, trial extended, price confirmed, a bank payment recorded, a reseller approved, a person disabled (signed out) and enabled, and a non-admin refused.
- Not yet: Postfix/Dovecot/Rspamd service health (those run on the hosting team's servers; the overview shows SampMail's own queue).

## Part 20 — AI Centre on SampMail's own models (same day)
- The API talks only to SampMail's own model server (vLLM's OpenAI-compatible API, `AI_BASE_URL`); hosted AI service addresses are refused at start-up. Hosting guide: docs/infrastructure/ai-server.md.
- Writing help: write from notes, improve, shorten, subject lines; for shared inbox conversations, summaries and suggested replies grounded in the organisation's knowledge base (PostgreSQL full-text search, sources shown). Email text is passed as material, internal notes never leave SampMail, and every result is a suggestion a person edits and sends.
- Requests are counted (not their content) with a monthly allowance per organisation; owners and admins can turn AI off; model server failures and timeouts are reported plainly.
- Web app: live AI Centre (writing assistant, knowledge base, usage and settings) and "Suggest a reply" / "Summarise" in shared inbox conversations.
- Tests: 110 e2e (7 new AI tests) against a stand-in model server; browser test `live-ai.mjs` passed: writing, subject lines, knowledge base search, a grounded suggested reply edited and sent (received by the SMTP server), summary, usage, AI off and on.
- Not yet: the real model (GPU servers are still an open decision), so writing quality hasn't been judged; the prototype's "AI employees" aren't built.

## Part 21 — Passkeys (same day)
- Sign in with a passkey (fingerprint, face, screen lock or security key) with no password, or use one instead of the 6-digit code. Passkeys must verify the user, so a passkey session meets "require MFA".
- Settings → Security lists passkeys (name, device type, synced or not, last used) and lets people add and remove them; changes are audited.
- Tests: 116 e2e (6 new, with a software authenticator that signs real P-256 assertions); browser test `live-passkeys.mjs` passed with Chromium's virtual authenticator: add, sign out, sign in with only the passkey, passkey in place of the code, remove.
- Note for hosting: the web app needs a real host name with HTTPS for passkeys (browser rule).

## Part 22 — Single sign-on (same day)
- Organisations connect their own identity provider (OpenID Connect: Microsoft Entra ID, Google Workspace, Okta, Keycloak, Zoho…) for their verified domains, in Settings.
- People sign in through their organisation's page; new colleagues can join automatically with a chosen role or need an invitation. The provider's second step can count as MFA in that organisation. Owners can make SSO the only way in (owners keep their password as a fallback).
- Also fixed: someone signed in with a passkey could not set up an authenticator app ("MFA already on").
- Tests: 121 e2e (5 new, against a test OpenID provider: setup rules, joining, invitations, Entra-style claims, other domains, tampered tokens, replays, enforcement); browser test `live-sso.mjs` passed.
- Not yet: SAML (some older providers only speak SAML), and SCIM user provisioning. SSO isn't tied to a plan yet; that's a pricing decision.

## Part 23 — Running on several servers (same day)
- Sign-in limits are shared through Redis (`REDIS_URL`) across API servers: wrong passwords per account and per network, wrong mailbox passwords, guessed API keys, and floods of sign-ups, reset requests and SSO/passkey starts. If Redis is down, each server limits on its own and sign-in keeps working; `/health` shows it.
- Background work stays in PostgreSQL queues claimed with `SKIP LOCKED` rather than BullMQ: jobs are saved in the same transaction as the email or event they belong to, so there's one source of truth and nothing is lost between two stores. A two-server test raced both delivery workers over 60 emails: each went out exactly once.
- Tests: 126 e2e (5 new, two API servers on one database and Redis); CI now runs Redis too.

## Part 24 — Ready to deploy (same day)
- Production images for the API and the web app (nginx with security headers), built and started in CI on every change: the API migrates an empty database and answers /health.
- One deployment guide for the hosting team: docs/infrastructure/deploy.md (what runs where, settings per feature, first sign-in, go-live checklist).

## Part 25 — Paying invoices: online, UPI and bank transfer (2026-12-10)
- Kunal chose three ways to pay: Online, UPI (UPI ID with a QR code) and Bank Transfer. Online uses Razorpay behind a small gateway interface, so another gateway can be added later.
- Online: Razorpay Checkout; the invoice is marked paid only after the checkout signature checks out and Razorpay itself confirms the payment was captured for that order and the full amount. A signed webhook covers people who close the page.
- UPI and bank transfer: the customer enters the payment reference (UTR); SampMail's platform team confirms or rejects it in Super Admin → Payments to confirm after checking the bank statement. A claim never marks an invoice paid by itself, and the same reference can't be used twice.
- Tests: 6 new API tests against a Razorpay stand-in (forged signatures, part payments, authorised-then-captured, webhooks and retries, failed payments, claims, confirm/reject, overdue organisation reactivated); browser test `live-payments.mjs` passed. Not tried against Razorpay's real test mode yet: that needs the Razorpay account's test keys.
