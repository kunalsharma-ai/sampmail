"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, Plus, Save, Trash2, X } from "lucide-react";
import { ApiError } from "@/lib/api";
import { wm } from "@/lib/webmail";
import { useStore } from "@/lib/store";
import { Toggle } from "@/views/LiveAdmin";

type Field = "from" | "to" | "subject" | "header" | "size";
type Op = "contains" | "is" | "starts" | "ends" | "over" | "under";
interface Condition { field: Field; header?: string; op: Op; value: string }
type ActionType = "move" | "copy" | "markRead" | "flag" | "forward" | "delete" | "stop";
interface Action { type: ActionType; folder?: string; to?: string; keepCopy?: boolean }
interface Rule { id?: string; name: string; enabled: boolean; match: "all" | "any"; conditions: Condition[]; actions: Action[] }
interface Vacation { enabled: boolean; subject: string; text: string; start: string | null; end: string | null; days: number }
export interface MailPrefs { signature: { text: string; onNew: boolean; onReplies: boolean }; rules: Rule[]; vacation: Vacation; rulesAvailable: boolean; savedToServerAt: string | null; addresses: string[] }

const FIELDS: { v: Field; label: string }[] = [{ v: "from", label: "From" }, { v: "to", label: "To or Cc" }, { v: "subject", label: "Subject" }, { v: "header", label: "Another header" }, { v: "size", label: "Size" }];
const OPS: { v: Op; label: string }[] = [{ v: "contains", label: "contains" }, { v: "is", label: "is exactly" }, { v: "starts", label: "starts with" }, { v: "ends", label: "ends with" }];
const ACTIONS: { v: ActionType; label: string }[] = [
  { v: "move", label: "Move to folder" }, { v: "copy", label: "Copy to folder" }, { v: "markRead", label: "Mark as read" }, { v: "flag", label: "Flag it" },
  { v: "forward", label: "Forward to" }, { v: "delete", label: "Delete it" }, { v: "stop", label: "Stop checking later rules" },
];
const newRule = (): Rule => ({ name: "", enabled: true, match: "all", conditions: [{ field: "from", op: "contains", value: "" }], actions: [{ type: "move", folder: "" }] });

/** Signature, automatic reply and mail rules for the open mailbox. */
export function MailSettings({ prefs, folders, onChange, onClose, onExpired }: { prefs: MailPrefs; folders: string[]; onChange: (p: MailPrefs) => void; onClose: () => void; onExpired: () => void }) {
  const [tab, setTab] = useState<"signature" | "vacation" | "rules">("signature");
  const tabs = [["signature", "Signature"], ["vacation", "Automatic reply"], ["rules", "Rules"]] as const;
  return (
    <div className="glass p-4 mt-4 grid gap-4 max-w-[980px]">
      <div className="flex items-center gap-2 flex-wrap">
        <button className="btn btn-sm" onClick={onClose}><ArrowLeft size={14} /> Back to mail</button>
        <h2 className="text-[20px] font-bold m-0 flex-1">Mailbox settings</h2>
      </div>
      <div role="tablist" aria-label="Settings" className="flex gap-1 flex-wrap">
        {tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={`btn btn-sm ${tab === k ? "btn-primary" : ""}`} onClick={() => setTab(k)}>{l}{k === "vacation" && prefs.vacation.enabled ? " · on" : ""}{k === "rules" && prefs.rules.length ? ` · ${prefs.rules.length}` : ""}</button>)}
      </div>
      {tab === "signature" && <SignatureTab prefs={prefs} onChange={onChange} onExpired={onExpired} />}
      {tab !== "signature" && !prefs.rulesAvailable && (
        <p className="muted m-0">Automatic replies and rules aren't switched on for this server yet. The hosting team turns them on by connecting the mail server's rules service (ManageSieve).</p>)}
      {tab === "vacation" && prefs.rulesAvailable && <VacationTab prefs={prefs} onChange={onChange} onExpired={onExpired} />}
      {tab === "rules" && prefs.rulesAvailable && <RulesTab prefs={prefs} folders={folders} onChange={onChange} onExpired={onExpired} />}
    </div>
  );
}

