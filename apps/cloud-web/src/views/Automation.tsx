"use client";

import { useState } from "react";
import { Bell, Check, ChevronLeft, Clock, FileText, GitBranch, Hand, Mail, Play, Plus, Power, Sparkles, Trash2, Webhook, X, Zap, type LucideIcon } from "lucide-react";
import { useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveAutomation } from "./LiveAutomation";

type Kind = "trigger" | "condition" | "email" | "wait" | "task" | "approval" | "webhook" | "notify";
interface Step { id: string; kind: Kind; title: string; detail: string }
interface Flow { trigger: Step; condition?: Step; yes: Step[]; no: Step[] }

const META: Record<Kind, { icon: LucideIcon; c1: string; c2: string; label: string }> = {
  trigger: { icon: Zap, c1: "#E7C58B", c2: "#FF7185", label: "When" },
  condition: { icon: GitBranch, c1: "#875CFF", c2: "#315CF5", label: "If" },
  email: { icon: Mail, c1: "#315CF5", c2: "#00CFE8", label: "Send email" },
  wait: { icon: Clock, c1: "#10182C", c2: "#315CF5", label: "Wait" },
  task: { icon: FileText, c1: "#00CFA6", c2: "#00CFE8", label: "Create task" },
  approval: { icon: Hand, c1: "#E7C58B", c2: "#875CFF", label: "Ask approval" },
  webhook: { icon: Webhook, c1: "#00CFE8", c2: "#875CFF", label: "Call app" },
  notify: { icon: Bell, c1: "#FF7185", c2: "#875CFF", label: "Notify person" },
};

let n = 0;
const st = (kind: Kind, title: string, detail: string): Step => ({ id: `s${++n}`, kind, title, detail });

const TEMPLATES: { id: string; name: string; desc: string; flow: () => Flow }[] = [
  { id: "invoice", name: "Invoice reminder", desc: "Talk2Tax: send invoice, remind if unpaid", flow: () => ({
    trigger: st("trigger", "Invoice due date passed", "Talk2Tax · invoice.overdue"),
    condition: st("condition", "Still unpaid?", "invoice.status = unpaid"),
    yes: [st("email", "Send polite reminder", "Template: payment-reminder · attach invoice PDF"), st("wait", "Wait 7 days", "Business days only"), st("approval", "Finance approves final notice", "Approver: Finance Admin")],
    no: [st("notify", "Mark as settled", "Tell finance@frequentresearch.com")],
  }) },
  { id: "welcome", name: "Panel welcome", desc: "Turn2Opinion: welcome new panellists", flow: () => ({
    trigger: st("trigger", "Panellist registered", "Turn2Opinion · user.registered"),
    condition: st("condition", "Gave marketing consent?", "consent.marketing = true"),
    yes: [st("email", "Send welcome series email 1", "Template: welcome-1"), st("wait", "Wait 3 days", ""), st("email", "Send first survey tips", "Template: welcome-2")],
    no: [st("email", "Send account confirmation only", "Template: account-confirmed")],
  }) },
  { id: "support", name: "Support triage", desc: "Assign support emails by topic", flow: () => ({
    trigger: st("trigger", "Email received", "support@myfrequentrewards.com"),
    condition: st("condition", "Mentions redemption or points?", "subject or body contains: redeem, points, voucher"),
    yes: [st("task", "Assign to Rewards team", "Due in 4 business hours")],
    no: [st("task", "Assign to General support", "Due in 1 business day")],
  }) },
];

/** Plain-language workflow creation. Rule-based keyword matching in the prototype; SampAI Automation (Phase 10) replaces it. */
function fromSentence(text: string): Flow | null {
  const t = text.toLowerCase();
  if (/invoice|unpaid|payment/.test(t)) return TEMPLATES[0].flow();
  if (/regist|sign ?up|join|welcome/.test(t)) return TEMPLATES[1].flow();
  if (/support|assign|ticket|triage/.test(t)) return TEMPLATES[2].flow();
  return null;
}

