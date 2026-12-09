"use client";

import { useState } from "react";
import { Bot, Check, ChevronLeft, ChevronRight, FileUp, Lock, OctagonX, Pencil, Plus, ShieldCheck, X } from "lucide-react";
import { atLeast, useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";

const ROLES = [
  "AI Sales Executive", "AI Bidding Executive", "AI HR Executive", "AI Finance Assistant", "AI Project Manager", "AI Panel Manager",
  "AI Customer Support Executive", "AI Email Administrator", "AI Security Analyst", "AI Server Administrator", "AI Marketing Executive", "AI Research Assistant", "Custom AI Employee",
];

const ACTIONS = [
  { id: "read", label: "Read and summarise emails", locked: false },
  { id: "draft", label: "Draft replies", locked: false },
  { id: "classify", label: "Label and assign emails", locked: false },
  { id: "task", label: "Create tasks and reminders", locked: false },
  { id: "send", label: "Send replies (approved types only)", locked: false },
  { id: "crm", label: "Update CRM records", locked: false },
  { id: "money", label: "Payments, refunds or financial changes", locked: true },
  { id: "admin", label: "Admin credentials or server changes", locked: true },
  { id: "export", label: "Bulk export of customer data", locked: true },
];

const MODES = [
  { id: "read", label: "Read-only assistant", desc: "Summarises and suggests. Never writes or sends." },
  { id: "draft", label: "Draft and approval", desc: "Prepares replies; a person approves each one. Recommended to start." },
  { id: "auto", label: "Pre-approved workflows", desc: "Acts alone, only for the specific workflows you approved in advance." },
];

const AGENTS = [
  { name: "Asha", role: "AI Panel Manager", mailbox: "support@myfrequentrewards.com", mode: "Draft and approval", today: 64, pending: 14, on: true },
  { name: "Vikram", role: "AI Bidding Executive", mailbox: "bids@frequentresearch.com", mode: "Read-only assistant", today: 9, pending: 0, on: true },
  { name: "Meera", role: "AI HR Executive", mailbox: "careers@frequentresearch.com", mode: "Pre-approved workflows", today: 22, pending: 2, on: true },
];

const DRAFTS = [
  { id: "d1", from: "rohit.k@gmail.com", subject: "Points not credited for survey FR-2291", draft: "Hi Rohit, thanks for letting us know. I checked your account: the survey was completed on 7 Dec and your 120 points are pending quality review, which takes up to 72 hours. They'll appear by 10 Dec. If not, reply here and we'll escalate.", why: "Matched knowledge article “Points pending after survey” and the panellist's completion record.", confidence: "High" },
  { id: "d2", from: "s.fernandes@outlook.com", subject: "Delete my account", draft: "Hi Sofia, we're sorry to see you go. To protect your data, please confirm the deletion using the secure link we've just sent to this address. Once confirmed, your profile and data are removed within 30 days, as described in our privacy policy.", why: "Account deletion is a sensitive request, so this always needs approval.", confidence: "Medium" },
];

function CreateWizard({ onClose }: { onClose: () => void }) {
  const { notify } = useStore();
  const [s, setS] = useState(0);
  const [role, setRole] = useState("AI Customer Support Executive");
  const [name, setName] = useState("Asha");
  const [mailbox, setMailbox] = useState("support@myfrequentrewards.com");
  const [dept, setDept] = useState("Panel support");
  const [files, setFiles] = useState<string[]>(["Rewards FAQ.pdf", "Redemption policy 2026.docx"]);
  const [allowed, setAllowed] = useState<string[]>(["read", "draft", "classify"]);
  const [mode, setMode] = useState("draft");
  const [limit, setLimit] = useState(100);
  const [hours, setHours] = useState("09:00–19:00 IST, Mon–Sat");
  const STEPS = ["Role", "Identity", "Knowledge", "Permissions", "Mode & limits", "Review"];
  const nameErr = !name.trim() ? "Give your AI employee a name." : "";

  return (
    <>
      <div className="scrim fade-in" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-labelledby="ai-title" className="glass glass-panel fade-in fixed z-[70] inset-x-3 top-[3vh] bottom-[3vh] mx-auto max-w-[820px] flex flex-col overflow-hidden">
        <header className="p-5 pb-3 flex items-center gap-3">
          <div className="dim-icon" style={{ ["--c1" as string]: "#875CFF", ["--c2" as string]: "#00CFE8" }}><Bot size={20} /></div>
          <div className="flex-1"><h2 id="ai-title" className="text-[21px] font-bold">Create an AI employee</h2><div className="text-[13px] muted">Step {s + 1} of {STEPS.length}: {STEPS[s]}</div></div>
          <InfoButton id="ai-employee" />
          <button className="icon-btn" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="flex-1 overflow-y-auto p-5 grid gap-4 content-start">
          {s === 0 && (<><h3 className="text-[19px] font-bold">What job should it do?</h3>
            <div className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(220px,1fr))]" role="radiogroup">
              {ROLES.map((r) => <button key={r} role="radio" aria-checked={role === r} onClick={() => setRole(r)} className="text-left p-3 rounded-[14px] border cursor-pointer text-[14px] font-semibold"
                style={{ borderColor: role === r ? "var(--accent-2)" : "var(--border)", background: role === r ? "var(--surface-2)" : "var(--surface)" }}>{r}</button>)}
            </div></>)}
          {s === 1 && (<div className="grid gap-4 max-w-[560px]">
            <div className="field"><label htmlFor="ai-name">Name</label><input id="ai-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />{nameErr && <div className="error-text">{nameErr}</div>}<div className="hint">Emails it drafts are signed “{name || "Name"} (AI assistant), on behalf of the team”. SampMail never hides that a message was AI-drafted.</div></div>
            <div className="field"><label htmlFor="ai-mb">Mailbox it works in</label><select id="ai-mb" className="input" value={mailbox} onChange={(e) => setMailbox(e.target.value)}>{["support@myfrequentrewards.com", "bids@frequentresearch.com", "careers@frequentresearch.com", "accounts@talk2tax.example"].map((m) => <option key={m}>{m}</option>)}</select></div>
            <div className="field"><label htmlFor="ai-dept">Department</label><input id="ai-dept" className="input" value={dept} onChange={(e) => setDept(e.target.value)} /></div>
          </div>)}
          {s === 2 && (<><h3 className="text-[19px] font-bold">What should it know?</h3><p className="m-0 muted">Add documents it may use to answer. They stay in this organisation's private knowledge base and are never used to train shared models.</p>
            <label className="glass p-5 text-center cursor-pointer border-dashed grid gap-1 justify-items-center" style={{ borderRadius: 16 }}>
              <FileUp size={22} className="tone-info" /><b>Add files</b><span className="text-[13px] muted">PDF, Word, Excel or text</span>
              <input type="file" multiple className="sr-only" onChange={(e) => { const list = Array.from(e.target.files ?? []).map((f) => f.name); if (list.length) setFiles((x) => [...x, ...list]); }} />
            </label>
            <ul className="list-none p-0 m-0 grid gap-1.5">{files.map((f) => <li key={f} className="flex items-center gap-2 p-2.5 rounded-[12px]" style={{ background: "var(--surface)" }}><Check size={15} className="tone-ok" /><span className="flex-1 text-[14px]">{f}</span><button className="icon-btn" style={{ width: 28, height: 28 }} aria-label={`Remove ${f}`} onClick={() => setFiles(files.filter((x) => x !== f))}><X size={13} /></button></li>)}</ul>
            <p className="text-[12px] faint m-0">Prototype: file names are listed only; nothing is uploaded or read.</p></>)}
          {s === 3 && (<><h3 className="text-[19px] font-bold">What may it do?</h3>
            <ul className="list-none p-0 m-0 grid gap-1.5">
              {ACTIONS.map((a) => (
                <li key={a.id}><label className={`flex items-center gap-3 p-3 rounded-[12px] ${a.locked ? "opacity-70" : "cursor-pointer"}`} style={{ background: "var(--surface)" }}>
                  {a.locked ? <Lock size={18} className="tone-danger shrink-0" /> : <input type="checkbox" className="w-5 h-5 accent-[var(--accent)]" checked={allowed.includes(a.id)} onChange={() => setAllowed(allowed.includes(a.id) ? allowed.filter((x) => x !== a.id) : [...allowed, a.id])} />}
                  <span className="flex-1 text-[14px]">{a.label}</span>{a.locked && <span className="chip tone-danger">Never allowed</span>}
                </label></li>
              ))}
            </ul>
            <p className="text-[13px] muted m-0">Money, admin access and bulk data export are blocked for every AI employee, whatever its mode.</p></>)}
          {s === 4 && (<><h3 className="text-[19px] font-bold">How independent should it be?</h3>
            <div className="grid gap-2" role="radiogroup">{MODES.map((m) => <button key={m.id} role="radio" aria-checked={mode === m.id} onClick={() => setMode(m.id)} className="text-left p-4 rounded-[16px] border cursor-pointer"
              style={{ borderColor: mode === m.id ? "var(--accent-2)" : "var(--border)", background: mode === m.id ? "var(--surface-2)" : "var(--surface)" }}><b className="block">{m.label}</b><span className="text-[13px] muted">{m.desc}</span></button>)}</div>
            {mode === "auto" && <div role="alert" className="p-3 rounded-[12px] border tone-warn text-[14px]" style={{ borderColor: "currentColor" }}>Only messages matching workflows you pre-approved are sent without review. Everything else still waits for a person.</div>}
            <div className="grid sm:grid-cols-2 gap-4">
              <div className="field"><label htmlFor="ai-lim">Most emails per day: <b>{limit}</b></label><input id="ai-lim" type="range" min={10} max={1000} step={10} value={limit} onChange={(e) => setLimit(+e.target.value)} className="w-full accent-[var(--accent)]" /></div>
              <div className="field"><label htmlFor="ai-hrs">Working hours</label><input id="ai-hrs" className="input" value={hours} onChange={(e) => setHours(e.target.value)} /></div>
            </div></>)}
          {s === 5 && (<><h3 className="text-[19px] font-bold">Review</h3>
            <dl className="grid sm:grid-cols-2 gap-x-8 gap-y-3 m-0">
              {[["Name", name], ["Role", role], ["Mailbox", mailbox], ["Department", dept], ["Knowledge", `${files.length} documents`], ["Allowed", ACTIONS.filter((a) => allowed.includes(a.id)).map((a) => a.label).join(", ") || "Nothing yet"], ["Mode", MODES.find((m) => m.id === mode)!.label], ["Limits", `${limit} emails/day · ${hours}`]].map(([k, v]) => <div key={k}><dt className="text-[13px] muted">{k}</dt><dd className="m-0 font-semibold">{v}</dd></div>)}
            </dl>
            <div className="glass p-4 text-[14px]" style={{ borderRadius: 16 }}><div className="flex items-center gap-2 font-bold"><ShieldCheck size={16} className="tone-info" /> Always on</div><ul className="m-0 mt-2 pl-5 grid gap-1"><li>Runs only on SampMail's own servers. No request goes to an outside AI company.</li><li>Every action is logged and can be reviewed.</li><li>An emergency stop pauses it instantly.</li></ul></div></>)}
        </div>
        <footer className="p-4 border-t border-[var(--border)] flex items-center gap-2">
          <button className="btn" disabled={s === 0} onClick={() => setS(s - 1)}><ChevronLeft size={16} /> Back</button>
          <span className="flex-1" />
          {s < STEPS.length - 1 ? <button className="btn btn-primary" disabled={s === 1 && !!nameErr} onClick={() => setS(s + 1)}>Continue <ChevronRight size={16} /></button>
            : <button className="btn btn-primary" onClick={() => { notify("Prototype: AI employees start working once private AI is deployed in Phase 9–10."); onClose(); }}>Create {name}</button>}
        </footer>
      </div>
    </>
  );
}

export function AiCentre() {
  const { prefs, notify } = useStore();
  const expert = atLeast(prefs.mode, "expert");
  const [wiz, setWiz] = useState(false);
  const [agents, setAgents] = useState(AGENTS);
  const [drafts, setDrafts] = useState(DRAFTS);
  const decide = (id: string, ok: boolean) => { setDrafts((d) => d.filter((x) => x.id !== id)); notify(ok ? "Prototype: approved. Nothing was sent." : "Draft rejected. Asha will learn from your feedback."); };

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">AI Centre</h1><InfoButton id="ai-employee" /><SimBadge />
        <span className="flex-1" />
        <button className="btn btn-primary" data-tour="ai-create" onClick={() => setWiz(true)}><Plus size={16} /> Create AI employee</button>
      </div>
      <p className="muted mt-1 max-w-[760px]">AI employees help with email inside the limits you set. They run on SampMail's own private servers, and nothing is sent to outside AI services.</p>
      <div className="p-3 mt-3 rounded-[12px] text-[13px] tone-warn border" style={{ borderColor: "currentColor" }}>Prototype: the drafts below were written by hand to show the experience. The private AI models arrive in Phase 9.</div>

      <div className="grid gap-3 mt-5 grid-cols-[repeat(auto-fill,minmax(300px,1fr))]">
        {agents.map((a, i) => (
          <article key={a.name} className="glass lum-border p-4 grid gap-3 content-start">
            <div className="flex items-center gap-3">
              <div className="dim-icon" style={{ width: 44, height: 44, borderRadius: 999, ["--c1" as string]: "#875CFF", ["--c2" as string]: "#00CFE8" }}><Bot size={20} /></div>
              <div className="flex-1"><b className="block">{a.name}</b><span className="text-[13px] muted">{a.role}</span></div>
              <span className={`chip ${a.on ? "tone-ok" : "tone-danger"}`}><span className={`dot ${a.on ? "dot-live" : ""}`} />{a.on ? "Working" : "Stopped"}</span>
            </div>
            <div className="text-[13px] muted break-all">{a.mailbox} · {a.mode}</div>
            <div className="flex gap-5 text-[13px]"><div><b className="text-[16px] block">{a.today}</b><span className="faint">actions today</span></div><div><b className="text-[16px] block">{a.pending}</b><span className="faint">waiting for approval</span></div></div>
            <button className={`btn btn-sm ${a.on ? "" : "btn-primary"}`} onClick={() => setAgents(agents.map((x, j) => (j === i ? { ...x, on: !x.on } : x)))}>{a.on ? <><OctagonX size={14} className="tone-danger" /> Emergency stop</> : "Resume"}</button>
          </article>
        ))}
      </div>

      <section className="mt-7">
        <h2 className="text-[20px] font-bold mb-3">Waiting for your approval</h2>
        {drafts.length === 0 && <div className="glass p-6 text-center muted">All caught up. New drafts will appear here.</div>}
        <div className="grid gap-3">
          {drafts.map((d) => (
            <article key={d.id} className="glass p-4 grid gap-2">
              <div className="flex items-center gap-2 flex-wrap"><b className="flex-1">{d.subject}</b><span className="chip">Confidence: {d.confidence}</span></div>
              <div className="text-[13px] muted">From {d.from} · drafted by Asha (AI)</div>
              <p className="m-0 p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>{d.draft}</p>
              <div className="text-[13px] muted"><b>Why this answer:</b> {d.why}</div>
              <div className="flex gap-2 flex-wrap"><button className="btn btn-sm btn-primary" onClick={() => decide(d.id, true)}><Check size={14} /> Approve and send</button><button className="btn btn-sm" onClick={() => notify("Prototype: editing opens the composer in the full build.")}><Pencil size={14} /> Edit</button><button className="btn btn-sm btn-ghost" onClick={() => decide(d.id, false)}><X size={14} /> Reject</button></div>
            </article>
          ))}
        </div>
      </section>

      {expert && (
        <section className="glass p-5 mt-7">
          <h2 className="text-[18px] font-bold">Models (Expert)</h2>
          <p className="text-[14px] muted mt-1 mb-0">Model selection happens in Phase 9 after licence checks and evaluation. Candidates are self-hosted open-weight models served by vLLM on SampMail GPU servers, with llama.cpp as a CPU fallback and a local embedding model for search. Cloud and Core each get their own inference servers and knowledge bases.</p>
        </section>
      )}
      {wiz && <CreateWizard onClose={() => setWiz(false)} />}
    </div>
  );
}
