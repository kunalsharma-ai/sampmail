# Infrastructure cost estimates

Last updated: 10 December 2026. Prices change often; check them again before ordering. All prices exclude VAT/GST.

## 1. What was measured

Load test with `tools/load/send-load.mjs` on 10 December 2026, on a 4 vCPU / 16 GB build machine. One API process, PostgreSQL 16 and the load generator all ran on that machine, and the relay was a local SMTP sink. Each request is a real `POST /v1/send` with an API key, a template and DKIM signing.

| Measure | Result |
| --- | --- |
| Requests | 10,000 at 60 concurrent, no errors |
| Throughput | 167 sends a second (an earlier 2,000-message run gave 190) |
| Latency | p50 342 ms, p95 460 ms, p99 488 ms |
| Delivery worker | all 10,000 DKIM-signed and handed to the relay at 305 messages a second |
| CPU, API process | about 40% of one core |
| CPU, PostgreSQL | about 80% of one core in total |
| Machine | 62% idle |
| API memory | about 195 MB |

What this means:

- The API is not CPU bound. One sending module is limited by the lock that keeps its daily limits exact, so a single module tops out around 170–200 sends a second (about 15 million a day). Different modules run in parallel. Adding API processes helps across modules, not within one.
- One small machine running API + database handles far more than a launch-stage load. The real cost drivers are **mailbox storage**, **outbound mail servers with clean IPs**, **GPUs for AI**, and **redundancy**.
- Not measured here: real Postfix delivery to the internet (limited by receiving providers' rate limits and warm-up, not CPU), IMAP load from many mail apps, and AI inference speed (no GPU available).

## 2. Assumptions

- Average mailbox use: 3 GB (plan allowances are 10–100 GB, but most mailboxes use a fraction). Storage is sized at 2× use for growth plus RAID.
- Backups: 14 daily copies with deduplication, about 1.5× the live data.
- Outbound sending: one mail server with 2–4 IPs per 1–2 million messages a day, more for separate pools (OTP vs campaigns).
- AI: one GPU with 20–24 GB serves a 7–14B model (quantised) for writing help, summaries and AI employee drafts for a few hundred active users. Embeddings run on the same GPU.
- Port 25: Hetzner cloud blocks outbound port 25 for new accounts until they ask for it to be unblocked; dedicated servers don't. Indian providers differ; check before ordering.

## 3. Sizes

### A. SampMail Core pilot (Sampledge products)

About 1 million transactional emails a month, 200 mailboxes, AI for internal teams.

| Role | Hetzner (Germany/Finland) | E2E Networks (India) |
| --- | --- | --- |
| API + PostgreSQL + Redis (8 vCPU) | CPX42 €69.49 | E1LC-8.24GB ₹3,576 |
| Outbound mail server (Postfix, Rspamd) | CPX22 €19.49 | E1LC-4.12GB ₹1,788 |
| Mailbox server (Dovecot) + 1.2 TB storage | CPX32 €35.49 + storage | E1LC-4.12GB ₹1,788 + 1.2 TB block ≈ ₹12,000 |
| Monitoring (Prometheus, Grafana, Alertmanager) | CPX22 €19.49 | E1LC-4.12GB ₹1,788 |
| Backups (2 TB) | Storage Box BX21 (5 TB) €10.90 | Object storage ≈ ₹5,000 |
| **Subtotal without AI** | **≈ €155 + mailbox storage** | **≈ ₹26,000** |
| AI model server | GEX44 (RTX 4000 Ada, 20 GB) €232.30 | L4 24 GB at ₹49/hour ≈ ₹35,800 |
| **Total** | **≈ €390 + mailbox storage** | **≈ ₹61,700** |

### B. SampMail Cloud launch

1,000 paying seats, 20 million sends a month (transactional and campaigns), AI on.

| Role | Count | Hetzner | E2E Networks |
| --- | --- | --- | --- |
| API servers (behind a load balancer) | 2 | 2 × CPX42 = €138.98 | 2 × ₹3,576 = ₹7,152 |
| PostgreSQL primary + standby | 2 | 2 × CCX33 = €276.98 | 2 × M3.48GB = ₹22,516 |
| Outbound mail servers (separate OTP and campaign pools) | 2 | 2 × CPX32 = €70.98 | 2 × ₹1,788 = ₹3,576 |
| Mailbox servers, 6 TB usable for 1,000 × 3 GB × 2 | 2 | 2 × EX63-1 = €294.60 (dedicated; check its disk configuration and add drives if it holds less than 3 TB usable each) | block storage 6 TB ≈ ₹60,000 + 2 × ₹3,576 |
| Monitoring | 1 | CPX22 €19.49 | ₹1,788 |
| Backups, 10 TB | | BX31 €20.80 | object storage ≈ ₹25,000 |
| AI (two GPUs for redundancy) | 2 | 2 × GEX44 = €464.60 | 2 × L4 ≈ ₹71,500 |
| **Total** | | **≈ €1,290 a month** | **≈ ₹1,98,700 a month** |

Per seat: about €1.29 (Hetzner) or ₹199 (E2E). Hetzner fits the US$ Starter price ($1.99) with margin; on Indian providers the mailbox block storage dominates, so either use dedicated servers with local disks there as well, or keep the ₹ Starter plan's storage allowance small. AI is about a third of the cost: if few customers use AI, start with one GPU.

### C. Growth: 10,000 seats, 200 million sends a month

Scale the launch layout: 4 API servers, a larger database pair (CCX43 or dedicated), 6–8 outbound mail servers across pools, mailbox servers adding one dedicated server per ~3,000 seats, 4–6 GPUs. Roughly **€8,000–10,000 a month on Hetzner**, about €0.80–1.00 per seat, with storage and GPUs still the largest items. Re-measure with `tools/load` and the Grafana dashboards before ordering at this size.

## 4. Data location

- Indian customers and SampMail Core (Sampledge panel data) are best hosted in India for latency and DPDP expectations; Hetzner has no Indian region.
- EU customers are best served from the EU (see docs/compliance/gdpr-dpdp-assessment.md section 8).
- The two products are deployed independently, so Core can run in India and Cloud in the EU (or both in India) without code changes.

## 5. Not included

Domain names, TLS certificates (Let's Encrypt is free), Razorpay fees (per transaction), staff time, support tooling, IP reputation services, a penetration test, and the tax on these services.

## Sources

- Hetzner price adjustment from 15 June 2026 (CPX, CCX, EX63, GEX44): https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/
- Hetzner Storage Box: https://www.hetzner.com/storage/storage-box/
- E2E Networks pricing (CPU, L4 GPU, block and object storage): https://www.e2enetworks.com/pricing.md
