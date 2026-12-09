# SampMail

Intelligent Communication Operating System by Frequent Research Fieldwork Solutions Pvt Ltd.

Two products from one codebase, with fully separate production infrastructure:

- **SampMail Cloud** — commercial SaaS for external customers.
- **SampMail Core** — private communication infrastructure for Frequent Research, Sampledge and its modules.

> Advanced technology behind the scenes. Extraordinary simplicity in front of the user.

## Status

Phase 0 (discovery and plan) and Phase 1 (design system and interactive prototype) are in progress.
Nothing in this repository sends real email yet. Prototype screens use clearly labelled simulated data.

See [docs/architecture/00-phase0-plan.md](docs/architecture/00-phase0-plan.md).

## Layout

```
apps/        cloud-web (Phase 1 prototype), later core-web, admins, webmail, public site…
services/    NestJS services (Phase 2+)
packages/    fluent-4d (design system), sampguide (contextual help + intent search)
infrastructure/, ai/   (Phase 2+)
docs/        architecture, guides
```

## Develop

```bash
npm install
npm run dev        # prototype at http://localhost:3000
npm test           # unit tests
npm run typecheck
```
