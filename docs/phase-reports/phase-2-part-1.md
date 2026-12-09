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
