"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { guides, searchIntents } from "@sampmail/sampguide";
import { ArrowRight, BookOpen, CornerDownLeft, Search } from "lucide-react";
import { atLeast, useStore, type Route } from "@/lib/store";
import { nav } from "@/lib/nav";
import { t, msg, tx } from "@/lib/i18n";

interface Result { key: string; label: string; sub: string; kind: "Action" | "Page" | "Guide"; run: () => void }

const SUGGESTIONS = [
  msg("I want to create a new email address"),
  msg("How do I send an OTP from my website?"),
  msg("Why are my emails not being delivered?"),
  msg("Change to dark mode"),
];

/** Universal search + command palette with natural-language intent (section 10). */
export function CommandPalette() {
  const { paletteOpen, setPaletteOpen, go, openGuide, prefs } = useStore();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPaletteOpen(true); }
      if (e.key === "/" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) { e.preventDefault(); setPaletteOpen(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setPaletteOpen]);

  useEffect(() => { if (paletteOpen) { setQ(""); setSel(0); setTimeout(() => inputRef.current?.focus(), 10); } }, [paletteOpen]);

  const results = useMemo<Result[]>(() => {
    const close = () => setPaletteOpen(false);
    const out: Result[] = [];
    for (const m of searchIntents(q)) {
      if (!atLeast(prefs.mode, m.action.mode) && m.action.mode === "expert") continue;
      out.push({ key: "a-" + m.action.id, label: m.action.label, sub: m.action.description, kind: "Action", run: () => { close(); go(m.action.route as Route); } });
    }
    const lq = q.trim().toLowerCase();
    if (lq) {
      for (const n of nav) if (n.label.toLowerCase().includes(lq) || t(n.label).toLowerCase().includes(lq)) out.push({ key: "p-" + n.route, label: t(n.label), sub: t("Go to page"), kind: "Page", run: () => { close(); go(n.route); } });
      for (const g of guides) if (g.title.toLowerCase().includes(lq) || g.what.toLowerCase().includes(lq)) out.push({ key: "g-" + g.id, label: t("What is {title}?", { title: g.title }), sub: g.what, kind: "Guide", run: () => { close(); openGuide(g.id); } });
    }
    const seen = new Set<string>();
    return out.filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true))).slice(0, 8);
  }, [q, prefs.mode, go, openGuide, setPaletteOpen]);

  if (!paletteOpen) return null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") setPaletteOpen(false);
    if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(s + 1, results.length - 1)); }
    if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
    if (e.key === "Enter" && results[sel]) results[sel].run();
  };

  return (
    <>
      <div className="scrim fade-in" onClick={() => setPaletteOpen(false)} />
      <div role="dialog" aria-modal="true" aria-label={t("Search SampMail")} className="glass glass-panel fade-in fixed z-[70] left-1/2 top-[12vh] -translate-x-1/2 w-[min(640px,calc(100vw-24px))] overflow-hidden" onKeyDown={onKeyDown}>
        <div className="flex items-center gap-3 px-4 border-b border-[var(--border)]">
          <Search size={18} className="muted" />
          <input
            ref={inputRef} value={q} onChange={(e) => { setQ(e.target.value); setSel(0); }}
            placeholder={t("Describe what you want to do…")} aria-label={t("Describe what you want to do")}
            className="flex-1 bg-transparent border-0 outline-none h-14 text-[16px]"
            role="combobox" aria-expanded={results.length > 0} aria-controls="sm-palette-list"
          />
          <span className="kbd">Esc</span>
        </div>
        <ul id="sm-palette-list" role="listbox" className="list-none m-0 p-2 max-h-[52vh] overflow-y-auto">
          {q.trim() === "" && (
            <li className="p-3">
              <div className="text-[13px] font-semibold muted mb-2">{t("Try asking in your own words")}</div>
              <div className="flex flex-col gap-1">
                {SUGGESTIONS.map((s) => <button key={s} className="btn btn-ghost btn-sm justify-start" onClick={() => setQ(t(s))}><ArrowRight size={14} /> {t(s)}</button>)}
              </div>
            </li>
          )}
          {q.trim() !== "" && results.length === 0 && (
            <li className="p-4 muted">
              {tx("No match yet. Try different words, or {link}.", { link: <button className="underline bg-transparent border-0 cursor-pointer text-[var(--accent-2)]" onClick={() => { setPaletteOpen(false); go("help"); }}>{t("search the Help Centre")}</button> })}
            </li>
          )}
          {results.map((r, i) => (
            <li key={r.key} role="option" aria-selected={i === sel}>
              <button
                className="w-full text-left flex items-center gap-3 p-3 rounded-[12px] border-0 cursor-pointer"
                style={{ background: i === sel ? "var(--surface-2)" : "transparent" }}
                onMouseEnter={() => setSel(i)} onClick={r.run}
              >
                <span className="chip">{r.kind === "Guide" ? <BookOpen size={12} /> : null}{t(r.kind)}</span>
                <span className="flex-1">
                  <span className="block font-semibold">{r.label}</span>
                  <span className="block text-[13px] muted truncate">{r.sub}</span>
                </span>
                {i === sel && <CornerDownLeft size={16} className="muted" />}
              </button>
            </li>
          ))}
        </ul>
        <div className="px-4 py-2 border-t border-[var(--border)] text-[12px] faint flex gap-3 flex-wrap">
          <span><span className="kbd">↑</span> <span className="kbd">↓</span> {t("to move")}</span>
          <span><span className="kbd">{t("Enter")}</span> {t("to open")}</span>
          <span>{t("Matching runs in your browser. Private AI search arrives in Phase 9.")}</span>
        </div>
      </div>
    </>
  );
}
