# Production readiness checklist and known limitations

Last updated: 10 December 2026. Use this before the first real launch of SampMail Core or SampMail Cloud. "Engineering" items are in the code; "Hosting" items are for the developer who runs the servers; "Company" items need a decision or a contract.

## 1. Checklist

### Servers and network (Hosting)

- [ ] Servers ordered in the chosen region (see [cost-estimates.md](cost-estimates.md)); Cloud and Core on separate machines and databases.
- [ ] Outbound port 25 open on mail servers; reverse DNS (PTR) set for every sending IP to the server's host name.
- [ ] Sending IPs checked against blocklists before use; warm-up plan followed (Delivery Intelligence → warm-up).
- [ ] Mail servers deployed with the server wizard; smoke test passed on each (Mail Servers → server → Checks).
- [ ] Inbound and outbound mail tested with Gmail, Outlook and Yahoo: delivered to the inbox, SPF/DKIM/DMARC pass in the headers.
- [ ] MTA-STS in testing mode, TLS reports arriving; DMARC at `p=none` with reports arriving.
- [ ] TLS certificates issued by Let's Encrypt for the web app, API, `mta-sts` host and mail servers.
- [ ] Load balancer allows `PATCH` and 1 MB bodies on `/v1/scim/v2`; health checks on `/health`.

### Configuration and secrets (Hosting)

- [ ] Every setting in [deploy.md §5](../infrastructure/deploy.md) for the features you turn on.
- [ ] `SAMPMAIL_SECRET_KEY` generated fresh, stored in two safe places, never in Git.
- [ ] `METRICS_TOKEN` set; Prometheus scraping the API and mail servers; Alertmanager sending to a real channel; a test alert received.
- [ ] `PLATFORM_ADMIN_EMAILS` lists the real super admins, and each has turned on two-step sign-in.
- [ ] `DB_POOL_MAX` × API processes below PostgreSQL `max_connections`.
- [ ] `REDIS_URL` set when more than one API process runs.

### Data safety (Hosting)

- [ ] Database backups running and copied off the server; mail server backups running (`sampmail_backup_last_success_timestamp_seconds` alert is green).
- [ ] Disaster-recovery drill (`tools/dr/drill.mjs`) passed against the real backups.
- [ ] Load test (`tools/load`) passed on the production-sized machines, against a test relay.

### Product (Company)

- [ ] Prices and plan limits final in Super Admin → Plans and prices.
- [ ] Razorpay live keys and webhook secret set; a real ₹1 payment made and refunded. Bank and UPI details correct.
- [ ] Tax set-up reviewed by a CA (GST, export invoices, LUT).
- [ ] Privacy notice, terms, data processing agreement and grievance officer published ([gdpr-dpdp-assessment.md](../compliance/gdpr-dpdp-assessment.md) §10).
- [ ] Translations (Hindi, Spanish, French) reviewed by native speakers.
- [ ] User acceptance test: the ten tasks of spec section 35 completed by non-technical people without help; problems fixed.
- [ ] AI model server running with a chosen open-weight model; built-in evaluations passed in Super Admin → AI models.
- [ ] Support process: who answers, how to reach SampMail, how to restore an account that lost its two-step sign-in device.

### Sampledge (Core)

- [ ] Each product's own code change to send through SampMail (guides in [docs/sampledge](../sampledge/README.md)), starting with the MyFrequentRewards OTP pilot.
- [ ] Each product's sending domain verified and warmed up.

## 2. Known limitations

### Proven only in test environments

- **Mail on the internet.** The Ansible playbook is tested in CI in a container (Postfix, Dovecot, Rspamd, ClamAV, smoke test), and the API's mail paths against a local SMTP sink and a real Dovecot. Delivery to real providers from real IPs has not been done.
- **AI.** No GPU was available, so every AI feature was tested against a stand-in server that returns fixed answers. Quality, speed and the right model size need a real GPU.
- **Razorpay** was tested against a stand-in of its API, not with real test keys.
- **Cloud provider APIs** for auto-scaling and multi-cloud (PR 58) were tested against a stand-in, not real Hetzner, DigitalOcean or Vultr accounts.
- **Core Web Vitals** have not been measured on production hosting.

### Not built yet

- Two-step sign-in recovery codes, and an admin reset of a person's two-step sign-in. Today, a person who loses their authenticator and has no passkey needs SampMail support with database access.
- Double opt-in sign-up forms for campaign lists.
- Nominee for a person's account (DPDP section 14).
- Explicit log retention for Postfix/Dovecot logs in the Ansible roles (the operating system default applies).
- Native desktop and mobile apps are in progress; the installable web app covers install and offline reading today.
- Translations cover sign-in, My Email and Settings; admin screens are in English.
- Business extras and the remaining differentiators listed in the [traceability matrix](traceability-matrix.md) §3 that are still open in other workstreams.
- A researched competitor feature-parity table (Phase 0).
- An external penetration test.

### Design limits to know

- One sending module handles about 170–200 sends a second (its daily-limit lock); split very high volumes across modules.
- Signed or encrypted (S/MIME, PGP) mail can't be scheduled, because the key is unlocked only during the person's session.
- Erasing a person anonymises sent-mail records but can't recall mail already delivered, and their data stays in backups until those expire (14 days by default).
- Audit logs are kept for the life of the organisation and are not erasable, by design (they prove what happened).
