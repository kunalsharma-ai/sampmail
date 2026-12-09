# SampMail — Phase 0 Plan

Status: draft v0.1 (2026-12-09). Source: "MASTER DEVELOPMENT PROMPT — SAMPMAIL".
This document covers the twelve "first produce" items from section 37 of the master prompt at
planning depth. Each item is expanded into its own file under `docs/` as its phase begins.

Guiding principle: *Advanced technology behind the scenes. Extraordinary simplicity in front of the user.*

---

## 1. Existing repository assessment

No SampMail repository exists yet. Related repositories that SampMail Core must integrate with
(section 22), all under `kunalsharma-ai` unless noted:

| Spec name | Repository | Integration role |
|---|---|---|
| Samptrek | SampTrek | Project notifications, status and completion reports |
| SampleAudience | SampAudience | Supplier onboarding, feasibility, allocation |
| Sampcode | SampCode | QA reports, testing requests, technical alerts |
| SampBidX | SampBidX (private) | RFP extraction, proposals, approved follow-ups |
| SampForce | SampForce | CRM emails, meeting notifications |
| SampCrew | SampCrew | Recruitment, onboarding, HR notifications |
| Talk2Tax | SampTalk2Tax | Invoices, receipts, payment reminders |
| Sampledge Connect | Sampledge-Connect | Email-to-chat, internal communication |
| MADP | MADP | Panellist onboarding, consent, newsletters |
| Supply360 | Supply360new / supply360 (private) | Survey invitations, batch scheduling |
| Turn2Opinion | turn2opinion | Verification, panel onboarding |
| MyFrequentRewards | MFR | Verification, rewards, redemptions |
| MyHealthOpinions | MHO | Healthcare panel mail with enhanced privacy |
| (shared) | frequent-research/samp-apps, SampGuard, SampIntelAI, Frequent-Research-Super-Admin | Candidate reusable auth, security and admin patterns — to inspect |

**Next step (Phase 0 continued):** inspect each module's current email sending (SMTP provider, libraries,
templates, volumes) to size Core and to define the event contracts. Most modules likely send through an
external provider today; Core replaces that per module without merging databases.

Several of these repositories are **public**. SampMail must be private, and no module's secrets may appear in SampMail.

## 2. Product architecture

Two products, one codebase, fully separate production.

```
                 ┌──────────── shared source (monorepo) ────────────┐
                 │ packages/: fluent-4d, ui, sampguide, builders,  │
                 │ shared-types, validation, api-sdk                │
                 └───────────────┬──────────────────┬───────────────┘
                                 │                  │
          SampMail Cloud (SaaS)  ▼                  ▼  SampMail Core (private)
   ┌─────────────────────────────────┐   ┌─────────────────────────────────┐
   │ public site · cloud-web · admin │   │ core-web · core-admin · module  │
   │ billing · reseller · white-label│   │ mailers (12 Sampledge modules)  │
   │ API gateway (NestJS)            │   │ API gateway (NestJS)            │
   │ Postgres · Redis/BullMQ · MinIO │   │ Postgres · Redis/BullMQ · MinIO │
   │ OpenSearch · Qdrant             │   │ OpenSearch · Qdrant             │
   │ Postfix/Dovecot/Rspamd/ClamAV   │   │ Postfix/Dovecot/Rspamd/ClamAV   │
   │ AI inference (vLLM) + KB        │   │ AI inference (vLLM) + KB        │
   │ own IP pools, keys, backups     │   │ own IP pools, keys, backups     │
   └─────────────────────────────────┘   └─────────────────────────────────┘
```

Service layout (NestJS unless noted): identity, organisation, mailbox, domain, provisioning,
mail-transport (control plane for Postfix/Dovecot), transactional, campaign, automation, analytics,
security, billing (Cloud only), reseller (Cloud only), integration, notification, ai-gateway (Python/FastAPI),
ai-agents, knowledge, support.

