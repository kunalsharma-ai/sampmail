# SampMail admin manual

For people who run SampMail for an organisation (owners and admins), for resellers, and for SampMail's own platform team. Everyday use of mail, campaigns and AI is in the [user manual](user-manual.md). Installing the platform itself is in [infrastructure/deploy.md](../infrastructure/deploy.md).

## Contents

Part A: running an organisation

1. [First steps](#1-first-steps)
2. [Team, roles and access](#2-team-roles-and-access)
3. [Domains](#3-domains)
4. [Email accounts](#4-email-accounts)
5. [Shared inboxes and AI employees](#5-shared-inboxes-and-ai-employees)
6. [Sending from your apps](#6-sending-from-your-apps)
7. [Campaigns and delivery health](#7-campaigns-and-delivery-health)
8. [Developer Centre](#8-developer-centre)
9. [Your own mail servers and IP pools](#9-your-own-mail-servers-and-ip-pools)
10. [Security](#10-security)
11. [Compliance and privacy requests](#11-compliance-and-privacy-requests)
12. [Billing](#12-billing)
13. [Resellers](#13-resellers)

Part B: running the platform (Super Admin)

14. [Platform team](#14-platform-team)
15. [Organisations, people and plans](#15-organisations-people-and-plans)
16. [AI models](#16-ai-models)
17. [Monitoring and alerts](#17-monitoring-and-alerts)
18. [Backups and disaster recovery](#18-backups-and-disaster-recovery)
19. [Routine checks](#19-routine-checks)
20. [Reference documents](#20-reference-documents)

---

# Part A: running an organisation

## 1. First steps

1. Create your account and organisation (or accept the invitation your SampMail contact sent).
2. Turn on two-step sign-in for yourself (Settings → Security).
3. Add your domain (section 3) and wait for every check to pass.
4. Invite your team (section 2) and create mailboxes (section 4).
5. If your apps send mail, create a sending module (section 6).

The cards on **Home** lead through the same steps. The setup progress shows what is left.

## 2. Team, roles and access

**Settings → Team.**

- **Invite someone**: type their email and pick a role. They get an email with a link (you can also copy the link). Invitations expire if not accepted.
- **Roles.** Each role is a set of permissions:

| Role | Can |
| --- | --- |
| Owner | Everything, including other owners |
| Organisation Admin | Everything except changing owners |
| Finance Admin | Plan, billing details, invoices; audit log |
| Developer | Domains, sending modules, API keys, templates, campaigns, automations, shared inboxes |
| Employee | Campaigns, automations, templates, shared inboxes, AI writing help |
| Module Admin | Sending modules, keys, app templates, webhooks, suppressions |
| Domain Admin | Connect, check and remove domains |
| Mailbox Admin | Mailboxes, aliases, shared inboxes |
| Campaign Manager | Lists, campaigns, automations, templates |
| AI Administrator | AI on/off, usage, knowledge base |
| Security Administrator | Single sign-on, SCIM, the MFA rule, audit log |
| Compliance Officer | Read-only plus the audit log, retention, legal hold, eDiscovery and privacy requests |
| Support Executive | Answers shared inboxes |
| Infrastructure Admin | The organisation's own mail servers and IP pools, domains |
| Reseller Admin | Reseller programme and branding |

- **Custom roles**: Settings → Team → Roles → new role, then tick the permissions it needs.
- **Limited to particular things**: when inviting or editing someone, you can limit them to chosen modules, domains, mailboxes, campaigns, workflows or servers. A Mailbox Admin limited to one domain only sees that domain's mailboxes.
- **Remove someone** from Team the day they leave. Their sessions end at once.
- **Reset two-step sign-in** (the **Reset** button next to MFA "On") for someone who lost their phone and their recovery codes. Check it's really them first, for example by phone. They are signed out everywhere and emailed, sign in with their password and set up two-step sign-in again. You need two-step sign-in yourself, only owners can reset an owner, and you can't reset someone who also belongs to another organisation: SampMail support does that.
- Every change is in the **audit log** (Security).

## 3. Domains

**Domains → Add domain.**

1. Type the domain (for example `yourcompany.com`).
2. Add the TXT record SampMail shows to prove you own it, then press **Check**.
3. Add the MX, SPF, DKIM and DMARC records. Each one has a copy button. SampMail checks each record and shows a health score.
4. **Secure delivery (MTA-STS)**: start with **Testing**, read the TLS reports for a week or two, then choose **Enforce** so other servers only deliver over verified encryption. SampMail publishes the policy file; you add the `_mta-sts` and `_smtp._tls` TXT records and the `mta-sts` host record it shows.
5. Start DMARC at `p=none`, watch the reports, then move to `quarantine` and `reject`.

Removing a domain stops mailboxes and sending on it. You are asked to confirm.

## 4. Email accounts

**Email Accounts.**

- **New mailbox**: name, address, domain, storage quota. SampMail shows a password once (copy it) and the mail app settings to give the person.
- **New alias**: an extra address that delivers into an existing mailbox.
- **Suspend** stops sign-in and delivery without deleting mail. **Reactivate** undoes it.
- **Delete** removes the mailbox and its mail. It is refused while the mailbox is on legal hold.
- **New password** sets a new mailbox password for the person.
- **Recovery** adds the address the person's reset link goes to when they forget the mailbox password (you can also type it under New mailbox). It works once the link sent there has been opened. If one is replaced or removed, the old address is told. It appears only when SampMail's own email is set up (Super Admin → Services).
- **Mail apps** sets a mailbox up in the person's mail app. They type only the mailbox password; no file contains it.
  - Classic Outlook on Windows: a setup file (.prf) to open once.
  - Mail on iPhone, iPad and Mac: a setup file (.mobileconfig). Apple shows it as not signed.
  - Thunderbird for Android: a QR code to scan.
  - Thunderbird on a computer, Evolution, new Outlook, Outlook on Mac and phones, Gmail, Samsung Email and others have no setup file: the panel shows what to type.
  - The server name, ports and encryption come from Super Admin → Services → Webmail, under "Shown for mail apps". Set them first; if they change, people need a new file.
- Quota use is shown per mailbox.

## 5. Shared inboxes and AI employees

**Shared inboxes → Add a shared inbox**: an address (support@) and the people who answer it. Mail to it becomes conversations with status, assignment and tags. **Inbox settings** sets what happens after sending (close, keep open).

**AI employees** (AI Centre): give one a shared inbox, a knowledge base and a mode:

- **Suggest**: it drafts replies, a person approves each one. Start here.
- **Auto**: it replies itself to the kinds of mail you allow. Use only after weeks of good drafts.

Every action is logged and can be stopped at once. All AI runs on SampMail's own model servers.

## 6. Sending from your apps

**Transactional Emails** (also called sending modules). One module per app (for example the OTP sender of your website).

- **Overview**: sender address, status, today's sends.
- **API keys**: create a key (`smk_…`), shown once. Keep it on your server only. Revoke a key at once if it leaks.
- **Templates**: messages with variables like `{{code}}`.
- **Message log**: every message, its status and delivery steps.
- **Webhook**: a URL that gets signed delivery events (delivered, bounced, complained, opened, clicked). Check the signature with the secret shown.
- **Send a test**.

Apps send by REST (`POST /v1/messages`, see the [API reference](../api/README.md)) or SMTP submission (port 587 STARTTLS or 465 TLS, user = module, password = API key). Client libraries for Node, PHP and Python are in `packages/`.

## 7. Campaigns and delivery health

Campaigns are described in the user manual. Admins should know:

- **Suppressions** are shared by campaigns and automations. Unsubscribes, hard bounces, complaints and privacy erasures are never mailed again.
- **DeliveryGuard** checks every minute. It holds a campaign above 8% bounces or 0.3% complaints, pauses an automation above 10% bounces, and slows sending to a receiving domain that pushes back. Each action is listed under **Delivery Intelligence** with the reason.
- **Warm-up**: new sending domains and IPs start with a small daily limit that grows. Don't skip it: a cold IP sending thousands on day one gets blocked.
- **Delivery Intelligence** shows sends per day, results by receiving domain, bounce reasons in plain language and sender health.

## 8. Developer Centre

(Expert mode.)

- **Preflight and rendering**: checks an email (links, images, size, spam signals, authentication, accessibility) and shows how it renders in common mail apps before it goes out.
- **Trace a message**: every step from your app's request to your webhook.
- **Simulator**: a sandbox that returns any outcome (delivered, bounced, deferred, complaint) without sending real mail.
- **Replay failures**: resend failed webhook calls after fixing your endpoint.
- **SLA monitoring**: set objectives (for example 99% of OTPs delivered within 30 seconds) and get incidents when they are missed.

## 9. Your own mail servers and IP pools

(Expert mode, Infrastructure Admin.) **Mail Servers → Create a mail server** runs a ten-step wizard: server type, hosting and address, purpose, users, volume, storage, domains, security options, review and create. In **hosting and address**, pick the provider: the wizard then asks for that provider's inputs (region, additional IPs, IPv6, reverse DNS name, MX host name and anything the provider needs) and shows its port 25 policy and where to set reverse DNS. For a provider not in the list, choose **Other** and type its name and region.

1. SampMail makes an SSH key for this server. Put the public half in the server's `authorized_keys`.
2. **Checks** test SSH, sudo, the operating system, outbound port 25, reverse DNS (PTR), DNS records and blocklists. Fix anything red.
3. **Deploy** installs and configures Postfix, Dovecot, Rspamd, ClamAV, TLS certificates, monitoring and backups with Ansible. The server is shown as deployed only after the smoke test passes.
4. **Versions**: each deploy is a version. **Roll back** returns to an earlier one.
5. **Health** is checked every few minutes (services, queue, disk, certificate expiry, blocklists).

**IP pools** group sending IPs (for example one pool for OTPs, one for campaigns) so one kind of mail can't harm the reputation of another. If a relay goes down, sending fails over to another in the pool. Details: [server-wizard.md](../infrastructure/server-wizard.md).

## 10. Security

**Settings** (account security, SSO, provisioning) and **Security** (organisation-wide controls).

- **Require two-step sign-in** for everyone (Security Administrator).
- **Where you're signed in**: each person sees and ends their own sessions.
- **Single sign-on**: OpenID Connect or SAML 2.0 (metadata URL, pasted XML, or by hand). You can make SSO the only way to sign in for your domain. Guide: [sso-saml-scim.md](../sso-saml-scim.md).
- **Provisioning (SCIM 2.0)**: your identity provider creates, updates and removes people and groups automatically. Create a SCIM token and give it to the provider.
- **Audit log**: every admin action with who, when and from where. Entries are chained by hash, so changes to old entries are detectable.

## 11. Compliance and privacy requests

**Security** (needs the compliance permission and two-step sign-in, because these tools reach everyone's mail).

- **Retention**: delete mail older than a set number of days from Trash, Junk, Sent or all folders, about once a day.
- **Legal hold**: nothing in a held mailbox is lost. Deleted mail goes to a read-only "Legal Hold" folder, retention skips it, and the mailbox can't be deleted. Give a reason for the record.
- **eDiscovery**: search all mailboxes by sender, recipient, subject, text and date, including mail kept by a hold, and export the results as an mbox file.
- **Privacy requests**:
  - **Keep sent-mail records**: after the first period (default 90 days) the content of mail sent by your apps, campaigns and automations is cleared; after the second (default 400 days) the record is deleted.
  - **Export** a person's data when they ask what you hold (GDPR article 15, DPDP section 11). You get a JSON file with their contact record, lists and consent, mail you sent them, shared inbox conversations and automation history.
  - **Erase** a person's data when they ask (GDPR article 17, DPDP section 12). Type ERASE to confirm. It deletes their contact, conversations and automation history, anonymises sent-mail records, stops queued mail and blocks the address from future mail.
  - **Request log**: proof of each request, with the address stored only as a fingerprint.

Mail in their mailbox (if the person is one of your users) is handled with retention, eDiscovery export or mailbox deletion. The engineering assessment of GDPR and DPDP duties is in [gdpr-dpdp-assessment.md](../compliance/gdpr-dpdp-assessment.md).

## 12. Billing

**Billing** (Owner, Organisation Admin or Finance Admin).

- **Current plan**, **Usage** (mailboxes, emails sent, AI use) and **Add-ons** (extra storage, dedicated IPs and more).
- **Plans**: Starter, Business and Pro, monthly or yearly. Prices are shown in US$ worldwide (₹ with GST in India), with an estimate in your local currency.
- **Invoices**: GST tax invoices. Pay online (Razorpay), by UPI (ID and QR code) or by bank transfer. Bank and UPI payments are confirmed by SampMail's finance team.
- **Billing details**: legal name, address and GSTIN for invoices.

## 13. Resellers

Resellers sell SampMail under their own brand. The Reseller Admin sees **Reseller** in Billing: create client organisations, set the brand (name, logo, colours), see clients' usage, and act as admin inside their clients' organisations.

---

# Part B: running the platform (Super Admin)

## 14. Platform team

Accounts listed in `PLATFORM_ADMIN_EMAILS` are super admins. **Super Admin → Platform team** adds staff with a platform role: Infrastructure Admin, Finance Admin, Support Executive (look up only), Security Administrator or Compliance Officer. Every platform action needs two-step sign-in and is audit-logged.

## 15. Organisations, people and plans

**Super Admin** sections:

- **Overview**: mail in the last 24 hours, emails per day, busiest senders, unpaid invoices, recent activity.
- **Organisations**: search, open, see members and usage, **suspend** an organisation (stops sign-in and sending) or restore it. Under **Domains**, set the mailbox that gets each domain's DMARC reports; the domain's DMARC record then has to be updated in DNS.
- **People**: find any account and see its organisations and MFA status. **Reset** turns off someone's two-step sign-in (Security Administrator or super admin); every organisation they belong to sees the reset in its audit log.
- **Features**: switch features on and off for the platform and per plan with the coloured toggles.
- **Services**: webmail, the sender for SampMail's own email (password resets, invitations) and the spam checker. Changes apply at once, without a restart. Passwords are stored encrypted and never shown again.
- **Plans and prices** (Cloud): set prices for each plan and add-on (US$ and ₹). Changes apply to new invoices.
- **Seller and payments** (Cloud): the legal name, GSTIN and address on invoices, and the ways to pay: bank transfer, UPI and Razorpay. Secrets are stored encrypted and never shown again.
- **Payments to confirm**: confirm bank transfers and UPI payments. **Unpaid invoices** lists what is owed.
- **Hosting providers**: the providers offered in **Create a mail server**, with their regions, port 25 policy, reverse DNS help and the inputs the wizard asks for (add your own, such as a server ID; mark them required). Switch a provider off to stop offering it; one with servers can't be deleted. Details: [server-wizard.md](../infrastructure/server-wizard.md#hosting-providers).
- **Resellers**, **AI models** (section 16) and **Platform team** (section 14).

## 16. AI models

**Super Admin → AI models**: register model servers (chat, embedding, vision) by URL. Only SampMail's own servers are accepted; hosted AI services are refused. Keys are stored encrypted. **Evaluations** run built-in writing and search test suites (or your own) against a model before you switch to it. Setup guide: [ai-server.md](../infrastructure/ai-server.md).

## 17. Monitoring and alerts

The API serves Prometheus metrics at `/metrics` (bearer `METRICS_TOKEN`). Mail servers run node and Postfix exporters. `infrastructure/monitoring/` has Prometheus rules (19 alerts: API down, error rate, slow responses, mail queue lag, worker stopped, relay down, blocklisted IP, disk, certificate expiry, backup age and more), Alertmanager routing and two Grafana dashboards (API, mail servers). Setup: [monitoring.md](../operations/monitoring.md).

## 18. Backups and disaster recovery

- Mail servers back up mail and configuration nightly (`backup_keep_days`, default 14). Backup age is a metric with an alert.
- The database is backed up with `pg_dump` (or your provider's managed backups).
- `tools/dr/drill.mjs` restores a backup into a separate drill database and proves it works (sign-in, audit chains, DKIM keys decrypt). Run it monthly and after any backup change. [resilience-testing.md](../operations/resilience-testing.md).
- Keep `SAMPMAIL_SECRET_KEY` in two safe places. Without it, sealed secrets (DKIM keys, TOTP secrets, SSH keys) in a backup can't be read.

## 19. Routine checks

| How often | Check |
| --- | --- |
| Daily | Alerts in Alertmanager; DeliveryGuard actions; unpaid invoices and pending bank/UPI payments |
| Weekly | Blocklist status of sending IPs; TLS reports for domains in MTA-STS testing; failed webhooks; SLA incidents |
| Monthly | DR drill; review platform team and super admin list; `npm audit` results and SBOM from CI; certificate expiry dates |
| Quarterly | Load test (`tools/load`) after big changes; review retention settings; rotate DKIM keys yearly |

## 20. Reference documents

- Deploying SampMail: [infrastructure/deploy.md](../infrastructure/deploy.md)
- Mail servers and the wizard: [mail-servers.md](../infrastructure/mail-servers.md), [server-wizard.md](../infrastructure/server-wizard.md), [mta-sts.md](../infrastructure/mta-sts.md)
- Roles: [roles.md](../roles.md)
- SSO and SCIM: [sso-saml-scim.md](../sso-saml-scim.md)
- API reference: [api/README.md](../api/README.md) and `GET /v1/openapi.json`
- Monitoring: [operations/monitoring.md](../operations/monitoring.md)
- Resilience, load and DR: [operations/resilience-testing.md](../operations/resilience-testing.md)
- Accessibility: [operations/accessibility.md](../operations/accessibility.md)
- Privacy: [compliance/gdpr-dpdp-assessment.md](../compliance/gdpr-dpdp-assessment.md)
- Sampledge products: [sampledge/README.md](../sampledge/README.md)
