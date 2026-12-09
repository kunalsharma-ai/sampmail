"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, Clock, GitBranch, Mail, Pause, Pencil, Play, Plus, RefreshCw, Trash2, UserPlus, X, Zap } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, API_URL, type MailModule } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";

/** Live automation: sequences of emails, waits and checks, started by joining a list or by an app's event. */

type Step =
  | { type: "email"; subject: string; html: string; text?: string; to: string }
  | { type: "wait"; amount: number; unit: "minutes" | "hours" | "days" }
  | { type: "condition"; check: "subscribed" | "data_equals"; field?: string; value?: string };
interface Stats { active: number; completed: number; stopped: number; emails: number; accepted: number; bounced: number; complained: number; emailsByStep: Record<string, number> }
interface Automation {
  id: string; name: string; status: "draft" | "active" | "paused"; trigger_type: "list_joined" | "event"; list_id: string | null; list_name: string | null; event_name: string | null;
  module_id: string; module_name: string; from_email: string; steps: Step[]; once_per_contact: boolean; created_at: string; activated_at: string | null; stats: Stats;
}
interface Run { id: string; email: string; name: string; step: number; status: "active" | "completed" | "stopped"; stop_reason: string | null; next_at: string; created_at: string }
interface RunDetail extends Run { data: Record<string, string>; events: { step: number | null; type: string; detail: string; at: string }[] }
interface ContactList { id: string; name: string; subscribed: number }

const STATUS: Record<Automation["status"], [string, string]> = { draft: ["Draft", ""], active: ["On", "tone-ok"], paused: ["Paused", "tone-warn"] };
const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const when = (s: string | null) => (s ? new Date(s).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
const fmt = (n: number) => n.toLocaleString("en-IN");
const trigger = (a: Pick<Automation, "trigger_type" | "list_name" | "event_name">) => a.trigger_type === "list_joined" ? `When someone joins “${a.list_name ?? "(deleted list)"}”` : `When an app reports “${a.event_name}”`;
const stepText = (s: Step) => s.type === "email" ? `Email “${s.subject || "(no subject)"}”${s.to !== "contact" ? ` to ${s.to}` : ""}` : s.type === "wait" ? `Wait ${s.amount} ${s.amount === 1 ? s.unit.replace(/s$/, "") : s.unit}` : s.check === "subscribed" ? "Stop unless still subscribed" : `Stop unless ${s.field || "…"} is “${s.value ?? ""}”`;
const ICON = { email: Mail, wait: Clock, condition: GitBranch };

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return <div className="field grid gap-1"><label htmlFor={id}>{label}</label>{children}{hint && !error && <span className="text-[12px] faint">{hint}</span>}{error && <span className="text-[13px] tone-danger">{error}</span>}</div>;
}