function Node({ s, onRemove, active }: { s: Step; onRemove?: () => void; active?: boolean }) {
  const m = META[s.kind];
  return (
    <div className="glass lum-border p-3 flex items-center gap-3 w-full max-w-[340px] mx-auto transition-all" style={{ borderRadius: 16, boxShadow: active ? "0 0 0 2px var(--ok)" : undefined }}>
      <div className="dim-icon" style={{ width: 38, height: 38, borderRadius: 12, ["--c1" as string]: m.c1, ["--c2" as string]: m.c2 }}><m.icon size={17} /></div>
      <div className="flex-1 min-w-0"><div className="text-[12px] font-semibold faint">{m.label}</div><div className="font-semibold text-[14px] truncate">{s.title}</div>{s.detail && <div className="text-[12px] muted truncate">{s.detail}</div>}</div>
      {active && <Check size={16} className="tone-ok" />}
      {onRemove && <button className="icon-btn" style={{ width: 30, height: 30 }} aria-label={`Remove ${s.title}`} onClick={onRemove}><Trash2 size={14} /></button>}
    </div>
  );
}
const Line = () => <div className="w-0.5 h-6 mx-auto" style={{ background: "linear-gradient(var(--accent-2), var(--accent))" }} aria-hidden="true" />;

function Builder({ initial, onExit }: { initial: Flow; onExit: () => void }) {
  const { notify } = useStore();
  const [flow, setFlow] = useState<Flow>(initial);
  const [adding, setAdding] = useState<null | "yes" | "no">(null);
  const [trace, setTrace] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const [on, setOn] = useState(false);

  const add = (lane: "yes" | "no", kind: Kind) => {
    const titles: Record<Kind, string> = { email: "Send email", wait: "Wait 1 day", task: "Create task", approval: "Ask a manager to approve", webhook: "Call your app", notify: "Notify a person", trigger: "", condition: "" };
    setFlow((f) => ({ ...f, [lane]: [...f[lane], st(kind, titles[kind], "Select to configure")] }));
    setAdding(null);
  };
  const remove = (lane: "yes" | "no", id: string) => setFlow((f) => ({ ...f, [lane]: f[lane].filter((x) => x.id !== id) }));

  const test = () => {
    setRunning(true); setTrace([]);
    const path = [flow.trigger, ...(flow.condition ? [flow.condition] : []), ...flow.yes];
    path.forEach((p, i) => window.setTimeout(() => { setTrace((t) => [...t, p.id]); if (i === path.length - 1) setRunning(false); }, 450 * (i + 1)));
  };

  const Lane = ({ lane, label }: { lane: "yes" | "no"; label: string }) => (
    <div className="grid content-start">
      {flow.condition && <div className="text-center"><span className={`chip ${lane === "yes" ? "tone-ok" : "tone-warn"}`}>{label}</span></div>}
      {flow[lane].map((s) => (<div key={s.id}><Line /><Node s={s} active={trace.includes(s.id)} onRemove={() => remove(lane, s.id)} /></div>))}
      <Line />
      {adding === lane ? (
        <div className="glass p-2 grid grid-cols-2 gap-1.5 max-w-[340px] mx-auto w-full fade-in" style={{ borderRadius: 16 }}>
          {(["email", "wait", "task", "approval", "webhook", "notify"] as Kind[]).map((k) => { const M = META[k]; return <button key={k} className="btn btn-sm justify-start" onClick={() => add(lane, k)}><M.icon size={14} /> {M.label}</button>; })}
          <button className="btn btn-sm btn-ghost col-span-2" onClick={() => setAdding(null)}><X size={14} /> Cancel</button>
        </div>
      ) : <button className="btn btn-sm mx-auto" onClick={() => setAdding(lane)}><Plus size={14} /> Add step</button>}
    </div>
  );

  return (
    <div className="max-w-[1240px] mx-auto">
      <button className="btn btn-sm btn-ghost mb-2" onClick={onExit}><ChevronLeft size={15} /> All automations</button>
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[28px] font-extrabold">{flow.trigger.title}</h1><SimBadge />
        <span className="flex-1" />
        <button className="btn" onClick={test} disabled={running}><Play size={15} /> Test with sample data</button>
        <button className={`btn ${on ? "" : "btn-primary"}`} onClick={() => { setOn(!on); notify(on ? "Automation switched off." : "Prototype: switched on in this page only. Running workflows arrive in Phase 6."); }}><Power size={15} /> {on ? "Switch off" : "Switch on"}</button>
      </div>
      <div className="grid gap-4 mt-4 lg:grid-cols-[1fr_280px]">
        <section className="glass p-5 sm:p-8 overflow-x-auto" aria-label="Workflow">
          <Node s={flow.trigger} active={trace.includes(flow.trigger.id)} />
          {flow.condition && (<><Line /><Node s={flow.condition} active={trace.includes(flow.condition.id)} /><Line /></>)}
          <div className={`grid gap-6 ${flow.condition ? "sm:grid-cols-2" : ""}`}>
            <Lane lane="yes" label="Yes" />
            {flow.condition && <Lane lane="no" label="No" />}
          </div>
        </section>
        <aside className="glass p-4 grid gap-3 content-start">
          <b>Test run</b>
          {trace.length === 0 ? <p className="text-[14px] muted m-0">Press “Test with sample data” to walk a pretend event through the workflow. Nothing is sent.</p> : (
            <ol className="m-0 pl-5 text-[14px] grid gap-1">{trace.map((id) => { const all = [flow.trigger, flow.condition, ...flow.yes, ...flow.no].filter(Boolean) as Step[]; const s = all.find((x) => x.id === id)!; return <li key={id}>{s.title}{s.kind === "condition" ? " → Yes" : ""}</li>; })}</ol>
          )}
          {!running && trace.length > 0 && <div className="tone-ok text-[14px] font-semibold">Test finished: {trace.length} steps, no errors.</div>}
          <hr className="border-0 h-px m-0" style={{ background: "var(--border)" }} />
          <b>Safety</b>
          <ul className="m-0 pl-5 text-[13px] muted grid gap-1"><li>Retries 3 times, then stops and alerts you.</li><li>Every run is listed in history.</li><li>Version 1 · changes create a new version you can roll back.</li></ul>
        </aside>
      </div>
    </div>
  );
}

