"use client";

import { useState } from "react";
import { BookOpen, Cpu, FileText, FileUp, RefreshCw, Search, Trash2 } from "lucide-react";
import { useStore } from "@/lib/store";

const DOCS = [
  { name: "Rewards FAQ.pdf", base: "MFR support", chunks: 214, status: "Ready", updated: "2 Dec", access: "MFR support team + Asha" },
  { name: "Redemption policy 2026.docx", base: "MFR support", chunks: 61, status: "Ready", updated: "28 Nov", access: "MFR support team + Asha" },
  { name: "Bid response library.xlsx", base: "Sales", chunks: 1_402, status: "Indexing 64%", updated: "Today", access: "Sales + Vikram" },
  { name: "Leave policy.pdf", base: "HR", chunks: 38, status: "Ready", updated: "4 Nov", access: "HR + Meera" },
  { name: "Salary bands 2026.xlsx", base: "HR", chunks: 0, status: "Blocked", updated: "Today", access: "Not indexed: marked confidential" },
];

const SLOTS = [
  { task: "Writing and replies", model: "Open-weight 8B instruct (candidate)", runtime: "vLLM · GPU", p95: "1.9 s", load: 41, state: "Evaluating" },
  { task: "Thread summaries", model: "Same model, shorter context", runtime: "vLLM · GPU", p95: "1.2 s", load: 18, state: "Evaluating" },
  { task: "Search (embeddings)", model: "Open-weight multilingual embedder (candidate)", runtime: "CPU", p95: "40 ms", load: 9, state: "Evaluating" },
  { task: "Phishing and intent classifier", model: "Small fine-tuned classifier (to be trained)", runtime: "CPU", p95: "—", load: 0, state: "Planned" },
];

export function AiKnowledge({ expert }: { expert: boolean }) {
  const { notify } = useStore();
  const [docs, setDocs] = useState(DOCS);
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState(false);

  return (
    <>
      <section className="glass p-5 mt-7 grid gap-3">
        <div className="flex items-center gap-2 flex-wrap">
          <h2 className="text-[20px] font-bold flex-1 flex items-center gap-2"><BookOpen size={20} /> Knowledge base</h2>
          <button className="btn btn-sm" onClick={() => notify("Prototype: uploads are indexed on SampMail's own servers in Phase 9.")}><FileUp size={14} /> Add documents</button>
        </div>
        <p className="text-[14px] muted m-0">Documents AI employees may use to answer. Each document keeps its access rules: an AI only sees what the people it works for can see.</p>
        <div className="scroll-x">
          <table className="w-full text-[14px] border-collapse min-w-[640px]">
            <thead><tr className="text-left muted text-[13px]"><th className="py-2 pr-3 font-semibold">Document</th><th className="py-2 pr-3 font-semibold">Base</th><th className="py-2 pr-3 font-semibold">Who can use it</th><th className="py-2 pr-3 font-semibold">Status</th><th /></tr></thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.name} className="border-t border-[var(--border)]">
                  <td className="py-2.5 pr-3"><div className="font-semibold flex items-center gap-2"><FileText size={15} />{d.name}</div>{expert && <div className="text-[12px] muted">{d.chunks.toLocaleString("en-IN")} chunks · updated {d.updated}</div>}</td>
                  <td className="py-2.5 pr-3">{d.base}</td>
                  <td className="py-2.5 pr-3 text-[13px] muted">{d.access}</td>
                  <td className="py-2.5 pr-3"><span className={`chip ${d.status === "Ready" ? "tone-ok" : d.status === "Blocked" ? "tone-danger" : "tone-info"}`}>{d.status}</span></td>
                  <td className="py-2.5 text-right whitespace-nowrap">
                    <button className="icon-btn" aria-label={`Re-index ${d.name}`} onClick={() => notify("Prototype: re-indexing is simulated.")}><RefreshCw size={15} /></button>
                    <button className="icon-btn" aria-label={`Remove ${d.name}`} onClick={() => { setDocs(docs.filter((x) => x.name !== d.name)); notify(`Removed ${d.name} and its index (preview only).`); }}><Trash2 size={15} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="grid gap-2 p-3 rounded-[14px]" style={{ background: "var(--surface)" }}>
          <div className="text-[13px] font-semibold">Test what the AI would find</div>
          <form className="flex gap-2 flex-wrap" onSubmit={(e) => { e.preventDefault(); setAsked(true); }}>
            <input className="input flex-1 min-w-[220px]" placeholder="e.g. How long do pending points take?" aria-label="Test question" value={q} onChange={(e) => { setQ(e.target.value); setAsked(false); }} />
            <button className="btn" type="submit"><Search size={15} /> Search</button>
          </form>
          {asked && (
            <div className="text-[14px] grid gap-1">
              <div><b>Rewards FAQ.pdf</b>, section 4.2: “Points from completed surveys stay pending for up to 72 hours while responses pass quality review.”</div>
              <div className="text-[12px] faint">Sample result written by hand. Real search uses the local embedding model in Phase 9.</div>
            </div>
          )}
        </div>
      </section>

      {expert && (
        <section className="glass p-5 mt-4 grid gap-3">
          <h2 className="text-[20px] font-bold flex items-center gap-2"><Cpu size={20} /> Models (Expert)</h2>
          <p className="text-[14px] muted m-0">All models are self-hosted open-weight models on SampMail's own servers. Final choices are made in Phase 9 after licence checks and evaluation on real (consented) email tasks. Cloud and Core run separate inference servers and knowledge bases.</p>
          <div className="scroll-x">
            <table className="w-full text-[14px] border-collapse min-w-[680px]">
              <thead><tr className="text-left muted text-[13px]"><th className="py-2 pr-3 font-semibold">Task</th><th className="py-2 pr-3 font-semibold">Model</th><th className="py-2 pr-3 font-semibold">Runs on</th><th className="py-2 pr-3 font-semibold text-right">p95</th><th className="py-2 pr-3 font-semibold">Load</th><th className="py-2 font-semibold">State</th></tr></thead>
              <tbody>
                {SLOTS.map((s) => (
                  <tr key={s.task} className="border-t border-[var(--border)]">
                    <td className="py-2.5 pr-3 font-semibold">{s.task}</td><td className="py-2.5 pr-3 text-[13px]">{s.model}</td><td className="py-2.5 pr-3 text-[13px] mono">{s.runtime}</td>
                    <td className="py-2.5 pr-3 text-right">{s.p95}</td>
                    <td className="py-2.5 pr-3 min-w-[110px]"><div className="h-1.5 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${s.load}%`, background: "var(--accent-3)" }} /></div></td>
                    <td className="py-2.5"><span className={`chip ${s.state === "Planned" ? "" : "tone-info"}`}>{s.state}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[12px] faint m-0">Numbers are simulated. Prompts and emails never leave SampMail servers and are not used for training without written consent.</p>
        </section>
      )}
    </>
  );
}
