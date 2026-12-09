# Phase 1, slice 1 — report

Date: 2026-12-09

## Implemented
- `packages/fluent-4d`: Samp Fluent 4D tokens and CSS (10 themes incl. High Contrast and Performance Mode, glass primitives, reduced-motion support).
- `packages/sampguide`: What/Why/Where/When/How/Who/Example/Requirements/Result/Safety content for 11 features; natural-language intent search.
- `apps/cloud-web` (Next.js 16, React 19, Tailwind 4, static export) prototype:
  - App shell: frosted collapsible sidebar, role/mode-filtered navigation, command palette (Ctrl K or /), recent pages, favourites, mobile drawer.
  - Simple / Professional / Expert modes; theme switcher; text size and motion settings (saved in the browser).
  - Home: "What would you like to do today?", 13 action cards filtered by mode, personalisable widgets, Setup Passport.
  - SampGuide panel with Overview / How to use / Example / Technical (Expert) tabs, always-visible Safety, Show me and Start setup.
  - Guided tours with pause, resume, skip, restart and back.
  - Create New (OneCreate) with clear labels: mailbox vs address vs sender vs configuration.
  - Create Email Account wizard: all 10 steps with validation, MFA warning, impact preview, simulated provisioning, connection settings.
  - Domains: health score, plain-language checks, troubleshooting, copy record, verify (simulated).
  - Webmail: folders, list, reading pane, compose (simulated send), empty state.
  - Help Centre: tours, feature explorer, Smart Troubleshooter for SMTP codes, FAQ.
  - Honest "Planned for Phase N" pages for areas not yet prototyped.

## Working / tested
- `npm test` (SampGuide: intent mapping for the master prompt's example questions, guide completeness).
- `tsc --noEmit` and `next build` pass.
- Headless Chrome pass over every route, desktop 1440px and mobile 390px: no console errors, no horizontal overflow.

## Not done / simulated
- All data is simulated and labelled. Nothing is created, sent or verified. No backend, no auth.
- Not yet prototyped: transactional dashboard, mail agents, template editor, campaigns, automation builder, AI screens, Studio, delivery intelligence, security centre, billing, reseller, admin portals, module mailer, public website, pricing, registration, server wizard and visualisation.
- 3D (React Three Fiber) not used yet; the home illustration is static SVG.
- No automated accessibility audit yet (axe) — planned for the next slice.

## Risks / decisions needed
- Mail server hosting must allow outbound port 25 and PTR control.
- GPU capacity for self-hosted AI.
- Confirm: modular monolith first, no MongoDB initially, Core before Cloud for real mail.

## Recommended next
Phase 1 slice 2: transactional dashboard + mail agent creation, server creation wizard + visualisation, campaign and automation builders, AI employee creation, public website + pricing + registration.