export function Automation() {
  return LIVE ? <LiveAutomation /> : <DemoAutomation />;
}

function DemoAutomation() {
  const [editing, setEditing] = useState<Flow | null>(null);
  const [sentence, setSentence] = useState("");
  const [miss, setMiss] = useState(false);
  if (editing) return <Builder initial={editing} onExit={() => setEditing(null)} />;
  const runs = [
    { name: "Invoice reminder", app: "Talk2Tax", runs: 412, last: "17:41", ok: true },
    { name: "Panel welcome", app: "Turn2Opinion", runs: 1893, last: "17:50", ok: true },
    { name: "Support triage", app: "MyFrequentRewards", runs: 96, last: "17:12", ok: false },
  ];
  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><h1 className="text-[32px] font-extrabold">Automation</h1><InfoButton id="automation" /><SimBadge /></div>
      <p className="muted mt-1 max-w-[760px]">Let routine emails and follow-ups run themselves. Each automation starts with an event, can check conditions, and then takes actions.</p>

      <form className="glass lum-border p-4 mt-5 grid gap-2" style={{ borderRadius: 20 }} onSubmit={(e) => { e.preventDefault(); const f = fromSentence(sentence); if (f) { setMiss(false); setEditing(f); } else setMiss(true); }}>
        <label htmlFor="nl" className="font-semibold flex items-center gap-2"><Sparkles size={16} className="tone-info" /> Describe what should happen</label>
        <div className="flex gap-2 flex-wrap">
          <input id="nl" className="input flex-1 min-w-[240px]" placeholder="When an invoice is not paid in 7 days, send a reminder" value={sentence} onChange={(e) => setSentence(e.target.value)} />
          <button className="btn btn-primary" type="submit">Build it</button>
        </div>
        {miss && <div className="text-[13px] tone-warn" role="alert">The prototype only recognises invoices, registrations and support emails. Pick a template below instead.</div>}
        <div className="text-[12px] faint">Prototype: matches keywords to templates. Private AI that writes full workflows from any sentence arrives in Phase 10.</div>
      </form>

      <h2 className="text-[20px] font-bold mt-7 mb-3">Start from a template</h2>
      <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(260px,1fr))]">
        {TEMPLATES.map((t) => (
          <button key={t.id} className="glass lum-border card-lift p-4 text-left cursor-pointer" onClick={() => setEditing(t.flow())}><b className="block">{t.name}</b><span className="text-[13px] muted">{t.desc}</span></button>
        ))}
        <button className="glass card-lift p-4 text-left cursor-pointer border-dashed" onClick={() => setEditing({ trigger: st("trigger", "Email received", "Choose a mailbox"), yes: [], no: [] })}><b className="block flex items-center gap-2"><Plus size={16} /> Blank automation</b><span className="text-[13px] muted">Build step by step</span></button>
      </div>

      <h2 className="text-[20px] font-bold mt-7 mb-3">Running now</h2>
      <div className="grid gap-2">
        {runs.map((r) => (
          <div key={r.name} className="glass p-4 flex items-center gap-3 flex-wrap">
            <span className={`dot dot-live ${r.ok ? "tone-ok" : "tone-warn"}`} />
            <span className="flex-1"><b>{r.name}</b> <span className="muted text-[13px]">· {r.app}</span></span>
            <span className="text-[13px] muted">{r.runs.toLocaleString("en-IN")} runs this week · last {r.last}</span>
            {!r.ok && <span className="chip tone-warn">2 runs waiting for retry</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
