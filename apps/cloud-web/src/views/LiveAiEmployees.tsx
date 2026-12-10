"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Bot, Plus, Trash2 } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";

/** AI employees: assistants that sort and answer shared inbox mail on SampMail's own model. */

interface Employee {
  id: string; name: string; job_title: string; colour: string; instructions: string; inbox_ids: string[]; kb_tags: string[]; language: string | null;
  mode: "suggest" | "auto"; triage: boolean; daily_auto_limit: number; model_id: string | null; enabled: boolean;
  inboxes: { id: string; address: string; name: string }[];
  stats: { handled: number; waiting: number; sent: number; approved: number; discarded: number; failed: number };
}
interface Activity { id: string; status: string; category: string | null; priority: string | null; summary: string | null; note: string | null; created_at: string; subject: string; customer_email: string; inbox: string; decided_by: string | null }
interface InboxOpt { id: string; address: string; name: string }
const COLOURS = ["#875CFF", "#315CF5", "#00CFE8", "#00CFA6", "#E7C58B", "#FF7185"];
const STATUS: Record<string, [string, string]> = { queued: ["Working on it", ""], drafted: ["Waiting for a person", "tone-warn"], sent: ["Replied automatically", "tone-ok"], approved: ["Sent by the team", "tone-ok"], discarded: ["Discarded", ""], failed: ["Couldn't help", "tone-danger"], skipped: ["Stepped aside", ""] };
const errOf = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const when = (s: string) => new Date(s).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function Employees({ canManage, models }: { canManage: boolean; models: { id: string | null; name: string; kind: string }[] }) {
  const { orgId } = useSession();
  const [rows, setRows] = useState<Employee[] | null>(null);
  const [inboxes, setInboxes] = useState<InboxOpt[]>([]);
  const [edit, setEdit] = useState<Employee | "new" | null>(null);
  const [view, setView] = useState<Employee | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setRows(await api<Employee[]>("GET", `/orgs/${orgId}/ai/employees`)); setErr(null); } catch (e) { setErr(errOf(e)); }
    try { setInboxes(await api<InboxOpt[]>("GET", `/orgs/${orgId}/inboxes`)); } catch { setInboxes([]); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  if (edit) return <EmployeeEditor e={edit === "new" ? null : edit} inboxes={inboxes} models={models} onDone={() => { setEdit(null); void load(); }} />;
  if (view) return <EmployeeActivity e={view} onBack={() => setView(null)} />;
  return (
    <div className="grid gap-3 mt-4">
      <div className="flex gap-3 items-start flex-wrap">
        <p className="text-[14px] muted m-0 flex-1 min-w-[280px] max-w-[820px]">AI employees work your shared inboxes on SampMail's own AI. For each new customer email they add a category and priority, summarise it and write a reply from your knowledge base. You choose whether a person approves every reply, or whether they may answer on their own when the knowledge base fully covers the question.</p>
        {canManage && <button className="btn btn-primary" onClick={() => setEdit("new")}><Plus size={15} /> New AI employee</button>}
      </div>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      {rows?.length === 0 && <div className="glass p-5 grid gap-2"><b>No AI employees yet.</b><span className="muted text-[14px]">{inboxes.length ? "Create one and give it a shared inbox to work." : "Create a shared inbox first (My Email → Shared inboxes); AI employees work there."}</span></div>}
      <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-3" aria-label="AI employees">
        {rows?.map((e) => (
          <article key={e.id} className="glass p-5 grid gap-2 content-start" aria-label={e.name}>
            <div className="flex items-center gap-3">
              <span className="grid place-items-center rounded-full text-white shrink-0" style={{ background: e.colour, width: 42, height: 42 }}><Bot size={20} /></span>
              <div className="flex-1 min-w-0"><b className="block truncate">{e.name}</b><span className="text-[13px] muted">{e.job_title || "AI employee"}</span></div>
              <span className={`chip ${e.enabled ? "tone-ok" : ""}`}><span className="dot" />{e.enabled ? "Working" : "Off"}</span>
            </div>
            <div className="text-[13px]">{e.inboxes.length ? e.inboxes.map((i) => i.address).join(", ") : <span className="tone-warn">No inbox yet</span>}</div>
            <div className="flex gap-1.5 flex-wrap text-[12px]">
              <span className="chip">{e.mode === "auto" ? `Answers on its own (up to ${e.daily_auto_limit} a day)` : "A person approves every reply"}</span>
              {e.kb_tags.length > 0 && <span className="chip">Articles tagged {e.kb_tags.join(", ")}</span>}
            </div>
            <div className="grid grid-cols-3 gap-2 text-center text-[12px] mt-1">
              {([["Handled", e.stats.handled], ["Waiting", e.stats.waiting], ["Sent alone", e.stats.sent]] as const).map(([l, v]) => <div key={l} className="p-2 rounded-[10px]" style={{ background: "var(--surface)" }}><div className="display text-[18px] font-extrabold">{v}</div><div className="muted">{l}</div></div>)}
            </div>
            <div className="flex gap-2 mt-1"><button className="btn btn-sm" onClick={() => setView(e)}>Activity</button>{canManage && <button className="btn btn-sm" onClick={() => setEdit(e)}>Edit</button>}</div>
          </article>
        ))}
      </section>
    </div>
  );
}

