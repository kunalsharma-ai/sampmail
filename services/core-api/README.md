# SampMail Core API

The first real backend for **SampMail Core** (Frequent Research's private platform). A modular NestJS monolith on PostgreSQL. Cloud will run its own copy with its own database, keys and servers.

## What works now
| Area | Endpoints (prefix `/v1`) |
|---|---|
| Health | `GET /health` (no prefix) |
| Accounts and sign-in | `POST /auth/register`, `POST /auth/login`, `POST /auth/mfa/verify`, `POST /auth/logout`, `GET /me` |
| MFA (TOTP) | `POST /auth/mfa/setup`, `POST /auth/mfa/enable` |
| Passkeys | `POST /auth/passkeys/options`, `POST/GET /auth/passkeys`, `DELETE /auth/passkeys/:id`, `POST /auth/passkey/options`, `POST /auth/passkey`, `POST /auth/mfa/passkey/options`, `POST /auth/mfa/passkey` |
| Single sign-on | `GET/PUT/DELETE /orgs/:orgId/sso`, `POST /auth/sso/start`, `GET /auth/sso/callback`, `POST /auth/sso/exchange`, SAML: `GET /auth/saml/:orgId/metadata`, `POST /auth/saml/:orgId/acs` |
| Provisioning (SCIM 2.0) | Settings: `GET/PUT /orgs/:orgId/scim`, `POST /orgs/:orgId/scim/tokens`, `DELETE /orgs/:orgId/scim/tokens/:id`, `PUT /orgs/:orgId/scim/groups/:id`. For providers: `/scim/v2/Users`, `/scim/v2/Groups`, `/scim/v2/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas` |
| Sessions | `GET /auth/sessions`, `DELETE /auth/sessions/:id` |
| Organisations | `POST /orgs`, `GET /orgs/:orgId`, `PATCH /orgs/:orgId` (name, requireMfa) |
| Members and roles | `GET/POST /orgs/:orgId/members`, `PATCH/DELETE /orgs/:orgId/members/:userId` |
| Domains | `GET/POST /orgs/:orgId/domains`, `GET/DELETE /orgs/:orgId/domains/:id`, `POST /orgs/:orgId/domains/:id/check` |
| Audit | `GET /orgs/:orgId/audit`, `GET /orgs/:orgId/audit/verify` |
| Module mailer (admin) | `GET/POST /orgs/:orgId/modules`, `PATCH /orgs/:orgId/modules/:id` (pause, limits), `GET/POST/DELETE …/modules/:id/keys`, `GET …/templates`, `PUT …/templates/:slug`, `POST …/templates/:slug/preview`, `GET …/modules/:id/messages`, `GET/POST/DELETE /orgs/:orgId/suppressions` |
| Send API (module key) | `POST /send`, `GET /messages/:id` |
| Webhooks | `PUT/DELETE /orgs/:orgId/modules/:id/webhook`, `GET …/modules/:id/webhook-deliveries` |
| Relay reports | `POST /relay/inbound` (relay token; raw bounce or complaint email) |

Send the session token as `Authorization: Bearer sms_…`.

## Security decisions
- Passwords: scrypt (N=2^15, r=8, p=1) with per-user salt. Unknown emails take the same time as wrong passwords.
- Sessions: 256-bit random tokens; only SHA-256 hashes are stored. 12-hour expiry, revocable.
- MFA: RFC 6238 TOTP (works with any authenticator app). ±30 s drift; a code can't be used twice.
- Sign-in lock: 10 wrong attempts per email in 15 minutes returns 429 and writes an audit event.
- Secrets at rest: TOTP secrets and DKIM private keys are encrypted with AES-256-GCM using `SAMPMAIL_SECRET_KEY`, bound to their owner so they can't be swapped between rows.
- Roles: owner, admin, billing, developer, member. Non-members get 404 (organisation ids can't be probed). An organisation always keeps at least one owner. Organisations can require MFA for everyone.
- Audit log: append-only (a database trigger blocks UPDATE and DELETE) and hash-chained per organisation, so a forged row is detected by `/audit/verify`.
- Domains: each gets a 2048-bit DKIM key and a verification token. `/check` runs live DNS lookups for ownership, SPF, DKIM, DMARC and MX and explains each result in plain language. A DNS timeout is reported as "try again", never as a pass.

## Module mailer
Each Sampledge module gets its own sender address (on a verified domain), hourly and daily limits, templates and API keys.
```bash
curl -X POST $API/v1/send -H "Authorization: Bearer smk_…" -H "content-type: application/json" \
  -d '{"to":"user@example.com","template":"otp","vars":{"code":"482913","name":"Anita"},"idempotency_key":"otp-7731-1765302732"}'
# → 202 {"id":"…","status":"queued"}      GET /v1/messages/:id shows status and every event
```
- Modules that already build their own HTML can send it as is: `{"to":…,"content":{"subject":…,"html":…},"idempotency_key":…}` instead of `template`/`vars`. A plain-text part is made from the HTML when `text` is left out, and line breaks in the subject are flattened. Content sends have no default expiry; pass `expires_in` for codes.
- `scripts/pilot-setup.mjs` sets up a module end to end (domain check, module, API key, webhook) and prints the values the module needs. See `docs/pilots/myfrequentrewards-otp.md`.
- The same `idempotency_key` never sends twice. OTP templates expire after 5 minutes by default (`expires_in`); expired messages are dropped, never sent late.
- Suppressed addresses (hard bounces, manual) are recorded as `suppressed` and not sent. Paused modules refuse new sends and hold their queue.
- The delivery worker hands mail to the SMTP relay, DKIM-signed with the domain's key. `accepted` means the relay took it; temporary errors retry at 1, 5, 15, 30, 60, 120, 240 and 480 minutes; "user unknown" rejections fail and suppress the address.
- Keys can be limited to IP ranges; only a hash is stored.

## Managing modules from the web app
With live mode on, **Transactional Emails** in the web app manages modules for real: create modules, issue and revoke API keys (shown once), edit templates with a sandboxed preview, set the webhook (secret shown once) and see its deliveries, search the message log by recipient and status with each message's event timeline, send a real test email, pause and resume, and edit the suppression list.
- API additions: `GET /orgs/:org/modules/:id/messages?status=&q=&before=`, `GET /orgs/:org/modules/:id/messages/:messageId`, `POST /orgs/:org/modules/:id/test-send` (owner, admin or developer; audited; same limits, suppression and pause as `/v1/send`).
- The log never returns message bodies, and digits in OTP-template subjects are masked, so one-time codes aren't visible to people reading logs.
- Browser test: `apps/cloud-web/e2e/live-modules.mjs`.

## Mailboxes and aliases
Owners and admins create mailboxes (`/v1/orgs/:org/mailboxes`) and aliases (`/v1/orgs/:org/aliases`) on verified domains; everyone in the organisation can see them.
- Passwords are stored as `{SHA512-CRYPT}` with 100,000 rounds, the format Dovecot checks itself. A generated password (20 characters, no look-alikes) is shown once; a typed one is never echoed back.
- Suspending a mailbox stops sign-in and delivery immediately; deleting stops them and leaves stored mail on the server for the hosting team.
- `postmaster@`, `abuse@`, `mailer-daemon@` and `bounces@` can't be mailboxes but can be aliases. Addresses are unique across mailboxes and aliases.
- Postfix and Dovecot read four views (`mail_domains`, `mail_users`, `mail_alias_map`, `mail_sender_logins`) with a read-only database user: see `docs/infrastructure/mail-servers.md`. The test suite signs in to a real Dovecot through them when Dovecot is installed.
- `MAIL_IMAP_HOST` and `MAIL_SMTP_HOST` are shown to people as their mail app settings.

## Campaigns
Newsletters and announcements to contact lists, sent through a module (its verified sender, DKIM and limits). Needs `PUBLIC_API_URL`; `GET /v1/meta` reports `campaigns`.
- Lists (`/v1/orgs/:org/lists`): add one person or import a CSV (email column, optional name or first/last name; up to 50,000 rows and 5 MB). Both require confirming consent, and each membership records where consent came from. People who unsubscribed stay unsubscribed: imports and staff can't sign them up again. Deleting a list deletes contacts that are in no other list.
- Campaigns (`/v1/orgs/:org/campaigns`): drafts with `{{first_name}}`, `{{name}}`, `{{email}}` and `{{unsubscribe_url}}`; without the last one an unsubscribe footer is added. Test send, send now or schedule, unschedule, cancel (emails not yet handed over are not sent), duplicate. Only drafts can be edited or deleted.
- Sending: a worker queues recipients in batches within the module's hourly and daily limits, which campaigns share with transactional mail; suppressed addresses are skipped. Each email has `List-Unsubscribe` and `List-Unsubscribe-Post` (RFC 8058 one-click).
- Contact fields: CSV columns other than email/name become fields (`contacts.attributes`, used as `{{field_country}}` and in segments); a `timezone` column sets the contact's IANA time zone (checked against PostgreSQL's list). `GET/PATCH /v1/orgs/:org/contacts/:id` edits name, time zone and fields.
- Segments (`/v1/orgs/:org/segments`): rules on details (email, domain, name, time zone, any field: is/contains/starts with/set/empty/greater/less), email activity (received/opened/clicked/bounced in N days), another list, and when they joined; match all or any. `POST segments/preview {listId, match, rules}` counts who matches. Rules compile to parameterised SQL. A campaign keeps the segment's rules as they were when it was scheduled.
- Opens and clicks (`track`, on by default): links go through `/v1/t/c/:token?u=&s=` (HMAC over the message and URL, so it can't redirect elsewhere); a 1×1 image at `/v1/t/o/:token.gif` marks opens. First open and click are stored on the message (`opened_at`, `clicked_at`).
- A/B tests: `variants` (versions B–D) and `abTest {percent 5–50, metric opens|clicks, waitHours}`. A stable random sample of the audience is split evenly; after the wait the best rate among accepted emails wins (ties to the earlier version) and everyone else gets it. `POST campaigns/:id/winner {version}` decides early. Needs at least 5 people per version in the test group.
- Time-zone sending: `schedule {localTime: "2027-01-01T09:00", fallbackTimezone}` sends at that wall-clock time in each contact's zone (the fallback for contacts without one), from UTC+14 to UTC−12. Not combined with A/B tests.
- Unsubscribe links (`/v1/unsubscribe/<message id>.<hmac>`): opening the link only asks, so link scanners can't unsubscribe people; the button or a mail app's one-click POST does.
- Results: emails made, waiting, accepted by the relay, bounced, marked as spam, unsubscribed, not sent. Opens and clicks aren't tracked.
- `CAN.manageCampaigns`: owners, admins, developers and members (not billing).

## Automation
Emails that go out by themselves (`/v1/orgs/:org/automations`). Each automation sends through one module.
- Starts: when someone joins a list (adds and imports), or when an application posts an event: `POST /v1/events {event, email, name?, data?}` with a module API key (`Authorization: Bearer smk_…`). Draft and paused automations start nobody.
- Steps, in order (up to 50): email to the person (with one-click unsubscribe) or to a team address (no unsubscribe link); wait minutes, hours or days; check; set a contact field; end.
- Checks branch: still subscribed, event data field equals, contact field equals, opened or clicked an email from this workflow. `yes` and `no` each go to `next`, a later step (index from 0), `stop` or `end`. Defaults (`yes: next`, `no: stop`) keep the old behaviour. Branches can only jump forward, so every workflow ends. Open/click checks need `track` on and an earlier email to the person.
- `track` (default on): emails to the person get click tracking and an open pixel, like campaigns.
- `POST automations/from-text {text}`: SampMail's own model server (AI_BASE_URL) turns a description into a draft (name, trigger with the list matched by name, steps). The answer is checked against the same rules and returned with notes; nothing is saved. Counts as an AI request (`task = workflow`).
- Placeholders: `{{first_name}}`, `{{name}}`, `{{email}}`, `{{unsubscribe_url}}`, contact fields (`{{field_country}}`), plus any event data (`{{panel_id}}`).
- Once per person by default. Unsubscribing stops the person: from the list for list automations, or from that automation only for event automations (their other mail isn't suppressed). Suppressed addresses are skipped.
- Emails share the module's hourly and daily limits; when there's no room, or the module is paused, the step waits 5 minutes and tries again.
- Pause to edit; people already in it carry on from the same step number. Each person's history is kept (`/runs/:id`), and a team member can stop someone.

## Shared inboxes
Addresses like support@ that the team answers together (`/v1/orgs/:org/inboxes`, `/v1/orgs/:org/conversations`).
- Owners and admins add an inbox on a verified domain (the address can't also be a mailbox or alias), set its name, signature and hourly sending limit (default 200), or delete it. Owner, admin, developer and member work in them; billing-only members don't see them.
- Postfix hands each message to `POST /v1/relay/shared?rcpt=…` (Bearer `RELAY_INBOUND_TOKEN`, raw `message/rfc822`, up to 40 MB; see the hosting guide §6). The same `Message-ID` arriving twice is stored once.
- Threading: a message that answers one in a conversation (`In-Reply-To`/`References`) joins it; otherwise the same sender with the same subject (ignoring Re:/Fwd:) in the last 30 days; otherwise a new conversation. New mail reopens a conversation, except automatic replies (`Auto-Submitted`). Mail marked `X-Spam: Yes` goes to Spam.
- Conversations: open, waiting on customer (pending), closed, spam; assignee, tags, internal notes, attachments (up to 25 MB per message, always downloaded, never shown inline), the customer's earlier conversations.
- Replies and new emails go through the delivery worker as the inbox (DKIM for its domain, its own `Message-ID`, `In-Reply-To`, `References`, optional Cc on the envelope too), quoting the customer's last message, with the signature. They count toward the inbox's hourly limit; addresses that hard-bounced before are refused. The delivery report counts them as "shared_inbox".

## Billing (SampMail Cloud only)
Plans, usage limits and GST invoices (`/v1/plans`, `/v1/orgs/:org/billing`). On SampMail Core (`SAMPMAIL_PRODUCT=core`) none of this applies: nothing is limited or invoiced.
- Plans are rows in `plans` (migration 011). Starter ₹99 and Business ₹249 per user a month are **placeholder prices** (`price_confirmed = false`) until Frequent Research confirms them; Enterprise is by agreement. Prices are in paise.
- A new organisation gets a 14-day Business trial with 5 seats and 1,000 app/campaign/automation emails. Afterwards it must choose a plan or sending, campaigns, automation, shared inboxes and new mailboxes stop (402 `plan_blocked`). Existing mail keeps working.
- Limits: mailboxes ≤ seats (402 `plan_seats`), mailbox size ≤ the plan's quota (400 `plan_quota`), features per plan (402 `plan_feature`), and emails sent by modules, campaigns and automation per period (429 `plan_limit`; SampMail's own system mail and people's own mailboxes aren't counted). Campaigns and automation wait instead of failing when the allowance runs out.
- Choosing a plan needs billing details (legal name, address, state, email, optional GSTIN with its check character verified; the GSTIN's state must match). Starting invoices the first month; upgrades are prorated and invoiced at once; downgrades and fewer seats start at the period end. Cancel takes effect at the period end.
- Invoices: `SM/26-27/00001` style numbers per financial year (IST), SAC 998315, CGST+SGST 9%+9% when the buyer is in the seller's state, otherwise IGST 18%. Due in 7 days. Unpaid past the due date → past due; 14 days later → suspended (sending stops) until paid.
- Paying an invoice (`src/billing/payments.ts`), three ways, each offered only when configured:
  - **Online** through Razorpay (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`): `POST …/invoices/:id/online` creates an order for the full amount; the browser opens Razorpay Checkout; `POST …/online/verify` checks the checkout signature and then asks Razorpay itself that the payment is captured for that order and amount (capturing an authorised one) before marking the invoice paid. Set the Razorpay webhook to `PUBLIC_API_URL/v1/payments/razorpay/webhook` (events `payment.captured`, `order.paid`, `payment.failed`) so payments are confirmed even if the person closes the page; webhooks are checked against `X-Razorpay-Signature`. Another gateway is a new class implementing `PaymentGateway`.
  - **UPI** to `SELLER_UPI_ID`: the app shows a QR code (`upi://pay` with the amount and invoice number).
  - **Bank transfer** to `SELLER_BANK_DETAILS`.
  - A UPI ID or bank account doesn't tell SampMail that money arrived, so for those the customer enters the reference (UTR; 12 digits for UPI) with `POST …/invoices/:id/claim`, and platform admins confirm or reject it (`GET /v1/platform/payments`, `POST /v1/platform/payments/:id/decision`) after checking the bank statement. A claim never marks an invoice paid by itself; a reference can't be used twice.
  - Platform admins (`PLATFORM_ADMIN_EMAILS`, MFA required) can still record any other payment with `POST /v1/platform/invoices/:id/paid {reference}` or cancel an invoice with `.../void {reason}`.
- A background job (every minute) ends trials, renews periods, applies scheduled changes and marks overdue invoices.
- Seller details come from `SELLER_LEGAL_NAME`, `SELLER_GSTIN`, `SELLER_ADDRESS`, `SELLER_EMAIL`, `INVOICE_PREFIX` and `SELLER_BANK_DETAILS`; without them no invoices can be issued and the app says so.

## Resellers (SampMail Cloud only)
Partners who sell SampMail under their own brand (`/v1/orgs/:org/reseller`).
- An organisation's owner applies with a brand name, colour, support email and optionally its own web address (e.g. `mail.partner.in`). Platform admins approve or suspend with `POST /v1/platform/resellers/:org/status {status}` (MFA required); `GET /v1/platform/resellers` lists applications.
- An approved reseller on an active paid plan creates client organisations (`POST /reseller/clients {name, ownerEmail, planId, seats, clientPricePaise?}`). The owner gets an invitation naming the reseller's brand. The reseller's owners and admins act as admins inside every client (they appear in `GET /v1/me` with `managed_by`), without being listed as the client's members.
- Wholesale prices per seat per month are in `plans.reseller_price_paise`: Starter ₹79, Business ₹199, both **placeholders**. Enterprise isn't resold.
- A client's period follows its reseller's. Adding a client or raising its plan/seats is invoiced to the reseller at once for the rest of the period; lowering waits for the period end. Each month the reseller's invoice has its own plan plus one line per active client. Clients never get SampMail invoices and can't change their plan (409 `managed_by_reseller`).
- `PUT /reseller/clients/:id {status: "suspended"}` pauses a client (sending and new mailboxes stop; it's still billed). If the reseller is suspended by the platform team, or its own subscription is suspended, cancelled or expired, its clients stop too, with a message naming the reseller's support email.
- `clientPricePaise` is only the reseller's own record, for the margin shown in the app.
- `GET /v1/brand?host=…` (public) returns the brand of the active reseller using that web address, or `{ brand: null }`. The web app uses it to show the brand name and colour and to replace self sign-up with "ask for an invitation". Pointing the reseller's address at the web app (DNS and TLS) is a hosting step.

## Super admin (Cloud and Core)
For SampMail's own platform team: people whose email is in `PLATFORM_ADMIN_EMAILS` and who use MFA (`/v1/platform/…`; `GET /v1/me` has `platformAdmin`). Every action is in the audit log.
- `GET overview`: organisations, people (and how many use MFA), mailboxes, domains, senders; emails in the last 24 hours with bounce and spam-report rates, the waiting queue and its oldest email, 7 days per day, the busiest organisations. On Cloud also monthly recurring revenue (direct customers at list price, resellers' clients at wholesale), trials, unpaid and overdue invoices, payments in the last 30 days, resellers waiting for approval.
- `GET orgs?q=&page=` searches by name, short name, domain or a member's email; `GET orgs/:id` shows members, domains, senders, usage, invoices and recent activity.
- `POST orgs/:id/suspension {suspend, reason}`: a suspended organisation's people can still sign in and read mail, but nothing is sent: API and SMTP sends, campaigns, automation and shared inbox replies are refused with the reason, queued emails are held (sent after restoring, unless they expire), and its mailboxes drop out of `mail_sender_logins`, so Postfix refuses their outgoing mail.
- Cloud: `PUT orgs/:id/plan {planId: "enterprise", seats}` for plans by agreement (no self-serve invoice), `POST orgs/:id/trial {days}` to extend a trial.
- `GET users?q=`, `POST users/:id/disabled {disable}`: disabling signs the person out everywhere and blocks sign-in (you can't disable yourself).
- Cloud: `GET plans`, `PUT plans/:id` to set list and reseller prices, mark them confirmed (customers stop seeing "to be confirmed"), mailbox size, monthly emails and features. New prices apply to new choices at once and to existing customers from their next renewal; issued invoices don't change.
- Invoices (`/v1/platform/invoices`) and resellers (`/v1/platform/resellers`) are described above.

## Passkeys
WebAuthn passkeys (fingerprint, face, screen lock or security key) via @simplewebauthn/server.
- Add one in Settings (`/auth/passkeys/options` then `POST /auth/passkeys`); passkeys must be discoverable and verify the user (biometric or PIN), so a passkey alone is two factors.
- Sign in with no email or password (`/auth/passkey/options` then `POST /auth/passkey`), or use one instead of the authenticator code after a password (`/auth/mfa/passkey…`). A passkey session counts as MFA for organisations that require it; `GET /me` shows `signedInWith`.
- Challenges are random, single-use and expire after 5 minutes; the signature counter is checked; the passkey's user handle must match its owner; disabled users can't use them.
- The browser origin must be in `CORS_ORIGINS` (or be `WEB_APP_URL`); the passkey belongs to that origin's host name (the relying party ID), so the web app must be on a real host name with HTTPS (localhost is allowed for development). IP addresses are refused.
- Removing a passkey asks for nothing more than an active session and is written to the audit log.

## Single sign-on (OpenID Connect)
One identity provider per organisation: Microsoft Entra ID, Google Workspace, Okta, Keycloak, Zoho or anything that speaks OpenID Connect (openid-client).
- Owners and admins set it up in Settings: issuer, client ID, client secret (encrypted at rest, never returned), and which of the organisation's **verified** domains use it. The redirect URI to register at the provider is `PUBLIC_API_URL/v1/auth/sso/callback`, so SSO needs `PUBLIC_API_URL`. Saving reads the provider's discovery document, so typos show up at once.
- Sign-in: the web app sends the email to `/auth/sso/start`; the browser goes to the provider (authorisation code flow with PKCE, state and nonce, 10 minutes); the provider returns to the API, which checks the ID token (signature, issuer, audience, expiry, nonce), and the browser goes back to the web app with a one-time code (2 minutes) that `/auth/sso/exchange` swaps for a session. Session tokens never appear in an address.
- Only emails on the organisation's own verified domains are accepted from its provider (`email`, or `preferred_username` for Entra ID); `email_verified: false` is refused.
- New people join with the chosen role (member, developer or billing), or need an invitation first; an open invitation is accepted with its role. People who only use SSO have no password.
- "Provider asks for a second step": SSO sessions then meet "require MFA" in that organisation only.
- "SSO is the only way in" (owners only): password and passkey sign-in are refused for those domains, except for the organisation's owners, so a provider outage can't lock everyone out.
- Failures go back to the web app as a short code (expired, denied, provider, domain, not_invited, disabled, unverified_email) and are written to the audit log; nothing from the provider is shown in the page.
- `SSO_ALLOW_HTTP_ISSUERS=true` allows providers on plain http: local testing only.

## Single sign-on (SAML 2.0) and provisioning (SCIM 2.0)

The same SSO connection can use SAML instead of OpenID Connect (`protocol: "saml"`); domains, join role, "provider MFA" and "SSO is the only way in" work the same. Full set-up steps per provider, the security checks and the SCIM behaviour are in [docs/sso-saml-scim.md](../../docs/sso-saml-scim.md). In short:

- SampMail is one SAML service provider per organisation: entity ID `PUBLIC_API_URL/v1/auth/saml/<org>/metadata`, ACS `.../acs`. SP-initiated only; the provider's details come from its metadata URL, pasted metadata XML, or entity ID + sign-in URL + certificate.
- Answers must be signed (Response or Assertion) by a saved certificate, come from the saved entity ID, name this organisation's SampMail as audience, answer an open request (InResponseTo, 10 minutes, used once), and be in date; assertion IDs are remembered so they can't be replayed. Validation is node-saml + xml-crypto. Requests and seen assertions live in PostgreSQL, so any API server can take the answer.
- SCIM: per-organisation bearer tokens (hashed, shown once, up to 5). Users on the organisation's verified domains only. `active: false` removes the membership (role remembered), ends every session, suspends their mailbox in that organisation and refuses SSO until switched back on. Groups can be given a role in Settings; owners are never changed by provisioning.
- Both are part of the `sso` feature: the platform switch and the plan's `sso` flag cover them.

## AI Centre (own models only)
Writing help through SampMail's own model server: vLLM's OpenAI-compatible API at `AI_BASE_URL` (see docs/infrastructure/ai-server.md). Addresses of hosted AI services (OpenAI, Anthropic, Google, Azure OpenAI, Groq, Together, Mistral, Cohere, OpenRouter, AWS…) are refused at start-up, as the master spec requires. Without `AI_BASE_URL` the AI Centre says the model server isn't connected; nothing pretends.
- `POST /v1/orgs/:org/ai/write {task, text?, tone?, language?, instructions?, conversationId?, useKnowledge?}`: tasks `draft` (from notes), `rewrite`, `shorten`, `subjects` (five options), and for shared inbox conversations `summarise` and `reply`. Email text goes to the model between tags with an instruction to treat it as material, not instructions; internal notes are never sent. Answers are suggestions shown to a person; nothing here sends email.
- Replies use the knowledge base: the customer's latest message is searched (PostgreSQL full-text search, no GPU needed) and articles that match about as well as the best one are given to the model; the answer lists them as `sources`.
- `GET/POST/PUT/DELETE /v1/orgs/:org/kb/articles` (search with `?q=`): any member reads; owner, admin, developer and member write; up to 2,000 articles.
- Each request is counted in `ai_requests` (task, model, tokens, time, success); what was asked or answered isn't stored. `AI_MONTHLY_REQUESTS_PER_ORG` (default 2,000) caps each organisation per month (429 `ai_limit`). Owners and admins can turn AI off (`PUT /ai/settings {enabled}`). A model server that fails or exceeds `AI_TIMEOUT_MS` gives 502 `ai_unavailable` with a plain message.

## Template Studio
Block-built email designs (`/v1/orgs/:org/designs`), kept with their version history. The web app renders blocks with `packages/email-builder`; the API stores and checks them.
- Blocks are validated on save: known block types only, colours as #RRGGBB, links and picture addresses https:// or a `{{placeholder}}`, up to 60 blocks.
- `PUT /designs/:id` needs `baseVersion`, the version the editor started from. If someone saved in between, the answer is 409 `changed` naming who, so nobody overwrites another person's work. Saving without changes adds no version.
- `GET /designs/:id/versions/:v`, `POST /designs/:id/versions/:v/restore` (saved as a new version), `POST /designs/:id/duplicate`. The latest 100 versions are kept.
- Any member reads; owner, admin, developer and member edit. Saves, creations and deletions are in the audit log.
- Using a design happens through the existing endpoints, from the editor: a test send (`modules/:id/test-send` with the rendered content and sample data), a campaign draft (`campaigns`, which only fills `{{first_name}}`, `{{name}}`, `{{email}}`, `{{unsubscribe_url}}`), or an app template (`PUT modules/:id/templates/:slug`; a design with an OTP block becomes an `otp` template). Campaigns and app templates are copies: later edits to the design don't change them.

## Delivery report
`GET /v1/orgs/:org/reports/delivery?days=1..90&moduleId=&tz=Asia/Kolkata` (any member). Built from SampMail's own message records:
- Totals by outcome, handed over (the relay accepted it; bounces and spam reports arrive afterwards), bounce rate ((bounced + failed) / attempted) and spam-report rate (complaints / handed over).
- Per day in the reader's time zone, top 15 receiving domains, bounce/failure reasons grouped by enhanced status code with a recent example, where emails came from (apps, campaigns, automation) and the suppression list by reason.
- Warnings once at least 100 emails were handed over: spam reports at 0.1% (warn) and 0.3% (danger, the line where Gmail and Yahoo start rejecting bulk mail), bounces at 2% and 5%, and a large waiting backlog.
- Not measured: inbox vs spam placement. Opens and clicks are counted per campaign and automation when tracking is on.

## Delivery intelligence
Built only from SampMail's own history, no outside service.
- `GET /v1/orgs/:org/campaigns/:id/prediction`: before sending, a forecast of expected bounces and spam-report risk per receiving domain, from the last 90 days of results, sender DNS checks (SPF/DKIM/DMARC), role addresses in the list, warm-up room and active throttles, with how long the send will take.
- Self-healing guard (runs every minute in the API): holds a campaign when bounces pass 8% (after 100 handed over) or spam reports pass 0.3% (after 200), pauses an automation over 10% bounces (after 50), and throttles a receiving domain for 60 minutes when 25% of the last 20+ attempts fail. Every action is logged. `POST campaigns/:id/resume` lets a held campaign carry on; `DELETE modules/:id/throttles/:domain` ends a throttle.
- Warm-up: `POST modules/:id/warmup {enabled}` caps a sender at a rising daily schedule (50, 100, 200 … 50,000 per 24 hours) that moves up a step each day it sends. Campaigns and automation wait when the day's room is used up.
- `GET /v1/orgs/:org/reports/health`: senders with warm-up progress, held campaigns, paused automations, throttles and the action log (Delivery screen).

## Webmail
People read and send their mailbox's email in the web app ("My Email"). Set `WEBMAIL_IMAP_HOST` and `WEBMAIL_SMTP_HOST` (with ports and TLS mode, see `.env.example`) to switch it on; `GET /v1/meta` reports `webmail: true`.
- `POST /v1/webmail/login {address, password}`: the mailbox must be active in SampMail, and Dovecot checking the password over IMAP is the sign-in. The answer is an `smw_` token, sent back in the `x-webmail-session` header (separate from SampMail sign-in). Sessions end after 2 hours idle or 12 hours, on close, or as soon as Dovecot refuses the password (changed, suspended or deleted mailbox).
- The mailbox password is kept only encrypted with a key made from the server secret *and* the session token, and only the token's hash is stored, so the database plus the server key can't recover it.
- Folders, message list (50 per page, newest first, search), read (marks read), attachments (always downloaded, never opened inline), flag/unread, delete to Trash then for good, send/reply/forward through SMTP with the mailbox's own login, a copy saved in Sent.
- Writing: files attached as base64 (`attachments`, up to 20 files and `WEBMAIL_MAX_ATTACHMENT_MB`, default 7 MB), and `include` to keep attachments from a stored message without re-uploading them (forwarding, editing a draft). `POST /v1/webmail/drafts` saves to Drafts (Bcc kept) and replaces the previous version when given `draftUid`; sending with `draftUid` removes the draft.
- The web app shows HTML mail in a sandboxed frame with no scripts, and removes internet pictures, backgrounds and styles until the reader chooses "Show pictures".
- Writing is in an HTML editor with a ribbon like desktop mail apps: font, size, bold/italic/underline/strikethrough, sub/superscript, font colour, highlight, styles (headings, quote, code), bullets and numbering, indent, alignment, links (Ctrl+K), pictures (from the device, pasted, dropped, or a web address), tables (Tab moves between cells), a horizontal line, the signature, and an HTML code view. Formatting is written as inline styles so it looks the same in every mail app. Reply, Reply all and Forward keep the original underneath, formatted, under a From / Sent / To / Cc / Subject block; its internet pictures aren't loaded while writing (so the sender can't tell it was opened) and are put back when sending. Pasted and quoted HTML is cleaned before it goes into the editor (no scripts, frames, forms, style sheets or event handlers).
- `html` on send, schedule and drafts: the server cleans it again (sanitize-html), turns pictures in it (`data:` URLs) into inline `cid:` attachments, which count toward the attachment limit, and makes the plain-text part from it when `text` is empty.
- Not yet: automatic draft saving.

### Signature, rules and automatic reply
`GET /v1/webmail/settings`, `PUT /v1/webmail/settings/signature {text, html, onNew, onReplies}`, `PUT …/rules {rules}`, `PUT …/vacation {enabled, subject, text, start, end, days}` (webmail session).
- The signature is written in the same HTML editor (fonts, colours, a logo, links; up to 300 KB) and added by the web app to new messages and/or replies and forwards, and from the ribbon's Insert → Signature. The server cleans it and keeps a plain-text copy.
- Rules (up to 100, run in order): conditions on From, To/Cc, Subject, any header, or size, matching all or any; actions move or copy to a folder (made if missing), mark read, flag, forward (keeping a copy or not), delete, stop. The automatic reply has optional first and last days, answers each sender once every 1 to 30 days, answers mail to the mailbox and to every alias that delivers to it, and never answers mailing lists, bulk or automatic mail.
- Both are kept as data and written to the mail server as one Sieve script (`sampmail`) over ManageSieve with the mailbox's own password, so Dovecot applies them on delivery whatever app people read mail in. Set `WEBMAIL_SIEVE_HOST` (port 4190, STARTTLS by default). Nothing is saved unless the mail server accepted the script; a script the server rejects is shown with its error. Without ManageSieve the API answers `rules_unavailable` and `GET /v1/meta` reports `webmailRules: false`.
- Everything people type is escaped into Sieve strings (tested), header names are letters, digits and dashes only.
- Tested against a real Dovecot 2.3 with Pigeonhole: mail delivered over LMTP is filed, flagged, forwarded and answered (`test/e2e/mail-settings.test.ts`, browser test `apps/cloud-web/e2e/live-mail-settings.mjs`).

### Send later and snooze
- `POST /v1/webmail/schedule` (same body as `/send` plus `sendAt`, a minute to a year ahead). The message is built at once (attachments included), kept encrypted with the server key, and a worker hands it to the outgoing relay (`SMTP_RELAY_HOST`) when due, DKIM-signed with the domain's key, with Bcc removed and the Date set to the sending time. Temporary relay errors retry after 1, 5, 15 and 60 minutes; a refusal shows as "Not sent" with the server's answer. Suspended mailboxes and unverified domains don't send. The content is deleted once sent.
- `GET /v1/webmail/scheduled` lists waiting, failed and recently sent messages; `POST /v1/webmail/scheduled/:id/cancel` stops one and puts it back in Drafts (with Bcc) to edit.
- `POST /v1/webmail/messages/:uid/snooze {folder, until}` moves a message to a `Snoozed` folder; the worker moves it back to its folder, unread, at that time. `GET /v1/webmail/snoozed`, `POST /v1/webmail/snoozed/:id/return` (bring it back now).
- Both finish while the person is signed out, so SampMail reaches the mailbox through a Dovecot master user (`MAIL_MASTER_USER`, `MAIL_MASTER_PASSWORD`): to bring snoozed mail back and to put a scheduled message's copy in Sent. Without it snoozing is off (`snooze_unavailable`) and scheduled messages are still sent, without a copy in Sent. `GET /v1/meta` reports `webmailSchedule` and `webmailSnooze`.
- Tested against a real Dovecot with a master user (`test/e2e/webmail-later.test.ts`, browser test `apps/cloud-web/e2e/live-later.mjs`).

## Contacts, calendars and tasks (CardDAV / CalDAV)
Every mailbox has an address book (`contacts`), a calendar (`calendar`, events) and a task list (`tasks`), stored in `dav_collections` / `dav_objects`. Phones and mail apps sync them over **CardDAV** (RFC 6352) and **CalDAV** (RFC 4791) at `/dav/` (with `/.well-known/carddav` and `/.well-known/caldav` redirects), signing in with the mailbox address and mailbox password (HTTP Basic; serve it over HTTPS only). The web app edits the same data, so a change on either side shows on the other.
- Supported: discovery (current-user-principal, home sets), PROPFIND, GET/PUT/DELETE with ETags and If-Match / If-None-Match, addressbook-multiget/-query, calendar-multiget/-query with time ranges, **sync-collection** (RFC 6578, deletions included), MKCOL / MKCALENDAR / PROPPATCH (name, colour, description) and deleting collections. Two items in one collection can't share a UID. Items up to 2 MB.
- Cards and events written by phones keep every property SampMail doesn't edit (photos, addresses, alarms, attachments).
- Tested with real sync clients (vdirsyncer for CardDAV and CalDAV, python-caldav) and in `test/e2e/dav.test.ts`.
- Web app API (webmail session): `GET/POST /v1/webmail/contacts`, `PUT/DELETE /v1/webmail/contacts/:id`, `GET /v1/webmail/contacts/suggest?q=` (contacts, then colleagues in the same organisation, for the To field); `GET/POST/PATCH/DELETE /v1/webmail/calendars`; `GET /v1/webmail/events?from&to` (recurring events expanded: daily, weekly by day, monthly by date or nth weekday, yearly; INTERVAL, COUNT, UNTIL, EXDATE and moved occurrences; wall-clock times kept across daylight saving); `GET/POST/PUT/DELETE /v1/webmail/events/:calendar[/:id]`; `GET /v1/webmail/tasks`, `POST/PUT/DELETE /v1/webmail/tasks/:list[/:id]`.
- Inviting people to an event emails them an iCalendar invitation (`METHOD:REQUEST`, RFC 6047) from the mailbox through its own SMTP sign-in; moving it can send an update, and deleting sends a cancellation.

## Notes
Notes are kept in the mailbox itself, as messages in an IMAP folder called `Notes` (created on first use), in the format Apple Notes and other IMAP notes apps use (`X-Uniform-Type-Identifier: com.apple.mail-note`, one `<div>` per line, the first line is the title). So an iPhone or Mac with the mail account added shows and edits the same notes, and they're backed up, moved and imported with the rest of the mail. Editing replaces the stored message but keeps the note's `X-Universally-Unique-Identifier` and created date, as those apps expect.
- API (webmail session): `GET /v1/webmail/notes`, `GET /v1/webmail/notes/:uid`, `POST /v1/webmail/notes`, `PUT /v1/webmail/notes/:uid` (returns the new uid), `DELETE /v1/webmail/notes/:uid`. A blank title takes the first line of the text.
- Tested against real Dovecot in `test/e2e/notes.test.ts` and in the browser with `apps/cloud-web/e2e/live-notes.mjs`.

## Retention, legal hold and eDiscovery
For owners, admins and compliance officers (`compliance.manage`), with MFA on their account. Every change, search and export is written to the audit log. The API reaches mailboxes through the Dovecot master user (`MAIL_MASTER_*`).
- **Retention** (`GET/PUT /v1/orgs/:org/compliance/retention`, `{rules: [{folder: trash|junk|sent|all, days}]}`): `RetentionWorker` runs each organisation about once a day and deletes mail older than the limit, by internal date. "All" must keep mail at least 30 days and never touches notes or held mail. Mailboxes on hold are skipped.
- **Legal hold** (`GET/POST /v1/orgs/:org/compliance/holds`, `POST …/holds/:id/release`): `mailbox_holds` sets `lazy_expunge` in `mail_users`, so Dovecot keeps whatever a held person deletes in a read-only `Legal Hold` folder (hosting guide §5). Webmail doesn't list that folder, and a held mailbox can't be deleted.
- **eDiscovery** (`POST /v1/orgs/:org/compliance/search` with text/from/to/subject/since/before and optional mailboxIds; up to 200 mailboxes and 500 results): searches every folder, including mail kept by a hold. `POST /v1/orgs/:org/compliance/export` `{items}` returns the chosen messages as one mbox file (RFC 4155, `From ` lines in bodies quoted).
- Tested against real Dovecot set up as the guide says, in `test/e2e/compliance.test.ts` and `apps/cloud-web/e2e/live-compliance.mjs`.

## Importing mail from another provider
My Email → Mail settings → Import mail copies a person's mail from their old IMAP server (Gmail, Zoho, Yahoo, cPanel hosts…) into their mailbox: every folder (INBOX, Sent, Drafts, Archive mapped to this mailbox's own; `INBOX.` prefixes from Courier/cPanel removed), read/starred/answered marks, keywords and original dates. Trash, Junk and Gmail's All Mail / Starred / Important views are left out. The old mailbox is opened read-only and never changed.
- The old server's password is checked when the import starts (wrong passwords show straight away), kept sealed with the server key while it runs, and deleted when it ends.
- `ImportWorker` copies in the background through the Dovecot master user (`MAIL_MASTER_*`; without it, imports are off), a few minutes per turn, saving progress per folder (UIDVALIDITY + last UID), so it resumes after restarts and on any server. Messages whose Message-ID is already in the target folder are skipped, so running it again only brings what's new. Messages over 50 MB are skipped. Network errors retry after 1, 5, 15 and 60 minutes, then stop.
- The server name is resolved once and must be a public address (no internal networks); TLS or STARTTLS with a valid certificate is required. `MAIL_IMPORT_ALLOW_PRIVATE=true` lifts both, for tests or an old server on the same private network.
- API (webmail session): `GET /v1/webmail/imports`, `POST /v1/webmail/imports` `{host, port, tls, username, password}`, `GET /v1/webmail/imports/:id`, `POST /v1/webmail/imports/:id/cancel`.
- Tested against real Dovecot in `test/e2e/mail-import.test.ts` and in the browser with `apps/cloud-web/e2e/live-import.mjs`.

## S/MIME signing and encryption
My Email → Mail settings → Security (S/MIME): a person uploads their certificate as a `.p12`/`.pfx` file with its passphrase. The private key is kept sealed with a key derived (scrypt) from their mailbox password, so the server can only use it while they are signed in; it is never stored in the clear and never sent back.
- Compose has Sign and Encrypt boxes (defaults set in settings). Signing is detached (`multipart/signed`, SHA-256), so mail apps without S/MIME still show the text. Encryption is AES-256-CBC to every recipient plus the sender (so Sent stays readable), and needs a certificate for each recipient: compose lists who is missing and won't send until they're removed or Encrypt is turned off. Signed or encrypted mail can't be scheduled ("Send later" is hidden).
- Incoming mail is decrypted with the person's key and signatures are checked: the message shows a badge (signed and trusted, signed by an unknown authority, signature doesn't match, or encrypted). Trust uses the system's root certificates. When a valid signature's signer matches From, that certificate is kept, so replying encrypted just works.
- API (webmail session): `GET/POST/DELETE /v1/webmail/smime`, `PUT /v1/webmail/smime/prefs`, `GET /v1/webmail/smime/peers?addresses=` and `smime: {sign, encrypt}` on send. reading a message (`GET /v1/webmail/messages/:uid`) includes `smime` {signed, encrypted, valid, trusted, signer}.
- Checked against OpenSSL both ways (OpenSSL verifies and decrypts SampMail's mail; SampMail verifies and decrypts OpenSSL's) in `test/unit/smime.test.ts`, end to end with real Dovecot in `test/e2e/smime.test.ts`, and in the browser with `apps/cloud-web/e2e/live-smime.mjs`.

## Mailbox backups and ransomware recovery
On when `BACKUP_DIR` (durable storage, ideally a separate disk or a mounted object store) and the Dovecot master user (`MAIL_MASTER_*`) are set. The admin overview reports `available`.
- `BackupWorker` backs up each active mailbox on its organisation's schedule (`backup_policies`: every 24 hours, kept 30 days by default). Only new or changed messages are copied: each message is stored once by its SHA-256, encrypted with the organisation's key (`OrgKeys`, so customer-held keys cover backups too), and each backup is a manifest of folders and messages.
- New backups are locked for `immutable_days` (default 7): no one, owners included, can delete them; attempts are refused and audited (`backup.delete_refused`).
- Each backup is compared with the one before. If at least the set share of messages (default 30%) vanished, or 10+ messages and 20% were replaced by other content, a `security_alerts` row is raised, owners and admins are emailed, and the last good backup is locked for 90 days. Mailboxes under 20 messages are not judged.
- Restore (`backups.manage` + MFA): into a separate `Restored YYYY-MM-DD HH:MM/<folder>` folder, or in place (missing messages put back, nothing removed; a backup of the current state is taken first). Messages already there (same Message-ID and size) are skipped. `POST /v1/orgs/:org/backups/recover {before, target}` restores every mailbox from its last backup before a moment, for an attack on many mailboxes.
- Admin API: `GET /v1/orgs/:org/backups`, `PUT …/backups/policy`, `GET …/backups/mailboxes/:mb`, `POST …/mailboxes/:mb/run`, `GET …/snapshots/:id/folders`, `POST …/snapshots/:id/restore`, `DELETE …/snapshots/:id`, `POST …/recover`, `POST …/alerts/:id/resolve`, `GET …/jobs`.
- Mailbox owners (webmail session): `GET /v1/webmail/backups`, `POST /v1/webmail/backups` (back up now, once an hour), `GET …/:id/folders`, `POST …/:id/restore {folders}` (always into a separate folder), `GET …/:id/download?folder=` (mbox).
- Tested against real Dovecot in `test/e2e/backups.test.ts` and in the browser with `apps/cloud-web/e2e/live-backups.mjs`.

## Confidential messages
My Email → Write → "Send confidentially". The message (text and files) is stored on SampMail encrypted with the organisation's key (`OrgKeys`, so customer-held keys cover it) and never sent by email. Each recipient gets an email from the sender's own mailbox with a personal link (`WEB_APP_URL/#secure=smc_…`, only its SHA-256 is stored). Needs `WEB_APP_URL` and webmail.
- Recipients prove who they are with a one-time code emailed to that address (through SampMail's own email, `SYSTEM_MAIL_MODULE`), a passcode the sender gives them another way, or the link alone. Five wrong tries lock the link until the sender unlocks it. A correct code opens a 30-minute reading session.
- The sender sees every open, code request, wrong code, download and reply (`GET /v1/webmail/confidential/:id`), can withdraw it for everyone or one person, unlock a locked link, and change the expiry (1 to 90 days). `ConfidentialWorker` erases the content and replies when a message expires.
- Recipients can reply on the page; replies are stored encrypted and put in the sender's inbox through the Dovecot master user (`MAIL_MASTER_*`).
- Public API: `POST /v1/portal/start|code|verify {token, code?}`, then with header `x-portal-session`: `GET /v1/portal/message`, `GET /v1/portal/attachments/:index`, `POST /v1/portal/reply`.
- Tested in `test/e2e/confidential.test.ts` and `apps/cloud-web/e2e/live-confidential.mjs`.

## Security copilot
Security → Security copilot (`threats.manage`). `GET /v1/orgs/:org/security/copilot` returns numbered facts from the organisation's own data (detections, held mail, lookalike domains, backup alerts and coverage, key custody, two-step sign-in coverage of owners and admins, confidential-message lockouts, recent security changes) and plain checks worked out from them without AI. `POST …/copilot/ask {question, history}` answers with SampMail's own model server only (`AiService`, counted against the AI allowance); the model must cite facts as `[F3]`, citations to facts that don't exist are removed, and the cited facts are returned with the answer. Questions are audited. Tested with the stand-in model (`test/e2e/copilot.test.ts`, `apps/cloud-web/e2e/live-copilot.mjs`); real answer quality depends on the model you run.

## SMTP submission
For applications that can only send by SMTP. Set `SMTP_SUBMISSION_PORT` (usually 587), `SMTP_SUBMISSION_PUBLIC_HOST` and a certificate (`SMTP_TLS_KEY_FILE`, `SMTP_TLS_CERT_FILE`); the server refuses to start without one, and clients must use STARTTLS before signing in.
- Sign in with any username and a module API key as the password (keys limited to IP ranges stay limited).
- Every recipient becomes a normal message on that module: same limits, suppression list, DKIM, retries, webhooks and log. The module's sender address is always used, whatever the client puts in From.
- Limits and pauses answer 451 (clients retry later); the same Message-ID and recipient are never queued twice, so retries after a dropped connection are safe. Up to 50 recipients and 10 MB per message; attachments are refused for now (554).
- `GET /v1/meta` tells the web app whether SMTP is on and where, and whether password reset by email is available.

## Password reset and invitations
SampMail's own emails go through an ordinary module, so they're DKIM-signed, retried and logged like everything else. Create an organisation and module for them (for example `sampmail-ops/system`, sending from `no-reply@` a verified domain), then set `SYSTEM_MAIL_MODULE` and `WEB_APP_URL`.
- `POST /v1/auth/password-reset {email}` always answers the same way, whether or not the account exists; at most 3 emails per account per hour. Links work once, for 30 minutes. Accounts with MFA must also enter a code (5 wrong codes end the link). A reset signs out every device and emails a notice.
- `POST /v1/orgs/:org/invitations {email, role}` (owners and admins; only owners invite owners). Links work once, for 7 days, only for that email. Inviting again replaces the earlier link. Without email set up, the inviter gets the link to pass on. `GET`/`DELETE` list and withdraw.
- `POST /v1/invitations/lookup {token}` (public) and `POST /v1/invitations/accept {token}` (signed in as the invited email). Tokens travel in request bodies and in the link's `#fragment`, never in a URL path or query, so they stay out of server logs.
- Members can leave an organisation themselves (the last owner can't).

## Bounces, complaints and webhooks
- With `BOUNCE_DOMAIN` set, each message's return address is `bounces+<message-id>@BOUNCE_DOMAIN`, so a bounce identifies exactly one message.
- The relay posts bounce reports (DSN) and spam complaints (ARF feedback loops) to `/v1/relay/inbound`. "No such mailbox" bounces and complaints add the address to the suppression list; spam-policy rejections (5.7.x) don't, because the address is fine.
- Each module can set a webhook URL. Events: `message.accepted`, `.deferred`, `.failed`, `.expired`, `.suppressed`, `.bounced`, `.delayed`, `.complained`. Requests carry `SampMail-Signature: t=<unix>,v1=<HMAC-SHA256 hex of "<t>.<body>">`; reject timestamps older than 5 minutes. Failed calls retry from 1 minute up to 8 hours.
- Webhook URLs must be https and may not resolve to private or internal addresses (checked when saved and before every call; redirects aren't followed).

Postfix example for the relay (adjust paths):
```
# master.cf
sampmail-reports unix - n n - - pipe
  flags=Rq user=nobody argv=/usr/bin/curl -sf -X POST https://core-api.internal/v1/relay/inbound?rcpt=${recipient} -H "Authorization: Bearer RELAY_INBOUND_TOKEN" -H "Content-Type: message/rfc822" --data-binary @-
# main.cf
transport_maps = hash:/etc/postfix/transport      # contains:  bounce.yourdomain   sampmail-reports:
recipient_delimiter = +
```

## For the hosting team
Set `MAIL_SPF_INCLUDE` and `MAIL_MX_HOSTS` to the real mail servers, and `SMTP_RELAY_*` to the Postfix relay that should take outgoing mail. These are the values customers are told to publish in DNS. The mailbox for DMARC reports is set per domain in Super Admin. See `.env.example`.

```bash
cp .env.example .env          # fill in; SAMPMAIL_SECRET_KEY = openssl rand -base64 32
npm ci
npm run build -w @sampmail/core-api
DATABASE_URL=... npm run migrate -w @sampmail/core-api
npm start -w @sampmail/core-api
```
Or `docker compose up` in this folder (local development). CI builds and starts the production image on every change; the full deployment guide is [docs/infrastructure/deploy.md](../../docs/infrastructure/deploy.md).

### Running several API servers
The API can run on several servers behind a load balancer, all using the same PostgreSQL.
- **Background work** (email delivery, webhooks, campaigns, automation, billing) is queued in PostgreSQL and each job is claimed with `FOR UPDATE SKIP LOCKED`, so every server's workers can run at once without sending anything twice (tested with two servers racing over 60 emails). A job is queued in the same transaction that records it, so nothing is lost if a server stops. Set `RUN_DELIVERY_WORKER=false` on servers that should only answer web requests.
- **Sign-in limits** (wrong passwords per account and per network, wrong mailbox passwords, invalid API keys, floods of sign-ups, reset requests and SSO/passkey starts) are counted in Redis when `REDIS_URL` is set, so they add up across servers. Without it each server counts on its own, which is right for one server. If Redis stops answering, each server counts in its own memory until it's back and `/health` reports `redis: "unreachable"`; sign-in keeps working.
- Set `TRUST_PROXY` so the limits see people's real addresses rather than the load balancer's.
- Redis holds only short-lived counters: no persistence is needed, and it should not be reachable from the internet.

## Tests
- `npm test -w @sampmail/core-api`: unit tests (TOTP RFC vectors, password hashing, encryption, DNS checker, audit hashing).
- `TEST_DATABASE_URL=postgres://… npm run test:e2e -w @sampmail/core-api`: the whole API against a real PostgreSQL. **It drops the database's public schema**, so use a throwaway database. Add `TEST_REDIS_URL=redis://…` (a throwaway Redis; it is emptied) to include the shared sign-in limit tests.

## Not built yet
Online payment through a gateway.

## Using it from the web app
Build `apps/cloud-web` with `NEXT_PUBLIC_SAMPMAIL_API_URL=https://api.yourdomain` and set `CORS_ORIGINS` on the API to the web app's origin. Live mode turns on sign-in, MFA, organisations, the Domains screen and account security in Settings; other screens still show labelled simulated data. Without the variable the app runs as the simulated prototype. `apps/cloud-web/e2e/live-flow.mjs` tests the live flow in a browser.
