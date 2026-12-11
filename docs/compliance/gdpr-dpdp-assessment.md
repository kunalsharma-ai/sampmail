# GDPR and DPDP assessment

Last reviewed: 10 December 2026. Scope: the SampMail platform as built in this repository (core API, web app, mail servers set up by the server wizard, AI model server).

This is an engineering assessment. It maps what the software does to the duties in the EU General Data Protection Regulation (GDPR) and India's Digital Personal Data Protection Act 2023 (DPDP Act) with the DPDP Rules 2025. It is not legal advice. A lawyer should review it, together with the contracts and policies listed under "Open items", before launch.

## 1. Roles

| Who | GDPR role | DPDP role | Notes |
| --- | --- | --- | --- |
| SampMail (the company running the platform) | Controller for account holders' own data (sign-in, billing, support, audit of their actions). Processor for everything a customer organisation stores or sends. | Data Fiduciary for account data. Data Processor for customer data. | One company, two roles. The customer agreement must say which applies where. |
| Customer organisation | Controller for its contacts, recipients, mailboxes and shared inbox data. | Data Fiduciary for that data. | They decide whom to mail and why. SampMail gives them the tools to meet their duties (section 5). |
| Sub-processors | None run by third parties for core service. | Same. | Hosting, mail transport, AI models, search and backups all run on SampMail's own servers. Payment (Razorpay) is a separate controller for card and UPI data, and SampMail never sees card numbers. |

Self-hosting the whole stack removes the usual chain of SaaS sub-processors, so the processor list in the data processing agreement (DPA) is short: the hosting provider for the physical servers and Razorpay for payments.

## 2. Data inventory

Every table that holds personal data, where it lives, and how long it is kept. "Org deleted" means the row goes when its organisation is deleted (foreign key with ON DELETE CASCADE).

| Data | Where | Personal data in it | Kept for |
| --- | --- | --- | --- |
| Accounts | `users`, `passkeys`, `password_resets`, `webauthn_challenges` | Name, email, password hash (scrypt, OWASP parameters), TOTP secret (sealed with AES-256-GCM), passkey public keys | Until the person deletes their account (Settings → Your data). Resets: swept 90 days after use or expiry. |
| Sign-in sessions | `sessions`, `webmail_sessions`, `sso_logins` | IP address, browser user agent, times | Swept 90 days after the session ended. |
| Memberships and roles | `memberships`, `membership_scopes`, `invitations` | Who belongs to which organisation, invited email | Account or org deletion. |
| Audit log | `audit_events` | Actor id, action, target, IP | Kept for the life of the organisation. Hash-chained, so entries are never edited. After an account is deleted the actor id remains as an opaque id with nothing linking it to a person. |
| Contacts and lists | `contacts`, `list_members`, `contact_lists`, `segments` | Email, name, custom fields, time zone, consent source (`list_members.source`) | Until the organisation deletes them or erases the person. |
| Suppressions | `suppressions` | Email and reason (bounce, complaint, unsubscribe, erasure) | Kept on purpose so the person is never mailed again. This is the minimum needed to honour an objection. |
| Sent mail records | `messages`, `message_events`, `webhook_deliveries`, `webhook_attempts` | Recipient, subject, body, delivery result, opened/clicked events (no IP or user agent is stored for opens or clicks) | Body cleared after `message_body_days` (default 90), record deleted after `message_record_days` (default 400). Set per organisation in Security → Privacy requests. |
| Campaigns and automations | `campaigns`, `automation_runs`, `automation_events`, `automation_optouts` | Recipient email, step history | Org deletion or person erasure. |
| Shared inbox | `conversations`, `conversation_messages`, `conversation_attachments` | Customer email and the mail itself | Org deletion or person erasure. |
| Mailboxes | Dovecot Maildir on the mail servers, `mailboxes`, `mailbox_settings`, `mail_aliases` | All mail, folders, rules, vacation replies | Mailbox retention rules (Security → Retention). Legal hold overrides deletion. |
| Contacts, calendars, tasks, notes | `dav_collections`, `dav_objects`, Notes IMAP folder | Address book and calendar entries | Until the person deletes them, or mailbox deletion. |
| S/MIME | `mailbox_smime`, `smime_peer_certs` | Private key sealed with the mailbox password, peers' public certificates | Mailbox deletion. |
| Scheduled and snoozed mail | `webmail_scheduled`, `webmail_snoozed`, `mail_imports` | Message ids, times, remote IMAP host and sealed password for imports | Removed when sent, woken or the import finishes. |
| Billing | `billing_profiles`, `invoices`, `payments`, `subscriptions` | Billing name, address, GSTIN, amounts | Accounting and tax law require invoices to be kept (8 years under the Companies Act 2013 section 128; the CGST Act section 36 requires 72 months after the annual return). Not erasable on request; this is a lawful exception under both laws. |
| AI use | `ai_requests` | Who used which AI task and model, token counts, timing. Prompts and replies are not stored. | Org deletion. |
| AI knowledge and employees | `kb_articles`, `kb_chunks`, `ai_employee_jobs` | Text the organisation uploaded, drafts written for shared inbox mail | Org deletion. |
| Single sign-on and provisioning | `sso_connections`, `scim_users`, `scim_groups` | Directory user names and emails sent by the customer's identity provider | Until the provider removes them, or org deletion. |
| Developer tools | `sandbox_messages`, `sandbox_events` | Test mail sent to the sandbox | Sandbox retention (see docs/developer-tools.md). |
| SMS and WhatsApp | `channel_messages` | Phone number, message text, delivery status | Org deletion. Not yet covered by "Erase a person", which finds people by email address (open item). |
| Confidential messages | `confidential_messages`, `confidential_recipients`, `confidential_events`, `confidential_replies` | Recipient email, encrypted content, opens | Until the message expires or is withdrawn. |
| Threat protection | `threat_events`, `quarantine`, `lookalike_domains` | Sender and recipient of suspicious mail, held copies | Quarantine retention set per organisation. |
| Mailbox backups | `mailbox_snapshots`, `restore_jobs` and snapshot storage | Copies of mailboxes | Backup policy per organisation. |
| Privacy request log | `privacy_requests` | One-way SHA-256 fingerprint of the address, the kind of request, counts | Kept as proof that requests were handled. |
| Mail server logs | Postfix and Dovecot logs on each server (systemd journal / syslog) | Sender, recipient, client IP | The operating system's default log rotation. The Ansible roles don't set a period yet (open item). |
| Backups | Nightly backups made by the Ansible `backup` role | Everything above | `backup_keep_days` (default 14). Erased data drops out of backups when they expire. |