function useSave(onExpired: () => void) {
  const { notify } = useStore();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const run = async <T,>(p: () => Promise<T>, done: string): Promise<T | undefined> => {
    setBusy(true); setErr(null);
    try { const r = await p(); notify(done); return r; }
    catch (e) { const x = e as ApiError; if (x.status === 401) onExpired(); else setErr(x); return undefined; }
    finally { setBusy(false); }
  };
  const field = (k: string) => err?.fields.find((f) => f.field === k)?.problem;
  const Errors = () => err ? <div role="alert" className="text-[14px] tone-danger grid gap-1">{err.fields.length ? err.fields.map((f) => <span key={f.field}>{label(f.field)}: {f.problem}</span>) : err.message}</div> : null;
  return { busy, run, field, Errors };
}
// "rules.0.conditions.1.value" → "Rule 1, condition 2"
const label = (f: string) => f.replace(/^rules\.(\d+)/, (_, n) => `Rule ${Number(n) + 1}`).replace(/\.conditions\.(\d+)/, (_, n) => `, condition ${Number(n) + 1}`).replace(/\.actions\.(\d+)/, (_, n) => `, action ${Number(n) + 1}`).replace(/\.(\w+)$/, (_, k) => ` (${k})`).replace(/^(\w+)$/, (k) => k[0].toUpperCase() + k.slice(1));

function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <div className="flex items-center gap-3 flex-wrap"><span className="flex-1 min-w-[200px]">{label}{hint && <span className="block text-[12px] muted">{hint}</span>}</span>{children}</div>;
}

function SignatureTab({ prefs, onChange, onExpired }: { prefs: MailPrefs; onChange: (p: MailPrefs) => void; onExpired: () => void }) {
  const [s, setS] = useState(prefs.signature);
  const { busy, run, Errors } = useSave(onExpired);
  const save = async () => { const r = await run(() => wm<MailPrefs["signature"]>("PUT", "/settings/signature", s), "Signature saved."); if (r) onChange({ ...prefs, signature: r }); };
  return (
    <div className="grid gap-3">
      <p className="muted m-0 text-[14px]">Added below what you write, after a “-- ” line, so mail apps recognise it as a signature.</p>
      <div className="field"><label htmlFor="sig-text">Signature</label><textarea id="sig-text" className="input min-h-[140px]" value={s.text} onChange={(e) => setS({ ...s, text: e.target.value })} placeholder={"Anita Rao\nResearch Lead, Frequent Research\n+91 …"} /></div>
      <Row label="Add it to new messages"><Toggle on={s.onNew} onChange={(v) => setS({ ...s, onNew: v })} label="Add the signature to new messages" /></Row>
      <Row label="Add it to replies and forwards"><Toggle on={s.onReplies} onChange={(v) => setS({ ...s, onReplies: v })} label="Add the signature to replies and forwards" /></Row>
      <Errors />
      <div><button className="btn btn-primary" disabled={busy} onClick={() => void save()}><Save size={14} /> {busy ? "Saving…" : "Save signature"}</button></div>
    </div>
  );
}

function VacationTab({ prefs, onChange, onExpired }: { prefs: MailPrefs; onChange: (p: MailPrefs) => void; onExpired: () => void }) {
  const [v, setV] = useState(prefs.vacation);
  const { busy, run, field, Errors } = useSave(onExpired);
  const save = async () => { const r = await run(() => wm<MailPrefs>("PUT", "/settings/vacation", v), v.enabled ? "Automatic reply is on." : "Automatic reply is off."); if (r) { onChange(r); setV(r.vacation); } };
  return (
    <div className="grid gap-3">
      <p className="muted m-0 text-[14px]">The mail server answers new mail while you're away, once per sender every {v.days === 1 ? "day" : `${v.days} days`}. Mailing lists, bulk mail and automatic messages never get a reply. Answers mail sent to {prefs.addresses.join(", ")}.</p>
      <Row label="Send an automatic reply"><Toggle on={v.enabled} onChange={(x) => setV({ ...v, enabled: x })} label="Send an automatic reply" /></Row>
      <div className="grid sm:grid-cols-2 gap-3">
        <div className="field"><label htmlFor="vac-start">First day (optional)</label><input id="vac-start" type="date" className="input" value={v.start ?? ""} onChange={(e) => setV({ ...v, start: e.target.value || null })} /></div>
        <div className="field"><label htmlFor="vac-end">Last day (optional)</label><input id="vac-end" type="date" className="input" value={v.end ?? ""} onChange={(e) => setV({ ...v, end: e.target.value || null })} />{field("end") && <span className="text-[13px] tone-danger">{field("end")}</span>}</div>
      </div>
      <div className="field"><label htmlFor="vac-subject">Subject</label><input id="vac-subject" className="input" value={v.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} /></div>
      <div className="field"><label htmlFor="vac-text">Reply</label><textarea id="vac-text" className="input min-h-[140px]" value={v.text} onChange={(e) => setV({ ...v, text: e.target.value })} placeholder="I'm away until Monday 15 December and will reply when I'm back. For anything urgent, write to …" />{field("text") && <span className="text-[13px] tone-danger">{field("text")}</span>}</div>
      <div className="field max-w-[260px]"><label htmlFor="vac-days">Reply to the same person again after</label>
        <select id="vac-days" className="input" value={v.days} onChange={(e) => setV({ ...v, days: Number(e.target.value) })}>{[1, 2, 3, 7, 14, 30].map((d) => <option key={d} value={d}>{d === 1 ? "1 day" : `${d} days`}</option>)}</select></div>
      <Errors />
      <div><button className="btn btn-primary" disabled={busy} onClick={() => void save()}><Save size={14} /> {busy ? "Saving…" : "Save automatic reply"}</button></div>
    </div>
  );
}

