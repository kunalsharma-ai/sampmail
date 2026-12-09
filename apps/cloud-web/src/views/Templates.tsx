"use client";

import { useState } from "react";
import { History } from "lucide-react";
import type { Template } from "@sampmail/email-builder";
import { useStore } from "@/lib/store";
import { SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveTemplates } from "./LiveTemplates";
import { STARTERS, StudioEditor } from "./TemplateStudio";

const VERSIONS = [{ v: "v3", who: "Meera", when: "Today 16:20", note: "Shorter subject" }, { v: "v2", who: "Kunal", when: "2 Dec", note: "Approved for production" }, { v: "v1", who: "Rahul", when: "28 Nov", note: "First draft" }];

export function Templates() {
  return LIVE ? <LiveTemplates /> : <DemoTemplates />;
}

function DemoTemplates() {
  const { notify } = useStore();
  const [starter, setStarter] = useState<keyof typeof STARTERS>("survey");
  const [t, setT] = useState<Template>(STARTERS.survey.t);
  const [sample, setSample] = useState(STARTERS.survey.sample);
  const [kind, setKind] = useState<"marketing" | "transactional">("marketing");
  const load = (k: keyof typeof STARTERS) => { setStarter(k); setT(STARTERS[k].t); setSample(STARTERS[k].sample); setKind(STARTERS[k].kind); };
  return (
    <div className="max-w-[1400px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[30px] font-extrabold">Template Studio</h1><SimBadge />
        <span className="flex-1" />
        <div className="tabs" role="tablist" aria-label="Starter template">{(Object.keys(STARTERS) as (keyof typeof STARTERS)[]).map((k) => <button key={k} role="tab" aria-selected={starter === k} className="tab" onClick={() => load(k)}>{STARTERS[k].t.name}</button>)}</div>
      </div>
      <p className="muted mt-1">Build emails from blocks. The output is real, email-client-safe HTML and plain text, checked before it can be used.</p>
      <StudioEditor key={starter} t={t} setT={setT} sample={sample} setSample={setSample} kind={kind} setKind={setKind} initialSel={starter === "survey" ? "s4" : null}
        actions={(issues) => <button className="btn btn-primary mt-2" disabled={issues.some((s) => s.level === "error")} onClick={() => notify("Prototype: saved as a new version on this page only. Approval workflows arrive in Phase 5.")}>Save and send for approval</button>}
        extra={<div className="glass p-4 grid gap-2">
          <b className="flex items-center gap-2"><History size={15} /> Versions</b>
          {VERSIONS.map((v) => <div key={v.v} className="text-[13px] flex gap-2"><span className="chip">{v.v}</span><span className="flex-1 muted">{v.note} · {v.who}, {v.when}</span></div>)}
        </div>} />
    </div>
  );
}


