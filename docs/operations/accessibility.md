# Accessibility

SampMail aims at WCAG 2.2 level AA. CI job `accessibility` checks every screen on every change:

- **axe-core** (WCAG 2.0/2.1/2.2 A and AA rules) on all 21 screens in all 10 themes, including High contrast and
  Performance. Any violation fails the build.
- **Phone width**: each screen at 390 px wide must not scroll sideways. Screenshots are kept as the `phone-screens`
  artifact.

Run it locally:

```sh
cd apps/cloud-web
npx next build                                   # without NEXT_PUBLIC_SAMPMAIL_API_URL: sample data on every screen
(cd out && python3 -m http.server 8777 &)
WEB_URL=http://127.0.0.1:8777/ node e2e/a11y.mjs  # THEMES=pearl ROUTES=home,inbox to narrow it down
```

## What the first run found and fixed (December 2026)

| Problem | Where | Fix |
|---|---|---|
| `aria-selected` on radio buttons (not allowed) | Mode switch, currency and billing cycle choices, template kind, retention choices | `aria-checked` only; the tab style follows `aria-checked`/`aria-pressed` too |
| Buttons inside buttons | Home and Create cards, domain check rows, the mail-flow map | Cards have one real button (the title) that covers the card; info buttons sit beside it; the map is a group of buttons, not an image |
| Text contrast under 4.5:1 | Faint text in dark themes, green/teal text and links in light themes, red chips in dark themes, footer and image placeholder in email designs | Darker light-theme green (`#00735C`) and teal (`#006F7D`), lighter dark-theme faint (`#9CA8C0`) and red (`#FF8A9A`), email footer `#6B6B6B` |
| Scrollable list not reachable by keyboard | Create email wizard progress steps | Focusable |
| Image without a text alternative | Image placeholder in email designs | "Image placeholder" when the design has no alt text |

## What automated checks can't cover

Automated rules find roughly a third to a half of real problems. Before launch, also:

- Use every main task with the keyboard only (Tab, Shift+Tab, Enter, Space, Escape) and check focus is always visible.
- Use the main tasks with a screen reader (NVDA on Windows, VoiceOver on Mac and iPhone, TalkBack on Android).
- Check 200% browser zoom and the app's own Large and Extra-large text settings.
- Include people who rely on assistive technology in the user acceptance test.
