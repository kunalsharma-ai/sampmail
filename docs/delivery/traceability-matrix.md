# Requirements traceability matrix

Last updated: 10 December 2026. Maps the master development prompt ("MASTER DEVELOPMENT PROMPT SAMP EMAIL") to what was built, where it lives, how it is tested and what is still open.

Status key:

- **Done**: working code, screen, permission checks, tests and documentation, merged to `main`.
- **Partial**: the core works; the listed parts are missing.
- **Needs infra**: code is done but can only be proven on real servers, real accounts or GPUs, which this build environment doesn't have.
- **Not built**.

Test names refer to `services/core-api/test/e2e/*.test.ts` (API, run against real PostgreSQL and Redis), `services/core-api/test/unit/*`, browser scripts in `apps/cloud-web/e2e/*.mjs`, and the CI jobs in `.github/workflows/ci.yml` (`build`, `docker`, `mail-server`, `security`, `resilience`, `monitoring`, `accessibility`).

## 1. Development phases (spec section 34)

### Phase 0: Discovery and verification

| Requirement | Status | Evidence |
| --- | --- | --- |
| Inspect existing repositories, Sampledge architecture | Done | docs/architecture/00-phase0-plan.md §1 |
| Competitor feature-parity audit | Partial | Plan §3 lists the method; a researched parity table was not produced |
| Stable versions, licences, infra requirements, architecture decisions | Done | Plan §2, §5–8 |
| Requirements traceability matrix | Done | This document |

### Phase 1: Design system and interactive prototype

| Requirement | Status | Evidence |
| --- | --- | --- |
| Samp Fluent 4D, 10 themes | Done | packages/fluent-4d; PR 1 |
| Navigation, Simple/Professional/Expert modes | Done | apps/cloud-web/src/lib/nav.ts, store.tsx; PR 1 |
| SampGuide (What/Why/Where/When/How) and SampHelp | Done | packages/sampguide; Help.tsx, GuidePanel.tsx, Tour.tsx; PRs 1–4 |
| Interactive prototypes of every screen | Done | PRs 1–4 (demo mode, labelled as sample data) |

### Phase 2: Independent infrastructure foundation

