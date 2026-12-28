# SampMail

Intelligent Communication Operating System by Frequent Research Fieldwork Solutions Pvt Ltd.

Two products from one codebase, with fully separate production infrastructure:

- **SampMail Cloud** — commercial SaaS for external customers.
- **SampMail Core** — private communication infrastructure for Frequent Research, Sampledge and its modules.

> Advanced technology behind the scenes. Extraordinary simplicity in front of the user.

## Status

Phase 2 (the real build) is feature-complete for launch and waiting on hosting. The API in `services/core-api` sends real
email through your own Postfix relay; the web app in `apps/cloud-web` uses it when built with `NEXT_PUBLIC_SAMPMAIL_API_URL`,
and otherwise runs as the clearly labelled Phase 1 prototype.

- Deploying: [docs/infrastructure/deploy.md](docs/infrastructure/deploy.md), or on one server with Docker Compose: [docs/infrastructure/docker-compose.md](docs/infrastructure/docker-compose.md)
- What's built, part by part: [docs/phase-reports/phase-2-part-1.md](docs/phase-reports/phase-2-part-1.md)
- API reference and security decisions: [services/core-api/README.md](services/core-api/README.md)
- Original plan: [docs/architecture/00-phase0-plan.md](docs/architecture/00-phase0-plan.md)

## Layout

```
apps/        cloud-web: the web app (live with the API, or the labelled prototype without it)
services/    core-api: NestJS API, send API, SMTP submission and background workers
packages/    fluent-4d (design system), sampguide (contextual help + intent search), email-builder
docs/        architecture, guides
```

## Develop

```bash
npm install
npm run dev        # prototype at http://localhost:3000
npm test           # unit tests
npm run typecheck
```
