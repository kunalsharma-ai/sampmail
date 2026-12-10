# Interface translations

SampMail's interface can show in **English, हिन्दी (Hindi), Español and Français**. People pick a language under
**Settings → Language** or at the bottom of the sign-in screen; by default it follows the device's language. The choice
is kept on the device, like the theme.

## What is translated

Sign-in, MFA, password reset and invitations; the app shell (menu, search, mode switch); **My Email** (mail, compose,
scheduled and snoozed mail, contacts, calendar, tasks, notes, mail settings, S/MIME, import, offline); and Settings.
Admin and developer screens (domains, servers, campaigns, billing, super admin…) are still English. Messages that come
from the API (for example a validation error) are in English.

The translations were written with machine help. Have a native speaker review each catalogue before relying on it.

## How it works

- `apps/cloud-web/src/lib/i18n.tsx`: `t("English text", { placeholder })` returns the text in the chosen language,
  falling back to English. `tx()` does the same for sentences with links or bold parts. `msg()` marks text kept in
  lists and constants; it is shown later with `t()`.
- Catalogues: `apps/cloud-web/src/locales/<code>.json`, English text → translation.
- `npm test -w @sampmail/cloud-web` runs `scripts/i18n-check.mjs`, which fails CI if any text wrapped in `t()`/`tx()`/`msg()`
  is missing from a catalogue, or a translation drops a `{placeholder}`.

## Adding a language

1. Add it to `LOCALES` and `CATALOGS` in `src/lib/i18n.tsx`.
2. `node apps/cloud-web/scripts/i18n-check.mjs --missing > missing.json` lists every text to translate.
3. Write `src/locales/<code>.json` and run the check again.

## Translating another screen

Wrap its visible text in `t()`, run the check, and add the new texts to every catalogue. Keep whole sentences in one
`t()` with `{placeholders}`, so translators can reorder words.
