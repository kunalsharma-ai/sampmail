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

const MODES: { id: Mode; label: string; desc: string }[] = [
  { id: "simple", label: "Simple", desc: "Everyday tasks only. Best for most people." },
  { id: "professional", label: "Professional", desc: "Adds teams, campaigns, templates, automation and analytics." },
  { id: "expert", label: "Expert", desc: "Adds SMTP, DNS, keys, servers, queues, routing and logs." },
];

export function Settings() {
  const { prefs, setPrefs } = useStore();
  return (
    <div className="max-w-[1100px] mx-auto">
      <h1 className="text-[32px] font-extrabold">Settings</h1>
      <p className="muted mt-1">{LIVE ? "Your team, your account's security, and how SampMail looks." : "Make SampMail yours. These choices only change how things look, never what they do."}</p>
      {LIVE && <LiveTeam />}
      {LIVE && <LiveSecurity />}
      {LIVE && <LiveSso />}
      {LIVE && <LiveScim />}

      <section className="mt-7">
        <div className="flex items-center gap-2 mb-3"><h2 className="text-[20px] font-bold">Interface mode</h2><InfoButton id="interface-modes" /></div>
        <div className="grid gap-3 sm:grid-cols-3" role="radiogroup" aria-label="Interface mode">
          {MODES.map((m) => (
            <button key={m.id} role="radio" aria-checked={prefs.mode === m.id} onClick={() => setPrefs({ mode: m.id })} className="glass lum-border p-4 text-left cursor-pointer"
              style={{ borderColor: prefs.mode === m.id ? "var(--accent-2)" : undefined }}>
              <span className="flex items-center gap-2"><b className="flex-1">{m.label}</b>{prefs.mode === m.id && <Check size={16} className="tone-ok" />}</span>
              <span className="text-[14px] muted">{m.desc}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-[20px] font-bold mb-3">Theme</h2>
        <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(190px,1fr))]" role="radiogroup" aria-label="Theme">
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
          <h2 className="text-[17px] font-bold">Text size</h2>
          <div className="tabs mt-2" role="radiogroup" aria-label="Text size">
            {(["normal", "large"] as const).map((s) => <button key={s} role="radio" aria-checked={prefs.fontSize === s} aria-selected={prefs.fontSize === s} className="tab" onClick={() => setPrefs({ fontSize: s })}>{s === "normal" ? "Normal" : "Large"}</button>)}
          </div>
        </div>
        <div>
          <h2 className="text-[17px] font-bold">Motion</h2>
          <div className="tabs mt-2" role="radiogroup" aria-label="Motion">
            {(["auto", "off"] as const).map((s) => <button key={s} role="radio" aria-checked={prefs.motion === s} aria-selected={prefs.motion === s} className="tab" onClick={() => setPrefs({ motion: s })}>{s === "auto" ? "Follow my system" : "Reduce motion"}</button>)}
          </div>
          <p className="text-[13px] faint mt-2">Performance Mode and High Contrast themes switch off blur and animation entirely.</p>
        </div>
      </section>
      <p className="text-[13px] faint mt-4">Preferences are saved in this browser only. Account-wide preferences arrive with sign-in in Phase 2.</p>
    </div>
  );
}