export function LiveAutomation() {
  const { orgId, org } = useSession();
  const canManage = ["owner", "admin", "developer", "member"].includes(org?.role ?? "");
  const [rows, setRows] = useState<Automation[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<Automation | "new" | null>(null);
  const load = useCallback(async () => { try { setRows(await api<Automation[]>("GET", `/orgs/${orgId}/automations`)); setErr(null); } catch (e) { setErr(errText(e)); } }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Automation</h1><InfoButton id="automation" />
        <span className="chip tone-ok"><span className="dot" /> Live</span>
      </div>
      <p className="muted mt-1 max-w-[780px]">Emails that go out by themselves: a welcome series when someone joins a list, or lifecycle emails when one of your apps reports an event. Steps run in order; waits pause a person, checks stop them early.</p>
      {editing ? <Editor initial={editing === "new" ? null : editing} onDone={(a) => { setEditing(null); if (a) setOpen(a.id); void load(); }} />
        : open ? <Detail id={open} canManage={canManage} onBack={() => { setOpen(null); void load(); }} onEdit={setEditing} />
        : (
          <div className="grid gap-3 mt-5">
            <div className="flex gap-2">{canManage && <button className="btn btn-primary" onClick={() => setEditing("new")}><Plus size={16} /> Create automation</button>}
              <button className="btn" onClick={() => void load()} aria-label="Refresh"><RefreshCw size={16} /></button></div>
            {err && <div role="alert" className="glass p-4 tone-danger">{err}</div>}
            {rows === null && !err && <div className="glass p-6 muted" role="status">Loading…</div>}
            {rows?.length === 0 && <div className="glass p-6 text-center"><b>No automations yet</b><p className="muted text-[14px] mt-1">Try a welcome email for people who join a list, or a reminder your app starts with an event.</p></div>}
            {rows?.map((a) => (
              <button key={a.id} className="glass lum-border p-4 grid gap-3 sm:grid-cols-[1fr_auto] items-center text-left cursor-pointer" onClick={() => setOpen(a.id)} aria-label={`Open automation ${a.name}`}>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap"><b className="text-[16px] break-words">{a.name}</b><span className={`chip ${STATUS[a.status][1]}`}>{a.status === "active" && <span className="dot dot-live" />}{STATUS[a.status][0]}</span></div>
                  <div className="text-[13px] muted mt-0.5 break-words">{trigger(a)} · {a.steps.length} step{a.steps.length === 1 ? "" : "s"} · from {a.module_name}</div>
                </div>
                <div className="flex items-center gap-5 text-[13px]">
                  <Stat n={a.stats.active} label="in progress" /><Stat n={a.stats.completed} label="finished" /><Stat n={a.stats.accepted} label="emails accepted" />
                </div>
              </button>))}
          </div>)}
    </div>
  );
}
const Stat = ({ n, label }: { n: number; label: string }) => <div><div className="font-bold text-[16px]">{fmt(n)}</div><div className="faint">{label}</div></div>;

const blank: Record<Step["type"], () => Step> = {
  email: () => ({ type: "email", subject: "", html: "<p>Hi {{first_name}},</p>\n<p></p>", to: "contact" }),
  wait: () => ({ type: "wait", amount: 1, unit: "days" }),
  condition: () => ({ type: "condition", check: "subscribed" }),
};

function Editor({ initial, onDone }: { initial: Automation | null; onDone: (a: Automation | null) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [mods, setMods] = useState<MailModule[] | null>(null);
  const [lists, setLists] = useState<ContactList[] | null>(null);
  const [name, setName] = useState(initial?.name ?? "");
  const [ttype, setTtype] = useState<"list_joined" | "event">(initial?.trigger_type ?? "list_joined");
  const [listId, setListId] = useState(initial?.list_id ?? "");
  const [event, setEvent] = useState(initial?.event_name ?? "");
  const [moduleId, setModuleId] = useState(initial?.module_id ?? "");
  const [once, setOnce] = useState(initial?.once_per_contact ?? true);
  const [steps, setSteps] = useState<Step[]>(initial?.steps ?? [blank.email()]);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<MailModule[]>("GET", `/orgs/${orgId}/modules`).then((m) => { setMods(m); setModuleId((x) => x || m[0]?.id || ""); }).catch((e) => setErr(e));
    api<ContactList[]>("GET", `/orgs/${orgId}/lists`).then((l) => { setLists(l); setListId((x) => x || l[0]?.id || ""); }).catch((e) => setErr(e));
  }, [orgId]);
  const put = (i: number, s: Step) => setSteps((x) => x.map((y, j) => (j === i ? s : y)));
  const move = (i: number, d: -1 | 1) => setSteps((x) => { const y = [...x]; [y[i], y[i + d]] = [y[i + d], y[i]]; return y; });
  const fe = (k: string) => err?.fields.find((f) => f.field === k || f.field.startsWith(`${k}.`))?.problem;
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    const body = { name, moduleId, oncePerContact: once, trigger: ttype === "list_joined" ? { type: ttype, listId } : { type: ttype, event }, steps };
    try {
      const a = initial ? await api<Automation>("PATCH", `/orgs/${orgId}/automations/${initial.id}`, body) : await api<Automation>("POST", `/orgs/${orgId}/automations`, body);
      notify("Saved. Switch it on when you're ready."); onDone(a);
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="grid gap-4 mt-5" noValidate>
      <div className="flex items-center gap-2"><button type="button" className="btn btn-sm" onClick={() => onDone(null)}><ArrowLeft size={14} /> Back</button><b className="text-[18px]">{initial ? "Edit automation" : "New automation"}</b></div>
      {mods?.length === 0 && <div role="note" className="glass p-3 text-[14px] tone-warn">Create a sender first under Transactional Emails (a module sending from a verified domain).</div>}
      <div className="glass p-4 grid gap-3">
        <Field id="au-name" label="Name (only you see this)" error={fe("name")}><input id="au-name" className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <fieldset className="grid gap-2"><legend className="text-[14px] font-semibold mb-1">Starts</legend>
          <label className="flex gap-2 items-center"><input type="radio" name="au-trigger" checked={ttype === "list_joined"} onChange={() => setTtype("list_joined")} /> When someone joins a list</label>
          {ttype === "list_joined" && <Field id="au-list" label="List" error={fe("trigger")}><select id="au-list" className="input" value={listId} onChange={(e) => setListId(e.target.value)}>{(lists ?? []).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>}
          <label className="flex gap-2 items-center"><input type="radio" name="au-trigger" checked={ttype === "event"} onChange={() => setTtype("event")} /> When one of your apps reports an event</label>
          {ttype === "event" && <Field id="au-event" label="Event name" hint="Your app sends it to /v1/events with a module API key. Data it sends can be used as {{placeholders}}." error={fe("trigger")}>
            <input id="au-event" className="input mono" value={event} onChange={(e) => setEvent(e.target.value)} placeholder="user.registered" /></Field>}
        </fieldset>
        <div className="grid sm:grid-cols-2 gap-3 items-end">
          <Field id="au-module" label="Emails are sent from" error={fe("moduleId")}><select id="au-module" className="input" value={moduleId} onChange={(e) => setModuleId(e.target.value)}>{(mods ?? []).map((m) => <option key={m.id} value={m.id}>{m.from_name} &lt;{m.from_email}&gt;</option>)}</select></Field>
          <label className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={once} onChange={(e) => setOnce(e.target.checked)} /> Each person goes through it only once</label>
        </div>
      </div>

      <ol className="list-none m-0 p-0 grid gap-2" aria-label="Steps">
        <li className="glass p-3 flex items-center gap-2 text-[14px]"><Zap size={16} aria-hidden="true" /> {ttype === "list_joined" ? `Someone joins “${lists?.find((l) => l.id === listId)?.name ?? "…"}”` : `An app reports “${event || "…"}”`}</li>
        {steps.map((s, i) => { const I = ICON[s.type]; return (
          <li key={i} className="glass p-3 grid gap-2" aria-label={`Step ${i + 1}`}>
            <div className="flex items-center gap-2"><I size={16} aria-hidden="true" /><b className="flex-1">Step {i + 1}: {s.type === "email" ? "Send an email" : s.type === "wait" ? "Wait" : "Check"}</b>
              <button type="button" className="icon-btn" aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={14} /></button>
              <button type="button" className="icon-btn" aria-label={`Move step ${i + 1} down`} disabled={i === steps.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14} /></button>
              <button type="button" className="icon-btn" aria-label={`Remove step ${i + 1}`} onClick={() => setSteps((x) => x.filter((_, j) => j !== i))}><X size={14} /></button></div>
            {s.type === "email" && <>
              <div className="grid sm:grid-cols-[200px_1fr] gap-2">
                <Field id={`st-${i}-to`} label="To"><select id={`st-${i}-to`} className="input" value={s.to === "contact" ? "contact" : "team"} onChange={(e) => put(i, { ...s, to: e.target.value === "contact" ? "contact" : "" })}>
                  <option value="contact">The person</option><option value="team">Someone on my team</option></select></Field>
                {s.to !== "contact" ? <Field id={`st-${i}-addr`} label="Team address" error={fe(`steps.${i}.to`)}><input id={`st-${i}-addr`} className="input" type="email" value={s.to} onChange={(e) => put(i, { ...s, to: e.target.value })} /></Field>
                  : <Field id={`st-${i}-subject`} label="Subject" error={fe(`steps.${i}.subject`)}><input id={`st-${i}-subject`} className="input" value={s.subject} onChange={(e) => put(i, { ...s, subject: e.target.value })} /></Field>}
              </div>
              {s.to !== "contact" && <Field id={`st-${i}-subject`} label="Subject" error={fe(`steps.${i}.subject`)}><input id={`st-${i}-subject`} className="input" value={s.subject} onChange={(e) => put(i, { ...s, subject: e.target.value })} /></Field>}
              <Field id={`st-${i}-html`} label="Email (HTML)" hint={`Placeholders: {{first_name}}, {{name}}, {{email}}${ttype === "event" ? ", and any data your app sends, like {{panel_id}}" : ""}. Emails to the person get an unsubscribe link.`} error={fe(`steps.${i}.html`)}>
                <textarea id={`st-${i}-html`} className="input mono text-[13px] min-h-[120px]" value={s.html} onChange={(e) => put(i, { ...s, html: e.target.value })} spellCheck={false} /></Field>
            </>}
            {s.type === "wait" && <div className="flex gap-2 items-end">
              <Field id={`st-${i}-amount`} label="Wait for"><input id={`st-${i}-amount`} className="input w-[100px]" type="number" min={1} max={365} value={s.amount} onChange={(e) => put(i, { ...s, amount: Math.max(1, Number(e.target.value) || 1) })} /></Field>
              <label htmlFor={`st-${i}-unit`} className="sr-only">Unit</label>
              <select id={`st-${i}-unit`} className="input" value={s.unit} onChange={(e) => put(i, { ...s, unit: e.target.value as "days" })}><option value="minutes">minutes</option><option value="hours">hours</option><option value="days">days</option></select>
            </div>}
            {s.type === "condition" && <div className="grid sm:grid-cols-3 gap-2 items-end">
              <Field id={`st-${i}-check`} label="Carry on only if" error={fe(`steps.${i}.check`)}><select id={`st-${i}-check`} className="input" value={s.check} onChange={(e) => put(i, { ...s, check: e.target.value as "subscribed" })}>
                <option value="subscribed">they're still subscribed to the list</option><option value="data_equals">a data field has a value</option></select></Field>
              {s.check === "data_equals" && <>
                <Field id={`st-${i}-field`} label="Data field" error={fe(`steps.${i}.field`)}><input id={`st-${i}-field`} className="input mono" value={s.field ?? ""} onChange={(e) => put(i, { ...s, field: e.target.value })} placeholder="country" /></Field>
                <Field id={`st-${i}-value`} label="Is"><input id={`st-${i}-value`} className="input" value={s.value ?? ""} onChange={(e) => put(i, { ...s, value: e.target.value })} placeholder="IN" /></Field>
              </>}
            </div>}
          </li>); })}
      </ol>
      <div className="flex gap-2 flex-wrap"><span className="text-[14px] muted self-center">Add a step:</span>
        <button type="button" className="btn btn-sm" onClick={() => setSteps((x) => [...x, blank.email()])}><Mail size={14} /> Email</button>
        <button type="button" className="btn btn-sm" onClick={() => setSteps((x) => [...x, blank.wait()])}><Clock size={14} /> Wait</button>
        <button type="button" className="btn btn-sm" onClick={() => setSteps((x) => [...x, blank.condition()])}><GitBranch size={14} /> Check</button></div>
      {err && <div role="alert" className="glass p-3 text-[14px] tone-danger">{err.message}</div>}
      <div className="flex gap-2"><button className="btn btn-primary" type="submit" disabled={busy || !mods?.length}>{busy ? "Saving…" : "Save"}</button><button type="button" className="btn" onClick={() => onDone(null)}>Cancel</button></div>
    </form>
  );
}

function Detail({ id, canManage, onBack, onEdit }: { id: string; canManage: boolean; onBack: () => void; onEdit: (a: Automation) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [a, setA] = useState<Automation | null>(null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [filter, setFilter] = useState<"" | Run["status"]>("");
  const [run, setRun] = useState<RunDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const base = `/orgs/${orgId}/automations/${id}`;
  const load = useCallback(async () => {
    try { setA(await api<Automation>("GET", base)); setRuns(await api<Run[]>("GET", `${base}/runs${filter ? `?status=${filter}` : ""}`)); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [base, filter]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (a?.status !== "active") return; const t = setInterval(() => void load(), 5000); return () => clearInterval(t); }, [a?.status, load]);
  const act = async (fn: () => Promise<unknown>, done: string) => { setErr(null); try { await fn(); notify(done); await load(); } catch (e) { setErr(errText(e)); } };
  if (!a) return <div className="mt-5">{err ? <div role="alert" className="glass p-4 tone-danger">{err}</div> : <div className="glass p-6 muted" role="status">Loading…</div>}</div>;
  return (
    <div className="grid gap-4 mt-5">
      <div className="flex items-center gap-2 flex-wrap">
        <button className="btn btn-sm" onClick={onBack}><ArrowLeft size={14} /> All automations</button>
        <h2 className="text-[22px] font-extrabold m-0 flex-1 break-words">{a.name}</h2>
        <span className={`chip ${STATUS[a.status][1]}`}>{a.status === "active" && <span className="dot dot-live" />}{STATUS[a.status][0]}</span>
      </div>
      <div className="text-[14px] muted">{trigger(a)} · from {a.module_name} &lt;{a.from_email}&gt; · {a.once_per_contact ? "once per person" : "can repeat for a person"}{a.activated_at && <> · switched on {when(a.activated_at)}</>}</div>
      {err && <div role="alert" className="glass p-3 tone-danger text-[14px]">{err}</div>}
      {canManage && <div className="flex gap-2 flex-wrap">
        {a.status === "active" ? <button className="btn" onClick={() => act(() => api("POST", `${base}/status`, { status: "paused" }), "Paused. Nobody moves on until you switch it back on.")}><Pause size={14} /> Pause</button>
          : <button className="btn btn-primary" onClick={() => act(() => api("POST", `${base}/status`, { status: "active" }), "Switched on.")}><Play size={14} /> Switch on</button>}
        {a.status !== "active" && <button className="btn" onClick={() => onEdit(a)}><Pencil size={14} /> Edit</button>}
        {a.status !== "active" && (!confirmDel ? <button className="btn" onClick={() => setConfirmDel(true)}><Trash2 size={14} /> Delete</button> : (
          <span className="flex gap-1 items-center"><span className="text-[13px]">Delete it and its history?</span>
            <button className="btn btn-sm" onClick={() => act(async () => { await api("DELETE", base); onBack(); }, "Deleted.")}>Delete</button><button className="btn btn-sm" onClick={() => setConfirmDel(false)}>Keep</button></span>))}
      </div>}

      <div className="glass p-4 grid grid-cols-3 sm:grid-cols-6 gap-4 text-[13px]" aria-label="Results">
        <Stat n={a.stats.active} label="in progress" /><Stat n={a.stats.completed} label="finished" /><Stat n={a.stats.stopped} label="stopped early" />
        <Stat n={a.stats.emails} label="emails made" /><Stat n={a.stats.accepted} label="accepted by relay" /><Stat n={a.stats.bounced + a.stats.complained} label="bounced or spam" />
      </div>

      <div className="grid lg:grid-cols-[1fr_1.2fr] gap-4">
        <section className="glass p-4 grid gap-2 content-start" aria-label="Steps overview">
          <b>Steps</b>
          <ol className="m-0 pl-5 grid gap-1 text-[14px]">{a.steps.map((s, i) => <li key={i}>{stepText(s)}{s.type === "email" && <span className="faint"> · {fmt(a.stats.emailsByStep[i] ?? 0)} sent</span>}</li>)}</ol>
          {a.trigger_type === "event" && <EventHelp a={a} canManage={canManage} onStarted={load} />}
        </section>
        <section className="glass p-4 grid gap-2 content-start min-w-0" aria-label="People">
          <div className="flex items-center gap-2"><b className="flex-1 min-w-0">People <span className="faint font-normal text-[12px]">latest 100</span></b>
            <label htmlFor="au-filter" className="sr-only">Show</label>
            <select id="au-filter" className="input w-auto shrink-0" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}><option value="">Everyone</option><option value="active">In progress</option><option value="completed">Finished</option><option value="stopped">Stopped</option></select></div>
          {runs?.length === 0 && <span className="muted text-[14px]">Nobody yet.{a.status !== "active" ? " Switch it on first." : ""}</span>}
          <ul className="list-none m-0 p-0 grid">{runs?.map((r) => (
            <li key={r.id}><button className="w-full text-left px-2 py-2 rounded-[10px] grid gap-0.5 cursor-pointer border-b border-[var(--border)]" onClick={async () => { try { setRun(await api<RunDetail>("GET", `${base}/runs/${r.id}`)); } catch (e) { setErr(errText(e)); } }}>
              <span className="flex gap-2 items-center"><span className="flex-1 break-all">{r.email}</span><span className={`chip ${r.status === "completed" ? "tone-ok" : r.status === "stopped" ? "" : "tone-info"}`}>{r.status === "active" ? `Step ${r.step + 1}` : r.status === "completed" ? "Finished" : "Stopped"}</span></span>
              <span className="text-[12px] faint">{r.status === "active" ? `Next: ${when(r.next_at)}` : r.stop_reason ?? `Started ${when(r.created_at)}`}</span>
            </button></li>))}</ul>
        </section>
      </div>
      {run && (
        <section className="glass p-4 grid gap-2" aria-label={`History for ${run.email}`}>
          <div className="flex items-center gap-2"><b className="flex-1 break-all">{run.email}{run.name ? ` (${run.name})` : ""}</b>
            {canManage && run.status === "active" && <button className="btn btn-sm" onClick={() => act(async () => { await api("POST", `${base}/runs/${run.id}/stop`); setRun(null); }, `${run.email} stopped.`)}><X size={14} /> Stop for this person</button>}
            <button className="icon-btn" aria-label="Close history" onClick={() => setRun(null)}><X size={14} /></button></div>
          {Object.keys(run.data ?? {}).length > 0 && <div className="text-[12px] mono muted break-all">{Object.entries(run.data).map(([k, v]) => `${k}=${v}`).join("  ")}</div>}
          <ol className="m-0 pl-5 grid gap-1 text-[14px]">{run.events.map((e, i) => <li key={i}><span className="faint text-[12px]">{when(e.at)}</span> {e.detail}</li>)}</ol>
        </section>)}
    </div>
  );
}

function EventHelp({ a, canManage, onStarted }: { a: Automation; canManage: boolean; onStarted: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ email: "", name: "", data: "" });
  const [err, setErr] = useState<string | null>(null);
  const start = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    const data = Object.fromEntries(f.data.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf("="); return i < 0 ? [x, ""] : [x.slice(0, i).trim(), x.slice(i + 1).trim()]; }));
    try { const r = await api<{ started: number }>("POST", `/orgs/${orgId}/automations/${a.id}/enroll`, { email: f.email, name: f.name, data }); notify(r.started ? `Started for ${f.email}.` : `${f.email} has already been through it, or unsubscribed.`); onStarted(); }
    catch (x) { setErr(errText(x)); }
  };
  return (
    <div className="grid gap-2 mt-2">
      <b className="text-[14px]">Start it from your app</b>
      <pre className="mono text-[12px] whitespace-pre-wrap break-all m-0 p-2 rounded-[10px]" style={{ background: "var(--surface)" }}>{`curl -X POST ${API_URL || "https://your-sampmail-api"}/v1/events \\
  -H "Authorization: Bearer smk_…" -H "Content-Type: application/json" \\
  -d '{"event":"${a.event_name}","email":"person@example.com","name":"Their Name","data":{"panel_id":"P-1001"}}'`}</pre>
      {canManage && a.status === "active" && <form className="grid gap-2" onSubmit={start}>
        <b className="text-[14px] mt-1">Or start it for one person now</b>
        <div className="grid sm:grid-cols-2 gap-2">
          <Field id="en-email" label="Email"><input id="en-email" className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
          <Field id="en-name" label="Name"><input id="en-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        </div>
        <Field id="en-data" label="Data (optional)" hint="key=value, one per line"><textarea id="en-data" className="input mono text-[13px] min-h-[60px]" value={f.data} onChange={(e) => setF({ ...f, data: e.target.value })} /></Field>
        {err && <span role="alert" className="text-[13px] tone-danger">{err}</span>}
        <button className="btn btn-sm justify-self-start" type="submit" disabled={!f.email}><UserPlus size={14} /> Start</button>
      </form>}
    </div>
  );
}
