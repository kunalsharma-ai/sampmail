"use client";

import { useEffect, useRef, useState } from "react";
import { guideById, guides } from "@sampmail/sampguide";
import { BookOpen, Play, Rocket, X } from "lucide-react";
import { atLeast, useStore, type Route } from "@/lib/store";

type Tab = "overview" | "how" | "example" | "technical";

const QUICK = ["create-email", "transactional", "mail-server", "ai-employee"];

/** SampGuide — premium glass information panel (master prompt, section 7). */
export function GuidePanel() {
  const { guideId, openGuide, prefs, go, startTour } = useStore();
  const [tab, setTab] = useState<Tab>("overview");
  const closeRef = useRef<HTMLButtonElement>(null);
  const g = guideId ? guideById(guideId) : undefined;

  useEffect(() => { setTab("overview"); if (guideId) closeRef.current?.focus(); }, [guideId]);
  useEffect(() => {
    if (!guideId) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") openGuide(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [guideId, openGuide]);

  if (!g) return null;
  const expert = atLeast(prefs.mode, "expert");
  const tabs: [Tab, string][] = [["overview", "Overview"], ["how", "How to use"], ["example", "Example"]];
  if (g.advanced && expert) tabs.push(["technical", "Technical"]);

  const Row = ({ q, a }: { q: string; a: string }) => (
    <div className="grid gap-1 py-3 border-b border-[var(--border)] last:border-0">
      <div className="text-[13px] font-semibold text-[var(--accent-2)]">{q}</div>
      <div>{a}</div>
    </div>
  );

  return (
    <>
      <div className="scrim fade-in" onClick={() => openGuide(null)} />
      <aside
        role="dialog" aria-modal="true" aria-labelledby="sg-title"
        className="glass glass-panel slide-in fixed z-[70] top-3 right-3 bottom-3 w-[min(460px,calc(100vw-24px))] flex flex-col overflow-hidden"
      >
        <header className="p-5 pb-3 flex items-start gap-3">
          <div className="dim-icon" style={{ ["--c1" as string]: "#00CFE8", ["--c2" as string]: "#875CFF" }}>
            <span className="display text-lg font-bold">i</span>
          </div>
          <div className="flex-1">
            <div className="text-[12px] font-semibold muted">SampGuide · your product guide</div>
            <h2 id="sg-title" className="text-[22px] font-bold">{g.title}</h2>
            <div className="flex gap-2 mt-2 flex-wrap">
              <span className="chip">{g.difficulty}</span>
              <span className="chip">Who: {g.who.split(".")[0]}</span>
            </div>
          </div>
          <button ref={closeRef} className="icon-btn" aria-label="Close SampGuide" onClick={() => openGuide(null)}><X size={18} /></button>
        </header>

        <div className="px-5 flex gap-2 flex-wrap" aria-label="Other guides">
          {QUICK.filter((id) => id !== g.id).map((id) => (
            <button key={id} className="btn btn-sm btn-ghost" onClick={() => openGuide(id)}>{guideById(id)?.title}</button>
          ))}
        </div>

        <div className="px-5 pt-3">
          <div className="tabs" role="tablist">
            {tabs.map(([id, label]) => (
              <button key={id} role="tab" aria-selected={tab === id} className="tab" onClick={() => setTab(id)}>{label}</button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-3" role="tabpanel">
          {tab === "overview" && (
            <>
              <Row q="What is this?" a={g.what} />
              <Row q="Why should I use it?" a={g.why} />
              <Row q="Where can I find it?" a={g.where} />
              <Row q="When should I use it?" a={g.when} />
              <Row q="Who can use it?" a={g.who} />
            </>
          )}
          {tab === "how" && (
            <>
              <ol className="grid gap-3 my-2 list-none p-0">
                {g.how.map((step, i) => (
                  <li key={i} className="flex gap-3 items-start">
                    <span className="grid place-items-center w-7 h-7 rounded-full text-[13px] font-bold shrink-0" style={{ background: "var(--surface-2)", border: "1px solid var(--border)" }}>{i + 1}</span>
                    <span className="pt-0.5">{step}</span>
                  </li>
                ))}
              </ol>
              <div className="py-3">
                <div className="text-[13px] font-semibold text-[var(--accent-2)] mb-1">What you need first</div>
                <ul className="m-0 pl-5">{g.requirements.map((r) => <li key={r}>{r}</li>)}</ul>
              </div>
              <Row q="What happens after?" a={g.result} />
            </>
          )}
          {tab === "example" && <Row q="A real-world example" a={g.example} />}
          {tab === "technical" && g.advanced && <Row q="Technical details (Expert)" a={g.advanced} />}

          {/* Safety is always visible, in every mode (section 6). */}
          <div className="mt-3 p-3 rounded-[14px] border" style={{ borderColor: "color-mix(in srgb, var(--warn) 45%, transparent)", background: "color-mix(in srgb, var(--warn) 9%, transparent)" }}>
            <div className="text-[13px] font-semibold tone-warn">Safety</div>
            <div>{g.safety}</div>
          </div>

          {g.related && g.related.length > 0 && (
            <div className="mt-4">
              <div className="text-[13px] font-semibold muted mb-2">Related</div>
              <div className="flex gap-2 flex-wrap">
                {g.related.map((r) => <button key={r} className="chip cursor-pointer" onClick={() => openGuide(r)}>{guides.find((x) => x.id === r)?.title}</button>)}
              </div>
            </div>
          )}
        </div>

        <footer className="p-4 border-t border-[var(--border)] grid grid-cols-2 gap-2">
          {g.tourId ? (
            <button className="btn" onClick={() => { openGuide(null); startTour(g.tourId!); }}><Play size={16} /> Show me</button>
          ) : <span />}
          {g.startRoute && (
            <button className="btn btn-primary" onClick={() => { openGuide(null); go(g.startRoute as Route); }}><Rocket size={16} /> Start setup</button>
          )}
          <button className="btn btn-ghost col-span-2" onClick={() => { openGuide(null); go("help"); }}><BookOpen size={16} /> Learn more in the Help Centre</button>
        </footer>
      </aside>
    </>
  );
}