function RulesTab({ prefs, folders, onChange, onExpired }: { prefs: MailPrefs; folders: string[]; onChange: (p: MailPrefs) => void; onExpired: () => void }) {
  const [rules, setRules] = useState<Rule[]>(prefs.rules);
  const { busy, run, Errors } = useSave(onExpired);
  useEffect(() => setRules(prefs.rules), [prefs.rules]);
  const save = async () => {
    const clean = rules.map((r) => ({ ...r, conditions: r.conditions.map((c) => (c.field === "header" ? c : { field: c.field, op: c.field === "size" ? (c.op === "under" ? "under" : "over") : c.op, value: c.value })),
      actions: r.actions.map((a) => (a.type === "move" || a.type === "copy" ? { type: a.type, folder: a.folder ?? "" } : a.type === "forward" ? { type: a.type, to: a.to ?? "", keepCopy: a.keepCopy ?? true } : { type: a.type })) }));
    const r = await run(() => wm<MailPrefs>("PUT", "/settings/rules", { rules: clean }), "Rules saved on the mail server.");
    if (r) onChange(r);
  };
  const set = (i: number, r: Rule) => setRules(rules.map((x, j) => (j === i ? r : x)));
  const moveRule = (i: number, d: -1 | 1) => { const n = [...rules]; [n[i], n[i + d]] = [n[i + d], n[i]]; setRules(n); };
  return (
    <div className="grid gap-3">
      <p className="muted m-0 text-[14px]">The mail server runs these on new mail as it arrives, in this order, even when SampMail isn't open. They also apply to mail read on phones and mail apps.</p>
      <datalist id="rule-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
      {rules.length === 0 && <p className="m-0">No rules yet.</p>}
      {rules.map((r, i) => (
        <fieldset key={r.id ?? `new-${i}`} className="glass p-3 grid gap-2 m-0" style={{ border: "1px solid var(--border)" }}>
          <legend className="sr-only">Rule {i + 1}</legend>
          <div className="flex items-center gap-2 flex-wrap">
            <Toggle small on={r.enabled} onChange={(v) => set(i, { ...r, enabled: v })} label={`Rule ${i + 1} on`} />
            <label className="sr-only" htmlFor={`rule-name-${i}`}>Rule name</label>
            <input id={`rule-name-${i}`} className="input flex-1 min-w-[180px]" placeholder="Name, e.g. Client reports" value={r.name} onChange={(e) => set(i, { ...r, name: e.target.value })} />
            <button className="icon-btn" disabled={i === 0} onClick={() => moveRule(i, -1)} aria-label={`Move rule ${i + 1} up`}><ArrowUp size={14} /></button>
            <button className="icon-btn" disabled={i === rules.length - 1} onClick={() => moveRule(i, 1)} aria-label={`Move rule ${i + 1} down`}><ArrowDown size={14} /></button>
            <button className="icon-btn" onClick={() => setRules(rules.filter((_, j) => j !== i))} aria-label={`Delete rule ${i + 1}`}><Trash2 size={14} /></button>
          </div>
          <div className="text-[14px] flex items-center gap-2 flex-wrap">When a message arrives and
            <select className="input w-auto" aria-label="Match" value={r.match} onChange={(e) => set(i, { ...r, match: e.target.value as Rule["match"] })}><option value="all">all of these are true</option><option value="any">any of these is true</option></select>
            {r.conditions.length === 0 && <span className="muted">(every message)</span>}
          </div>
          {r.conditions.map((c, k) => (
            <div key={k} className="flex gap-2 flex-wrap items-center">
              <select className="input w-auto" aria-label="Look at" value={c.field} onChange={(e) => { const f = e.target.value as Field; set(i, { ...r, conditions: r.conditions.map((x, j) => (j === k ? { field: f, op: f === "size" ? "over" : x.op === "over" || x.op === "under" ? "contains" : x.op, value: f === "size" ? "1024" : x.value, header: f === "header" ? "" : undefined } : x)) }); }}>
                {FIELDS.map((f) => <option key={f.v} value={f.v}>{f.label}</option>)}</select>
              {c.field === "header" && <input className="input w-[150px]" aria-label="Header name" placeholder="List-Id" value={c.header ?? ""} onChange={(e) => set(i, { ...r, conditions: r.conditions.map((x, j) => (j === k ? { ...x, header: e.target.value } : x)) })} />}
              <select className="input w-auto" aria-label="Test" value={c.op} onChange={(e) => set(i, { ...r, conditions: r.conditions.map((x, j) => (j === k ? { ...x, op: e.target.value as Op } : x)) })}>
                {(c.field === "size" ? [{ v: "over", label: "is over" }, { v: "under", label: "is under" }] : OPS).map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}</select>
              <input className="input flex-1 min-w-[160px]" aria-label="Value" inputMode={c.field === "size" ? "numeric" : undefined} value={c.value} placeholder={c.field === "from" ? "@client.example" : c.field === "size" ? "KB" : ""} onChange={(e) => set(i, { ...r, conditions: r.conditions.map((x, j) => (j === k ? { ...x, value: e.target.value } : x)) })} />
              {c.field === "size" && <span className="text-[13px] muted">KB</span>}
              <button className="icon-btn" aria-label="Remove condition" onClick={() => set(i, { ...r, conditions: r.conditions.filter((_, j) => j !== k) })}><X size={14} /></button>
            </div>))}
          <div><button className="btn btn-sm" onClick={() => set(i, { ...r, conditions: [...r.conditions, { field: "subject", op: "contains", value: "" }] })}><Plus size={14} /> Condition</button></div>
          <div className="text-[14px]">Then:</div>
          {r.actions.map((a, k) => (
            <div key={k} className="flex gap-2 flex-wrap items-center">
              <select className="input w-auto" aria-label="Action" value={a.type} onChange={(e) => set(i, { ...r, actions: r.actions.map((x, j) => (j === k ? { type: e.target.value as ActionType, folder: x.folder, to: x.to, keepCopy: true } : x)) })}>
                {ACTIONS.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}</select>
              {(a.type === "move" || a.type === "copy") && <input className="input flex-1 min-w-[160px]" list="rule-folders" aria-label="Folder" placeholder="Folder (made if it doesn't exist)" value={a.folder ?? ""} onChange={(e) => set(i, { ...r, actions: r.actions.map((x, j) => (j === k ? { ...x, folder: e.target.value } : x)) })} />}
              {a.type === "forward" && <>
                <input className="input flex-1 min-w-[180px]" type="email" aria-label="Forward to" placeholder="name@example.com" value={a.to ?? ""} onChange={(e) => set(i, { ...r, actions: r.actions.map((x, j) => (j === k ? { ...x, to: e.target.value } : x)) })} />
                <span className="flex items-center gap-2 text-[13px]"><Toggle small on={a.keepCopy ?? true} onChange={(v) => set(i, { ...r, actions: r.actions.map((x, j) => (j === k ? { ...x, keepCopy: v } : x)) })} label="Keep a copy here" /> Keep a copy</span></>}
              <button className="icon-btn" aria-label="Remove action" onClick={() => set(i, { ...r, actions: r.actions.filter((_, j) => j !== k) })}><X size={14} /></button>
            </div>))}
          <div><button className="btn btn-sm" onClick={() => set(i, { ...r, actions: [...r.actions, { type: "markRead" }] })}><Plus size={14} /> Action</button></div>
        </fieldset>))}
      <Errors />
      <div className="flex gap-2 flex-wrap">
        <button className="btn" onClick={() => setRules([...rules, newRule()])}><Plus size={14} /> New rule</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void save()}><Save size={14} /> {busy ? "Saving…" : "Save rules"}</button>
      </div>
      {prefs.savedToServerAt && <span className="text-[12px] faint">Last saved to the mail server {new Date(prefs.savedToServerAt).toLocaleString()}.</span>}
    </div>
  );
}
