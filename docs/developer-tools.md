# Developer tools

Developer Centre (web app) and the API behind it, in `services/core-api/src/devtools/`. Everything is measured from
SampMail's own records; nothing is estimated or invented.

| Tool | API | What it does |
|---|---|---|
| Preflight scanner | `POST /v1/orgs/:org/preflight` | Size (Gmail clips past 102 KB), text part, preview text, unfilled `{{placeholders}}` and other tools' merge tags, elements mail apps remove, every link (shorteners, plain http, IP links, link text naming another site), images (alt, http, data: URIs, width), unsubscribe for bulk mail, sender SPF/DKIM/DMARC, optional live link check, and a real spam score when `RSPAMD_URL` points at an Rspamd controller. |
| Rendering lab | same response, `compatibility` | caniemail.com support data (npm `caniemail`) per popular mail app. The web preview removes the CSS the chosen app ignores and can simulate images off and dark-mode inversion. It is an approximation from published data, not a screenshot inside each app, and says so. |
| End-to-end trace | `GET /v1/orgs/:org/trace?q=`, `GET /v1/orgs/:org/trace/:id` | Request (channel, key, source IP), checks, queue and handover attempts with relay and IP pool, receiver reports, opens/clicks, and every webhook call with each attempt. |
| Transactional simulator | sandbox keys (`smk_test_…`), `POST /v1/orgs/:org/modules/:id/simulate` | Same checks as a live send, then a scripted outcome chosen by the recipient: `bounce@`, `defer@`, `complaint@`, `reject@`, `expire@`, `slow@`, `outage@`, `suppressed@` (anything else is accepted). Real signed webhook calls marked `"sandbox": true`. Simulated messages live in `sandbox_messages`, never in `messages`, so no report, bill or SLA counts them. Sandbox keys can't start automations. |
| Failed-event replay | `POST /v1/orgs/:org/messages/replay`, `POST /v1/orgs/:org/modules/:id/webhook-calls/replay` | Sends failed messages again (skips suppressed addresses, expired codes and redacted bodies), and failed webhook calls with a fresh round of retries and `"replay": n` in the body. Every webhook attempt is kept in `webhook_attempts`. Audit-logged. |
| SLA monitoring | `GET/POST /v1/orgs/:org/sla`, `PATCH/DELETE /v1/orgs/:org/sla/:id` | Objectives checked every minute: handover within N seconds, acceptance rate, webhook success, webhook delivery time. Too few samples is "not enough data". A breach opens an incident and emails the alert list through system mail; recovery closes it. |

Workers started by `main.ts`: `SimulatorWorker` (every 500 ms) and `SlaWorker` (every minute).
Tests: `test/e2e/devtools.test.ts`; browser: `apps/cloud-web/e2e/live-devtools.mjs`.
