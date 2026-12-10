"use client";

/**
 * Interface translations.
 * English text is the key: `t("Sign in")` shows the translation for the chosen language, or the English when a
 * language has no entry yet. `{name}` placeholders are filled from the second argument.
 * Catalogues live in src/locales/<code>.json; `npm test -w @sampmail/cloud-web` (scripts/i18n-check.mjs) fails when
 * any t("…") or msg("…") text is missing from one of them, so new screens can't ship half-translated.
 * The chosen language is a display preference kept on the device (Settings → Language), like the theme.
 */
import { Fragment, useEffect, useState, type ReactNode } from "react";
import hi from "@/locales/hi.json";
import es from "@/locales/es.json";
import fr from "@/locales/fr.json";

export interface Locale { code: string; name: string; english: string }
/** Every language the interface can show, by its own name. */
export const LOCALES: Locale[] = [
  { code: "en", name: "English", english: "English" },
  { code: "hi", name: "हिन्दी", english: "Hindi" },
  { code: "es", name: "Español", english: "Spanish" },
  { code: "fr", name: "Français", english: "French" },
];
const CATALOGS: Record<string, Record<string, string>> = { hi, es, fr };

let current = "en";

/** Translates English interface text into the current language. */
export function t(text: string, vars?: Record<string, string | number>): string {
  const out = (current !== "en" && CATALOGS[current]?.[text]) || text;
  return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : out;
}

/** Marks text for translation where it's defined (lists, constants); show it with t() where it's used. */
export const msg = (text: string) => text;

export const currentLocale = () => current;

/** The language this device asked for, if SampMail has it; otherwise English. */
export function detectLocale(): string {
  if (typeof navigator === "undefined") return "en";
  for (const l of navigator.languages ?? [navigator.language]) {
    const code = l.toLowerCase().split("-")[0];
    if (LOCALES.some((x) => x.code === code)) return code;
  }
  return "en";
}

export function setLocale(code: string) {
  current = LOCALES.some((l) => l.code === code) ? code : "en";
  if (typeof document !== "undefined") document.documentElement.lang = current;
}

/**
 * Renders the app in the chosen language ("" = follow the device). The first render is English so the page matches
 * what was built ahead of time; then everything below re-renders once in the chosen language, and again on a change.
 */
export function LanguageGate({ lang, children }: { lang: string | undefined; children: ReactNode }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const code = mounted ? (lang || detectLocale()) : "en";
  setLocale(code);
  return <Fragment key={current}>{children}</Fragment>;
}

/** Like t(), for a sentence with parts that aren't plain text (links, bold names): `tx("Ask {email}", { email: <a …/> })`. */
export function tx(text: string, parts: Record<string, ReactNode>): ReactNode {
  return t(text).split(/(\{\w+\})/).map((bit, i) => {
    const k = /^\{(\w+)\}$/.exec(bit)?.[1];
    return <Fragment key={i}>{k && k in parts ? parts[k] : bit}</Fragment>;
  });
}
