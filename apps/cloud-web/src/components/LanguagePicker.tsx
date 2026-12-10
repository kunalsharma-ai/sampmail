"use client";

import { Languages } from "lucide-react";
import { useStore } from "@/lib/store";
import { LOCALES, detectLocale, t } from "@/lib/i18n";

/** Interface language: each language by its own name; "" follows the device's language. */
export function LanguagePicker({ compact }: { compact?: boolean }) {
  const { prefs, setPrefs } = useStore();
  const device = LOCALES.find((l) => l.code === detectLocale())!;
  const select = (
    <select id={compact ? "sm-lang-compact" : "sm-lang"} className={compact ? "input h-9 py-0 text-[13px] w-auto" : "input"} aria-label={t("Language")} value={prefs.lang} onChange={(e) => setPrefs({ lang: e.target.value })}>
      <option value="">{t("Same as this device ({language})", { language: device.name })}</option>
      {LOCALES.map((l) => <option key={l.code} value={l.code} lang={l.code}>{l.name}{l.code !== "en" ? ` (${l.english})` : ""}</option>)}
    </select>
  );
  if (compact) return <span className="inline-flex items-center gap-2 justify-center"><Languages size={15} aria-hidden="true" className="muted" />{select}</span>;
  return select;
}