Recommendation to avoid premature microservices: start as a **modular NestJS monolith** per product
(one deployable, strict module boundaries, outbox events), and split out mail-transport workers,
transactional senders and the AI gateway first, because they scale differently. The spec's own
rule "do not introduce services unnecessarily" supports this.

## 3. Competitor feature-parity matrix

To produce in Phase 0 with live research (spec requires verifying current catalogues, not memory).
Columns: Zoho Mail/Workplace/ZeptoMail, Google Workspace, Outlook/Exchange, Proton, Fastmail,
SES, SendGrid, Mailgun, Postmark, Brevo, Mailchimp, Customer.io, ActiveCampaign, Front, Superhuman,
cPanel, Plesk, Mailcow, PowerMTA. Rows: every feature in sections 11–28. Output: `docs/architecture/competitor-matrix.md`,
with gaps fed into the tracker.

## 4. Feature inventory and traceability

`docs/architecture/traceability.csv` — one row per requirement in the master prompt:
`id, section, requirement, product (Cloud/Core/Both), phase, status, UI, backend, permissions, tests, docs, help`.
"Done" follows section 35: real function + UI + backend + permissions + errors + docs + help + tests + security.
Status values: `planned · prototype (simulated) · in-progress · done`. Prototype status never counts as done.

## 5. Independent Cloud and Core deployment plan

| Layer | Cloud | Core |
|---|---|---|
| Hosting | Separate cloud account / provider project | Separate account or on-prem |
| Mail servers | Own MTA fleet, own IP pools (transactional / marketing / dedicated) | Own MTA fleet, own IP pools per module where needed |
| Databases, Redis, object storage, search, Qdrant | Dedicated | Dedicated |
| Auth realm | Cloud identity realm | Core identity realm (SSO to Sampledge) |
| AI inference + knowledge bases | Cloud GPU pool | Core GPU pool |
| Secrets / keys | Separate vault + KMS | Separate vault + KMS |
| Monitoring, backups, DR | Separate stacks | Separate stacks |
| Admin | Cloud Super Admin | Core Super Admin |

Infrastructure as code: Terraform for machines/network, Ansible for mail server roles, Docker for app services,
Kubernetes only once load justifies it. Environments per product: dev → staging → prod.

**Mail deliverability prerequisites (blocking for Phase 3):** servers whose provider allows outbound port 25,
PTR/rDNS control, clean IP ranges, and IP warm-up plans. Many clouds (AWS, GCP, Azure, DigitalOcean by default)
block or restrict port 25 — host choice must be verified first.

## 6. Database architecture

PostgreSQL is the source of truth (per tenant row-level isolation with `org_id` + Postgres RLS in Cloud;
schema per module where useful in Core). Redis for queues (BullMQ), rate limits and cache. OpenSearch for
message metadata/log search. Qdrant for AI embeddings. MinIO for attachments and exports. Dovecot owns mailbox
content (Maildir/mdbox on encrypted volumes).

Recommendation: **drop MongoDB** from the initial stack. Every entity listed in section 30 is relational; a second
operational database adds cost and a second source of truth. Revisit only if a concrete need appears.

Core entity groups (section 30): tenancy (organisations, users, roles, permissions), mail (domains, mailboxes,
aliases, groups, mail servers, IP pools), sending (mail agents, API credentials, email metadata, delivery events,
suppression), marketing (contacts, consent records, campaigns, templates), automation (workflows, executions),
AI (models, agents, knowledge bases, AI executions), commercial (subscriptions, invoices, support tickets), platform
(audit logs, notifications, help content, preferences, onboarding progress). Full schema with migrations is a Phase 2 deliverable.

## 7. Native AI architecture