## 3. Lawful basis

| Processing | GDPR (Art. 6) | DPDP |
| --- | --- | --- |
| Running an account, sending and receiving mail for it | Contract (6(1)(b)) | Consent given when signing up, or "legitimate use" for the service the person asked for (section 7(a)) |
| Billing and tax invoices | Legal obligation (6(1)(c)) | Compliance with law (section 7(c)) |
| Security logging, audit trail, abuse and spam controls | Legitimate interests (6(1)(f)) | Section 7 legitimate uses, plus the security duty in section 8(5) |
| Customer marketing to their contacts | The customer's basis (usually consent). SampMail records where consent came from in `list_members.source` and always adds an unsubscribe link. | Consent by the Data Principal, collected by the customer as Data Fiduciary |
| Open and click tracking | Consent under ePrivacy rules in the EU. Customers can turn tracking off per campaign and per automation. | Covered by the customer's consent notice |

## 4. Data subject rights

| Right | GDPR | DPDP | How SampMail supports it |
| --- | --- | --- | --- |
| Access / summary of data | Art. 15 | Section 11 | Account holders: Settings → Your data → Download my data (`GET /v1/me/export`). Recipients and contacts: the organisation uses Security → Privacy requests → Export (`POST /v1/orgs/{orgId}/privacy/export`). Mailbox content: IMAP or My Email. |
| Correction | Art. 16 | Section 12 | People edit their own name and settings. Organisations edit contacts in Contacts and lists. |
| Erasure | Art. 17 | Section 12 | Account holders: Settings → Your data → Delete my account (`POST /v1/me/delete`). Contacts and recipients: Security → Privacy requests → Erase. Erasure deletes the contact, list memberships, shared inbox conversations and automation history, anonymises sent-mail records, stops queued mail and adds the address to suppressions so it is not mailed again. |
| Objection to direct marketing | Art. 21 | Consent withdrawal, section 6(4) | Unsubscribe link plus one-click unsubscribe headers (RFC 8058) on campaign and automation mail, honoured at once through suppressions. |
| Portability | Art. 20 | Not in DPDP | JSON exports above. Mail through IMAP. Contacts and calendars through CardDAV/CalDAV. Organisation-wide migration is in the portability centre. |
| Restriction | Art. 18 | Not in DPDP | Suppression stops all processing for sending. Legal hold freezes a mailbox. |
| Grievance redressal | Art. 77 (complaint to authority) | Section 13 (fiduciary must answer grievances) | Needs a published grievance officer and a response process (see open items). |
| Nominee | Not in GDPR | Section 14 | Not built. Account holders can't name a nominee yet. Handle by support process for now. |

Every export, erasure and account deletion is written to the organisation's audit log and to `privacy_requests`. Erasing a person needs the `compliance.manage` permission and two-step sign-in. Deleting an account needs the email typed in full and the password, and is refused while the person is the only owner of an organisation.

## 5. Tools the customer organisation gets

