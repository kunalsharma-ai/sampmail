# Phase 1, slice 4 — report (Phase 1 prototype complete)

Date: 2026-12-09

## Implemented (prototype, simulated data)
- **Email Accounts**: totals, search, filters (active, suspended, invited, no MFA), storage bars with near-full warning, delegates on shared mailboxes, multi-select suspend / restore / reset password (suspend keeps mail), CSV bulk create with per-row validation (duplicates, unconnected domain typo).
- **Developer Centre**: scoped API keys with IP allowlist, stale-key warning, rotate (24 h overlap) and revoke; SMTP settings (587/465 only for apps); signed webhooks (HMAC-SHA256 + timestamp, 24 h retries) with delivery log; cURL / Node.js / Python / PHP examples using idempotency keys and `expires_in`.
- **AI knowledge base and models**: documents with per-document access, indexing status, confidential files blocked from indexing, retrieval test; Expert model table by task (candidates under evaluation, vLLM GPU / CPU), no model named as chosen.
- **Shared inbox detail** (My Email → Shared mailboxes → MFR Support): open / mine / all views, SLA timers with overdue state, assignment and status, tags, collision notice, internal notes vs customer replies, AI draft that needs approval.
- Every sidebar item now has a prototype screen; none show the "planned" placeholder.

## Tested
- Unit tests and typecheck pass; static build passes.
- Headless Chrome sweep of 21 routes at 1440px and 390px: no console errors, no horizontal overflow.

## Phase 1 status
All screens in the master prompt's Phase 1 list are prototyped across slices 1–4. Nothing is real yet: no backend, auth, sending, billing or AI.

## Decisions needed before Phase 2 (real build)
- Mail server hosting with port 25 open and PTR control.
- GPU capacity for private AI (can come later; Phase 9).
- Confirm modular monolith, PostgreSQL only (no MongoDB), and SampMail Core first.
- Real price list (all prices are placeholders).