No hosted AI APIs in production. Inference gateway (FastAPI) in front of vLLM (GPU) and llama.cpp (CPU fallback),
per-tenant RAG over Qdrant with local embedding models, model registry + versioning in MLflow, LoRA/QLoRA fine-tunes via PEFT.
Every AI action passes a policy check (permissions, approval mode, rate limit) and is audit-logged. Customer mail is never used
for training without explicit authorisation. Candidate open-weight models to evaluate in Phase 9 (licence check required):
Llama, Qwen, Mistral and Gemma families for language; BGE / E5 / nomic-embed for embeddings.

Note: the prototype's "AI" features are labelled simulations until Phase 9.

## 8. Security architecture

OIDC-based identity (Keycloak or a NestJS identity service — decision in Phase 2) with MFA, passkeys, SSO/SAML;
RBAC with the 17 roles in section 28 plus scoped permissions at org/module/mailbox/domain/app/campaign/workflow/server/agent level;
Argon2id passwords; TLS everywhere; encryption at rest; secrets in Vault/OpenBao; signed webhooks (HMAC); scoped, rotatable API keys;
append-only hash-chained audit log; Rspamd + ClamAV + DLP for mail; GDPR and India DPDP design; SBOM + dependency scanning in CI.
No compliance claims without assessment.

## 9. Screen inventory

From section 33 (prototype list), grouped:
- **Public / commercial:** website, pricing, registration, organisation onboarding, billing, reseller dashboard.
- **Everyday:** home ("What would you like to do today?"), Create New menu, email account wizard, webmail, compose, shared inbox.
- **Setup:** domain setup, DNS verification, mail server wizard, server visualisation.
- **Sending:** transactional dashboard, mail agent creation, template editor, campaign builder, delivery intelligence.
- **Automation & AI:** automation builder, AI dashboard, AI employee creation, knowledge base, model management, Studio.
- **Admin & security:** security centre, Cloud Super Admin, Core Super Admin, module mailer.
- **Guidance:** SampGuide panels, Help Centre, guided tours.
- **States:** mobile and desktop layouts; error, empty, loading and success states for each.

## 10. Samp Fluent 4D design system

Tokens from the spec palette (Obsidian #080C18, Navy #10182C, Sapphire #315CF5, Cyan #00CFE8, Violet #875CFF,
Mint #00CFA6, Coral #FF7185, Gold #E7C58B, Silver #DCE5F2, Pearl #F8FAFF). Primary typeface: **Inter** (body and UI)
with **Plus Jakarta Sans** for display headings. Ten themes as CSS variable sets; Performance Mode and reduced-motion
disable blur, 3D and animated backgrounds. Glass = translucent surfaces with backdrop blur, 1px luminous borders,
soft layered shadows. Contrast targets WCAG 2.2 AA in every theme. 3D (React Three Fiber) is lazy-loaded with a static fallback.

## 11. Interactive prototype (Phase 1)

First slice (in progress): app shell with frosted sidebar and command palette, Simple/Professional/Expert modes,
theme switcher, home screen, SampGuide panels, Create Email Account wizard, natural-language intent search.
All data is simulated and labelled as such. Later slices add the remaining screens from item 9.

## 12. Phased implementation plan

Follows section 34 (Phases 0–12) with these adjustments:
1. Phase 3 (real mail) starts with **SampMail Core** — known users and senders, lower abuse risk, immediate value
   for the Sampledge modules — then Cloud reuses the hardened stack.
2. Phase 5 (transactional) is pulled ahead of Phase 4 (full webmail) for Core, because module OTP/notification
   sending is the fastest real win and webmail is the largest build.
3. Each phase ends with the section 37 report: implemented, working, tested, incomplete, risks, dependencies,
   decisions needed, next phase.

## Decisions needed from Kunal

1. Repository location (asked in thread).
2. Hosting for mail servers (provider must allow port 25 and PTR records) and whether GPU servers exist for AI.
3. Confirm: modular monolith first, no MongoDB initially, Core before Cloud for real mail.
4. Which Sampledge module should be the first Core mailer pilot (suggest MFR or Turn2Opinion OTP emails).