| Requirement | Status | Evidence |
| --- | --- | --- |
| Separate Cloud and Core deployments | Done | `SAMPMAIL_PRODUCT=cloud|core`; docs/infrastructure/deploy.md; PR 28 |
| Authentication (password, TOTP MFA with recovery codes and audited admin reset, passkeys, OIDC, SAML, SCIM) | Done | src/identity/*; PRs 5, 11, 25, 26, 31, 61; tests api, passkeys, sso, saml, scim, mfa-recovery |
| Tenant isolation | Done | Every query scoped by org; test/e2e/permissions.test.ts, isolation cases in each e2e file; PR 50 |
| Database schemas and migrations | Done | services/core-api/migrations (SQL, applied in order) |
| Secrets management | Done | AES-256-GCM sealing (src/crypto/secretbox.ts) with `SAMPMAIL_SECRET_KEY`; customer-held keys (Vault/OpenBao envelope encryption), src/security/keys.ts; PR 56 |
| Monitoring | Done | src/common/metrics.ts, infrastructure/monitoring; CI `monitoring`; PR 53 |
| Backups | Done | Ansible `backup` role, tools/dr/drill.mjs; CI `resilience`; PR 50 |
| Multiple API servers | Done | Redis shared limits; PR 27 |

### Phase 3: Real mail infrastructure

| Requirement | Status | Evidence |
| --- | --- | --- |
| Mail transport (Postfix), mailbox service (Dovecot), Rspamd, ClamAV, TLS | Done / Needs infra | infrastructure/ansible; CI `mail-server` runs the full playbook in a container with smoke tests (tests/smoke.sh). Not yet run on a real public server with port 25 and PTR. |
| Domain verification and DNS checks (SPF, DKIM, DMARC, MX) | Done | src/domains; PR 5; tests domains |
| MTA-STS and TLS-RPT | Done | src/domains/mta-sts.ts; PR 49 |
| Account provisioning (mailboxes, aliases, quotas) | Done | src/mailboxes; PR 13 |
| Server wizard: SSH checks, Ansible deploy, health, versions, rollback | Done / Needs infra | src/servers; PR 44; tested against a local sshd |
| Hosting providers with their own wizard inputs (region, additional IPs, IPv6, PTR, MX, own fields), Super Admin config page | Done | src/servers/providers.ts, migration 073; e2e servers.test, e2e/live-providers.mjs |
| IP pools, relay failover, blocklist checks, warm-up | Done | src/servers/pools.ts; PRs 41, 50 |
| Validate sending and receiving on the internet | Needs infra | Waits for the hosting developer's servers |
| Security controls on mail | Done | Rspamd, ClamAV, DKIM signing, threat protection and attachment inspection (PR 56) |

### Phase 4: Business email and workplace

| Requirement | Status | Evidence |
| --- | --- | --- |
| Webmail: read, send, attachments, drafts, search | Done | src/webmail; PRs 14, 15 |
| Signatures, rules (Sieve), automatic reply | Done | PR 34 |
| Send later, snooze | Done | PR 39 |
| Shared inboxes | Done | src/inboxes; PR 20 |
| Calendar, contacts, tasks (CalDAV/CardDAV) | Done | src/dav; PR 43; tested with vdirsyncer and python-caldav |
| Notes | Done | PR 45 |
| Migration (IMAP import) | Done | PR 45 |
| Offline capability (installable PWA) | Done | PR 47 |
| Retention, legal hold, eDiscovery | Done | src/compliance; PR 46 |
| S/MIME | Done | PR 48 |
| PGP | Done | src/webmail/pgp.ts; PR 54 |
| Bookmarks, email to task, commitment tracker, relationship map | Done | PR 52 |
| Native desktop (Tauri) and mobile (React Native) apps | Done / Needs infra | apps/desktop, apps/mobile, CI apps.yml; PR 60. Store publishing needs signing accounts; no push notifications yet |

### Phase 5: Transactional platform

| Requirement | Status | Evidence |
| --- | --- | --- |
| Mail agents (modules), API keys | Done | src/mailer; PR 7 |
| REST API and SMTP submission | Done | PRs 7, 12; docs/api |
| Templates | Done | PRs 7, 19 |
| Queues (Postgres SKIP LOCKED), retries, idempotency | Done | delivery.worker.ts; PR 7; load-tested PR 50 |
| Bounces, complaints, signed webhooks | Done | PR 8 |
| Delivery reporting | Done | PR 18 |
| Preflight, rendering lab, trace, simulator, replay, SLA | Done | src/devtools; PR 55 |
| SDKs (Node, Python, PHP) | Done | packages/sampmail-*; PR 36 |

### Phase 6: Campaigns and automation

| Requirement | Status | Evidence |
| --- | --- | --- |
| Contacts, lists, CSV import, custom fields | Done | PRs 16, 35 |
| Consent management (source per member, unsubscribe, suppressions) | Partial | Done except double opt-in sign-up forms |
| Campaign engine, segments, A/B tests, time-zone sending, tracking | Done | PRs 16, 35 |
| Workflow builder with branches; workflows from a description | Done | PRs 17, 40 |
| Reporting | Done | PRs 18, 35, 41 |

### Phase 7: Sampledge integration

| Requirement | Status | Evidence |
| --- | --- | --- |
| Catalogue and connect API for 13 products, generated guides | Done | src/mailer/sampledge.catalogue.ts, docs/sampledge; PR 36 |
| MyFrequentRewards OTP pilot | Partial | SampMail side done (PR 9); product side is a PR in the MFR repository, waiting on their developer and a live relay |
| MADP, Supply360, panel platforms: code changes inside each product | Needs infra | Each product's own repository and developer |
| Validate private communication infrastructure | Needs infra | Needs Core servers running |

### Phase 8: Commercial SaaS

| Requirement | Status | Evidence |
| --- | --- | --- |
| Public onboarding, site, pricing by country | Done | PublicSite.tsx; PRs 2, 32 |
| Subscriptions, trial, plans, add-ons, limits | Done | PRs 21, 33, 38 |
| Billing, GST invoices, Razorpay, UPI, bank transfer | Done / Needs infra | PR 29; Razorpay tested only against a stand-in until test keys are provided |
| Customer administration (Super Admin), feature switches | Done | PRs 23, 30 |
| Resellers and white label | Done | PR 22 |

### Phase 9: Native AI

| Requirement | Status | Evidence |
| --- | --- | --- |
| Local models, private inference | Needs infra | Code talks to an OpenAI-compatible vLLM on SampMail's servers (hosted AI is refused). No GPU here, so tested with test/ai-stub.ts, which is not a model. |
| Knowledge retrieval, search by meaning | Done | src/ai/documents.ts, embeddings; PR 42 |
| Writing, translation, document analysis | Done | PRs 24, 42 |
| AI evaluation | Done | src/ai/evals.ts; PR 42 |
| AI security (prompt-injection, permissions) | Done | tests ai, ai-platform |

### Phase 10: AI employees and Studio

| Requirement | Status | Evidence |
| --- | --- | --- |
| AI employees with approval controls | Done | src/ai/employees.ts; PR 42 |
| No-code AI apps (Studio) | Done | src/ai/studio.ts; PR 42 |
| Natural-language automation | Done | PR 40 |

### Phase 11: Advanced intelligence

| Requirement | Status | Evidence |
| --- | --- | --- |
| Delivery prediction, DeliveryGuard, warm-up | Done | src/reports/intelligence.ts; PR 41 |
| Infrastructure diagnostics (server health, blocklists) | Done | PRs 44, 50 |
| Digital twin, auto-scaling, multi-cloud, controlled self-healing | Done / Needs infra | src/infra; PR 58; provider APIs tested only against a stand-in |
| Threat protection, identity firewall, customer-held keys, backups and ransomware recovery, confidential messages, security copilot | Done | src/security; PR 56 |
| Other differentiators (section 23) | Partial | See section 3 below |

### Phase 12: Enterprise production readiness

| Requirement | Status | Evidence |
| --- | --- | --- |
| Security testing | Done | npm audit + CycloneDX SBOM (CI `security`), test/e2e/permissions.test.ts; PR 50. An external penetration test has not been done. |
| Accessibility testing | Done | axe-core WCAG 2.2 AA over 21 screens × 10 themes, phone overflow check; CI `accessibility`; docs/operations/accessibility.md |
| Load testing | Done | tools/load; found and fixed a deadlock; PR 50 |
| Disaster recovery testing | Done | tools/dr/drill.mjs; CI `resilience` |
| Compliance assessment | Done | docs/compliance/gdpr-dpdp-assessment.md; privacy rights built (export, erase, account export and delete, retention) |
| Documentation | Done | User manual, admin manual, API reference (OpenAPI), deploy, infrastructure and operations guides, Help Centre |
| Operational handover | Partial | docs/delivery/production-readiness.md; handover to the hosting developer still to happen |

## 2. Testing and acceptance (spec section 35)

| Test kind | Status | Where |
| --- | --- | --- |
| Unit | Done | services/core-api/test/unit, packages/*/src/*.test.ts |
| Integration, API, end-to-end | Done | services/core-api/test/e2e (232 tests), apps/cloud-web/e2e/live-*.mjs |
| Mail transport | Done | CI `mail-server` (Postfix, Dovecot, Rspamd, ClamAV in a container); test/dovecot.ts |
| DNS verification | Done | domains tests with a stub resolver |
| Tenant isolation, permissions | Done | permissions.test.ts, roles.test.ts |
| Security | Done | CI `security`; see Phase 12 |
| Accessibility | Done | CI `accessibility`; PR 57 |
| Mobile responsiveness | Done | 390 px overflow check in a11y.mjs |
| Queue failure, duplicate prevention | Done | Retries, deferrals and idempotency keys in mailer.test.ts and billing.test.ts; header injection checks in mailer and webmail tests |
| Backup restoration, disaster recovery | Done | CI `resilience` |
| AI evaluation, prompt injection, AI permissions | Done | ai.test.ts, ai-platform.test.ts |
| Load | Done | tools/load (results in section 5) |
| User acceptance with non-technical users | Not built | Needs real people; the ten tasks in section 35 should be run before launch |

## 3. Feature sections (spec sections 9–28)

| Section | Status | Notes |
| --- | --- | --- |
| 9 Home dashboard | Done | Real data and the Setup Passport, src/workspace/home.ts; PR 59 |
| 10 Navigation, command palette | Done | CommandPalette.tsx |
| 11 OneCreate | Done | CreateMenu.tsx |
| 12 Workplace features | Done | Phase 4 above; native apps in progress |
| 13 Own mail infrastructure | Done / Needs infra | Phase 3 above |
| 14 Domains and DNS | Done | |
| 15 Transactional platform | Done | Phase 5 above |
| 16 Template studio | Done | PR 19, packages/email-builder |
| 17 Marketing and bulk | Done except double opt-in | Phase 6 above |
| 18 Automate | Done | |
| 19 Native AI | Done / Needs infra (GPUs) | |
| 20 AI employees | Done | |
| 21 Studio | Done | |
| 22 Sampledge integrations | Partial | Product-side code still to do |
| 23 Sixty differentiators | Done / Needs infra | DeliveryGuard self-healing, forecasts, warm-up, preflight, rendering lab, trace, simulator, replay, SLA (PR 55), MTA-STS, pools and failover, AI employees, Studio, search by meaning, infrastructure automation and digital twin (PR 58), commitment tracker and relationship map (PR 52), threat protection, customer-held keys, ransomware recovery, confidential portal, security copilot (PR 56), cost intelligence and portability (PR 59), SMS/WhatsApp, wallet and marketplace (PR 62). Provider accounts (SMS, WhatsApp, clouds) still to connect. |
| 24 UX innovations | Done | Magic Setup, Safe Playground, Business Blueprints, activity timeline, industry workspaces; PR 59 |
| 25 Delivery intelligence | Done | |
| 26 Security and privacy | Done | PRs 25, 26, 31, 37, 46, 48, 49, 54, 56, 61 |
| 27 SaaS and resellers | Done | |
| 28 Roles | Done | 15 organisation roles, custom roles, scopes, platform team; PR 37 |
| 32 Performance and accessibility | Partial | Accessibility done (PR 57); Core Web Vitals not yet measured on production hosting |

## 4. Final deliverables (spec section 36)

| Deliverable | Status | Where |
| --- | --- | --- |
| Source code, frontend, backend | Done | This repository |
| Independent Cloud and Core deployments | Done | docs/infrastructure/deploy.md, Dockerfiles |
| Mail infrastructure configuration | Done | infrastructure/ansible |
| Database schemas and migrations | Done | services/core-api/migrations |
| Native AI infrastructure, model management | Done / Needs infra | docs/infrastructure/ai-server.md; Super Admin → AI models |
| API documentation | Done | docs/api/openapi.json, docs/api/README.md, GET /v1/openapi.json |
| SDKs, integration documentation | Done | packages/sampmail-*, docs/sampledge |
| Design system | Done | packages/fluent-4d |
| User manual, administrator manual | Done | docs/manuals |
| Developer manual | Done | docs/api/README.md, docs/developer-tools.md, docs/sampledge/README.md |
| Help Centre, interactive tutorials | Done | packages/sampguide, Help.tsx, Tour.tsx |
| Deployment scripts, environment examples | Done | Dockerfiles, infrastructure/ansible, .env.example |
| Security documentation | Done | docs/roles.md, docs/sso-saml-scim.md, docs/compliance |
| Backup and recovery procedures | Done | docs/operations/resilience-testing.md |
| Monitoring dashboards | Done | infrastructure/monitoring |
| Automated tests and results | Done | CI runs on every PR |
| Known limitations, production readiness checklist | Done | docs/delivery/production-readiness.md |
| Requirements traceability matrix | Done | This document |
| Infrastructure cost estimates from measured workloads | Done | docs/delivery/cost-estimates.md |