- Consent source recorded per list member, and suppressions shared across campaigns and automations. (Double opt-in sign-up forms are not built; see open items.)
- Retention for mailboxes (per folder, days) and for sent-mail records (body days and record days).
- Legal hold that overrides deletion, and eDiscovery search with an audit trail.
- Privacy request screen: export, erase, and a log of past requests.
- Role-based access with per-module, per-domain and per-mailbox scopes, so only the people who need data can see it.
- Audit log export for their own records.

## 6. Security measures (GDPR Art. 32, DPDP section 8(5) and Rule 6)

- Encryption in transit: TLS on the web app and API, STARTTLS and MTA-STS for mail, TLS-RPT reporting.
- Encryption of secrets at rest: AES-256-GCM sealing for TOTP secrets, DKIM private keys, AI model keys, SSH keys and import passwords. S/MIME keys sealed by the mailbox password.
- Passwords hashed with scrypt. Two-step sign-in (TOTP) with one-time recovery codes stored as hashes, passkeys and SAML single sign-on. Resetting someone's two-step sign-in is limited, audited and emailed to them. MFA required for compliance and platform admin actions.
- Least privilege: permission-based roles and scopes (docs/roles.md). Platform staff roles are separate from customer roles.
- Tamper-evident, hash-chained audit log per organisation, verified in the disaster recovery drill.
- Monitoring and alerting with Prometheus and Alertmanager (docs/operations/monitoring.md), including worker health, queue lag and backup age.
- Backups with a tested restore drill (docs/operations/resilience-testing.md).
- Dependency audit and a software bill of materials on every change (CI `security` job).
- Mail servers: Rspamd spam filtering, ClamAV virus scanning, ufw firewall and unattended security updates, all set by the Ansible roles.

## 7. Breach handling

- GDPR Art. 33: tell the supervisory authority within 72 hours of becoming aware. Art. 34: tell affected people without undue delay when the risk is high.
- DPDP section 8(6) and Rule 7: tell the Data Protection Board and each affected Data Principal without delay, and send the Board a detailed report within 72 hours.
- As a processor, SampMail must tell affected customers without undue delay so they can meet their own deadlines.
- What the platform already gives an investigator: the audit log (who did what, from which IP), session lists, mail server logs, monitoring alerts. Logs needed for this are kept at least a year under DPDP Rule 6; the 90-day session sweep keeps sign-in records, and audit entries are kept for the life of the organisation.
- Still needed: a written incident response plan with named owners, templates for the authority and user notices, and a customer notice channel (status page or email list). See open items.

## 8. International transfers

All processing happens on servers SampMail chooses. If servers are in India, EU customers' data leaves the EU, which needs Standard Contractual Clauses in the DPA and a transfer impact assessment. If EU customers are served from an EU data centre, no transfer happens. DPDP section 16 allows transfers except to countries the government restricts; no such list has been published as of this review.

## 9. DPDP timeline

The DPDP Rules 2025 were notified in November 2025 with a phased start: the Data Protection Board rules took effect at once, consent manager registration about a year later, and most fiduciary duties (notices, security, breach reporting, retention, rights) 18 months after notification, in May 2027. SampMail should meet the full set before launch rather than wait. Check the dates against the official notification before relying on them.

## 10. Open items

| Item | Owner | Status |
| --- | --- | --- |
| Privacy notice for the website and sign-up | Legal | Not written |
| Customer data processing agreement with SCCs, processor list and breach clause | Legal | Not written |
| Records of processing (GDPR Art. 30): this document's inventory is the base | Legal + engineering | Draft here |
| Data protection impact assessment for campaigns with tracking and for AI employees | Legal | Not started |
| Grievance officer named on the site, with response times (DPDP s.13) | Company | Not done |
| Nominee feature (DPDP s.14) | Engineering | Not built |
| Incident response plan and notice templates | Operations | Not written |
| Children's data: sign-up has no age check. SampMail is a business product; terms should restrict use to adults (DPDP s.9 needs verifiable parental consent for under 18) | Legal | Terms needed |
| Mail server log retention: set an explicit period in the Ansible roles and document it | Engineering + operations | Not set |
| Double opt-in sign-up forms for lists (proof of consent for EU marketing) | Engineering | Not built |
| Backups: document that erased data lives in backups until they expire | Legal | Mention in privacy notice |
| "Erase a person" by phone number for SMS/WhatsApp records, and covering confidential-message recipients | Engineering | Not built |
| Significant Data Fiduciary duties (DPO in India, audits) apply only if the government names SampMail as one | Legal | Watch |

## Sources

- GDPR text: https://eur-lex.europa.eu/eli/reg/2016/679/oj
- DPDP Act 2023: https://www.meity.gov.in/data-protection-framework
- DPDP Rules 2025 (Press Information Bureau document): https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf
- Timeline summary: https://www.india-briefing.com/news/dpdp-rules-2025-india-data-protection-law-compliance-40769.html