function EmployeeEditor({ e, inboxes, models, onDone }: { e: Employee | null; inboxes: InboxOpt[]; models: { id: string | null; name: string; kind: string }[]; onDone: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({
    name: e?.name ?? "Asha", jobTitle: e?.job_title ?? "Support assistant", colour: e?.colour ?? COLOURS[0], instructions: e?.instructions ?? "Be warm and brief. Use the customer's name. Never promise refunds or dates the articles don't mention.",
    inboxIds: e?.inbox_ids ?? [], kbTags: e?.kb_tags.join(", ") ?? "", language: e?.language ?? "", mode: e?.mode ?? "suggest", triage: e?.triage ?? true, dailyAutoLimit: e?.daily_auto_limit ?? 50, modelId: e?.model_id ?? "", enabled: e?.enabled ?? true,
  });
  const [err, setErr] = useState<ApiError | null>(null);
  const save = async (ev: FormEvent) => {
    ev.preventDefault();
    const body = { ...f, kbTags: f.kbTags.split(",").map((t) => t.trim()).filter(Boolean), language: f.language.trim() || null, modelId: f.modelId || null, dailyAutoLimit: Number(f.dailyAutoLimit) };
    try { await api(e ? "PUT" : "POST", `/orgs/${orgId}/ai/employees${e ? `/${e.id}` : ""}`, body); notify(e ? `${f.name} saved.` : `${f.name} has started work.`); onDone(); } catch (x) { setErr(x as ApiError); }
  };
  const remove = async () => {
    if (!e || !window.confirm(`Remove ${e.name}? Their past suggestions are removed too; replies already sent stay in the conversations.`)) return;
    try { await api("DELETE", `/orgs/${orgId}/ai/employees/${e.id}`); notify(`${e.name} removed.`); onDone(); } catch (x) { setErr(x as ApiError); }
  };
  const chat = models.filter((m) => m.kind === "chat" && m.id);
  return (
    <form className="glass p-5 grid gap-3 mt-4 max-w-[860px]" onSubmit={save} aria-label={e ? `Edit ${e.name}` : "New AI employee"}>
      <button type="button" className="btn btn-sm justify-self-start" onClick={onDone}><ArrowLeft size={14} /> AI employees</button>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="field"><label htmlFor="em-name">Name</label><input id="em-name" className="input" value={f.name} onChange={(x) => setF({ ...f, name: x.target.value })} required maxLength={60} /></div>
        <div className="field"><label htmlFor="em-job">Job title</label><input id="em-job" className="input" value={f.jobTitle} onChange={(x) => setF({ ...f, jobTitle: x.target.value })} maxLength={80} /></div>
      </div>
      <div className="flex gap-2 items-center" role="radiogroup" aria-label="Colour">{COLOURS.map((c) => <button key={c} type="button" role="radio" aria-checked={f.colour === c} aria-label={c} onClick={() => setF({ ...f, colour: c })} className="rounded-full" style={{ background: c, width: 26, height: 26, outline: f.colour === c ? "3px solid var(--text)" : "none", outlineOffset: 2 }} />)}</div>
      <fieldset className="grid gap-1.5"><legend className="text-[13px] font-semibold mb-1">Works in</legend>
        {inboxes.length === 0 && <span className="text-[13px] tone-warn">No shared inboxes yet. Create one in My Email → Shared inboxes.</span>}
        {inboxes.map((i) => <label key={i.id} className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={f.inboxIds.includes(i.id)} onChange={(x) => setF({ ...f, inboxIds: x.target.checked ? [...f.inboxIds, i.id] : f.inboxIds.filter((y) => y !== i.id) })} />{i.name} · {i.address}</label>)}
        {err?.field("inboxIds") && <span className="text-[12px] tone-danger">{err.field("inboxIds")}</span>}
      </fieldset>
      <div className="field"><label htmlFor="em-ins">How to work (instructions)</label><textarea id="em-ins" className="input min-h-[110px]" value={f.instructions} onChange={(x) => setF({ ...f, instructions: x.target.value })} maxLength={6000} /></div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="field"><label htmlFor="em-tags">Knowledge articles tagged (optional)</label><input id="em-tags" className="input" placeholder="All articles" value={f.kbTags} onChange={(x) => setF({ ...f, kbTags: x.target.value })} /></div>
        <div className="field"><label htmlFor="em-lang">Reply in</label><input id="em-lang" className="input" placeholder="The customer's language" value={f.language} onChange={(x) => setF({ ...f, language: x.target.value })} maxLength={40} /></div>
        <div className="field"><label htmlFor="em-model">Model</label><select id="em-model" value={f.modelId} onChange={(x) => setF({ ...f, modelId: x.target.value })}><option value="">SampMail's default</option>{chat.map((m) => <option key={m.id!} value={m.id!}>{m.name}</option>)}</select></div>
      </div>
      <fieldset className="grid gap-2"><legend className="text-[13px] font-semibold mb-1">Replies</legend>
        <label className="flex gap-2 items-start text-[14px]"><input type="radio" name="em-mode" checked={f.mode === "suggest"} onChange={() => setF({ ...f, mode: "suggest" })} /><span><b>Suggest</b>: a person approves, edits or discards every reply.</span></label>
        <label className="flex gap-2 items-start text-[14px]"><input type="radio" name="em-mode" checked={f.mode === "auto"} onChange={() => setF({ ...f, mode: "auto" })} /><span><b>Answer on its own</b> when the knowledge base fully answers the question. Upset customers, urgent mail and anything else still wait for a person. Replies are marked as sent by an AI employee.</span></label>
        {f.mode === "auto" && <div className="field max-w-[260px]"><label htmlFor="em-lim">At most this many automatic replies a day</label><input id="em-lim" type="number" min={1} max={5000} className="input" value={f.dailyAutoLimit} onChange={(x) => setF({ ...f, dailyAutoLimit: Number(x.target.value) })} /></div>}
      </fieldset>
      <label className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={f.triage} onChange={(x) => setF({ ...f, triage: x.target.checked })} /> Tag conversations with a category, and with “high” or “urgent” when it matters</label>
      <label className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={f.enabled} onChange={(x) => setF({ ...f, enabled: x.target.checked })} /> Working (untick to pause)</label>
      {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
      <div className="flex gap-2"><button className="btn btn-primary">{e ? "Save" : "Start work"}</button><button type="button" className="btn" onClick={onDone}>Cancel</button><span className="flex-1" />{e && <button type="button" className="btn" onClick={() => void remove()}><Trash2 size={14} /> Remove</button>}</div>
    </form>
  );
}

function EmployeeActivity({ e, onBack }: { e: Employee; onBack: () => void }) {
  const { orgId } = useSession();
  const [rows, setRows] = useState<Activity[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Activity[]>("GET", `/orgs/${orgId}/ai/employees/${e.id}/activity`).then(setRows).catch((x) => setErr(errOf(x))); }, [orgId, e.id]);
  return (
    <div className="grid gap-3 mt-4">
      <div className="flex items-center gap-3"><button className="btn btn-sm" onClick={onBack}><ArrowLeft size={14} /> AI employees</button><b>{e.name}'s recent work</b></div>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      {rows?.length === 0 && <p className="glass p-4 muted m-0">Nothing yet. New mail to {e.inboxes.map((i) => i.address).join(", ") || "their inboxes"} shows up here.</p>}
      <ul className="list-none m-0 p-0 grid gap-2" aria-label="Activity">
        {rows?.map((r) => (
          <li key={r.id} className="glass p-4 grid gap-1 text-[14px]">
            <div className="flex gap-2 items-center flex-wrap"><b className="flex-1 min-w-[200px] truncate">{r.subject}</b><span className={`chip ${STATUS[r.status]?.[1] ?? ""}`}>{STATUS[r.status]?.[0] ?? r.status}</span>{r.category && <span className="chip">{r.category}</span>}<span className="faint text-[12px]">{when(r.created_at)}</span></div>
            <span className="text-[13px] muted">{r.customer_email} → {r.inbox}{r.decided_by ? ` · ${r.decided_by}` : ""}</span>
            {r.summary && <span>{r.summary}</span>}
            {r.note && <span className="text-[13px] muted">{r.note}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
