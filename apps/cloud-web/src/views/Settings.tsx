"use client";

import { themes } from "@sampmail/fluent-4d";
import { Check } from "lucide-react";
import { useStore, type Mode } from "@/lib/store";
import { InfoButton } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveSecurity } from "./LiveSecurity";
import { LiveSso } from "./LiveSso";
import { LiveScim } from "./LiveScim";
import { LiveTeam } from "./LiveTeam";
import { AccountData } from "./LivePrivacy";
import { LanguagePicker } from "@/components/LanguagePicker";
import { t, msg } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { nativeApp, type NativeApp } from "@/lib/native";

const MODES: { id: Mode; label: string; desc: string }[] = [
  { id: "simple", label: msg("Simple"), desc: msg("Everyday tasks only. Best for most people.") },
  { id: "professional", label: msg("Professional"), desc: msg("Adds teams, campaigns, templates, automation and analytics.") },
  { id: "expert", label: msg("Expert"), desc: msg("Adds SMTP, DNS, keys, servers, queues, routing and logs.") },
];

export function Settings() {
  const { prefs, setPrefs } = useStore();
  const [app, setApp] = useState<NativeApp | null>(null);
  useEffect(() => setApp(nativeApp()), []);
  return (
    <div className="max-w-[1100px] mx-auto">
      <h1 className="text-[32px] font-extrabold">{t("Settings")}</h1>
      <p className="muted mt-1">{LIVE ? t("Your team, your account's security, and how SampMail looks.") : t("Make SampMail yours. These choices only change how things look, never what they do.")}</p>
      {LIVE && <LiveTeam />}
      {LIVE && <LiveSecurity />}
      {LIVE && <LiveSso />}
      {LIVE && <LiveScim />}
      {LIVE && <AccountData />}

      <section className="mt-7 glass p-5 grid gap-2 max-w-[560px]">
        <label htmlFor="sm-lang" className="text-[20px] font-bold">{t("Language")}</label>
        <LanguagePicker />
        <p className="text-[13px] faint m-0">{t("Menus, buttons and messages in My Email, sign-in and settings use this language. Other screens are in English for now. Translations were made with machine help: if something reads wrong, tell us.")}</p>
      </section>

      {app?.settings && (
        <section className="mt-7 glass p-5 grid gap-2 max-w-[560px]">
          <h2 className="text-[20px] font-bold m-0">{t("SampMail app")}</h2>
          <p className="text-[14px] muted m-0">{t("Change the server, turn App lock on or off, and see the app's version on this phone.")}</p>
          <button className="btn justify-self-start" onClick={() => app.settings?.()}>{t("Open app settings")}</button>
        </section>
      )}

      <section className="mt-7">
        <div className="flex items-center gap-2 mb-3"><h2 className="text-[20px] font-bold">{t("Interface mode")}</h2><InfoButton id="interface-modes" /></div>
        <div className="grid gap-3 sm:grid-cols-3" role="radiogroup" aria-label={t("Interface mode")}>
          {MODES.map((m) => (
            <button key={m.id} role="radio" aria-checked={prefs.mode === m.id} onClick={() => setPrefs({ mode: m.id })} className="glass lum-border p-4 text-left cursor-pointer"
              style={{ borderColor: prefs.mode === m.id ? "var(--accent-2)" : undefined }}>
              <span className="flex items-center gap-2"><b className="flex-1">{t(m.label)}</b>{prefs.mode === m.id && <Check size={16} className="tone-ok" />}</span>
              <span className="text-[14px] muted">{t(m.desc)}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-[20px] font-bold mb-3">{t("Theme")}</h2>
        <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(190px,1fr))]" role="radiogroup" aria-label={t("Theme")}>
          {themes.map((t) => (
            <button key={t.id} role="radio" aria-checked={prefs.theme === t.id} onClick={() => setPrefs({ theme: t.id })} className="glass card-lift p-3 text-left cursor-pointer"
              style={{ borderColor: prefs.theme === t.id ? "var(--accent-2)" : undefined }}>
              <span className="block h-16 rounded-[12px] relative overflow-hidden" style={{ background: t.swatch[0], border: "1px solid var(--border)" }}>
                <span className="absolute w-16 h-16 rounded-full -left-3 -top-4" style={{ background: t.swatch[1], filter: "blur(14px)", opacity: 0.85 }} />
                <span className="absolute w-12 h-12 rounded-full right-2 bottom-[-14px]" style={{ background: t.swatch[2], filter: "blur(12px)", opacity: 0.8 }} />
                <span className="absolute left-3 bottom-2 right-3 h-5 rounded-[6px]" style={{ background: "rgba(255,255,255,0.18)", border: "1px solid rgba(255,255,255,0.3)" }} />
              </span>
              <span className="flex items-center gap-2 mt-2"><b className="flex-1 text-[14px]">{t.name}</b>{prefs.theme === t.id && <Check size={15} className="tone-ok" />}</span>
              <span className="text-[12px] muted">{t.description}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="mt-8 glass p-5 grid gap-5 sm:grid-cols-2">
        <div>
          <h2 className="text-[17px] font-bold">{t("Text size")}</h2>
          <div className="tabs mt-2" role="radiogroup" aria-label={t("Text size")}>
            {(["normal", "large"] as const).map((s) => <button key={s} role="radio" aria-checked={prefs.fontSize === s} className="tab" onClick={() => setPrefs({ fontSize: s })}>{s === "normal" ? t("Normal") : t("Large")}</button>)}
          </div>
        </div>
        <div>
          <h2 className="text-[17px] font-bold">{t("Motion")}</h2>
          <div className="tabs mt-2" role="radiogroup" aria-label={t("Motion")}>
            {(["auto", "off"] as const).map((s) => <button key={s} role="radio" aria-checked={prefs.motion === s} className="tab" onClick={() => setPrefs({ motion: s })}>{s === "auto" ? t("Follow my system") : t("Reduce motion")}</button>)}
          </div>
          <p className="text-[13px] faint mt-2">{t("Performance Mode and High Contrast themes switch off blur and animation entirely.")}</p>
        </div>
      </section>
      <p className="text-[13px] faint mt-4">{t("Look, mode and language are saved on this device only.")}</p>
    </div>
  );
}
