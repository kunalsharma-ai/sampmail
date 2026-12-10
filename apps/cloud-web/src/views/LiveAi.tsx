"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { BookOpen, Copy, Plus, RefreshCw, Search, Sparkles, Trash2 } from "lucide-react";
import { Documents, Translate } from "./LiveAiTools";
import { Employees } from "./LiveAiEmployees";
import { Studio } from "./LiveAiStudio";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";

/** Live AI Centre: writing help on SampMail's own model server, the knowledge base, usage and the on/off switch. */

type Task = "draft" | "rewrite" | "shorten" | "subjects";
interface Status { configured: boolean; model: string | null; enabled: boolean; models: { chat: string | null; embedding: string | null; vision: string | null }; meaningSearch: { chunks: number; indexed: number } | null; usage: { requests: number; failed: number; prompt_tokens: number; completion_tokens: number; avg_ms: number; limit: number | null; byTask: { task: string; n: number }[] }; knowledgeArticles: number }
interface ArticleRow { id: string; title: string; snippet: string; match?: "words" | "meaning" | "both"; tags?: string[]; updated_at?: string; updated_by?: string | null }
interface Article { id: string; title: string; body: string; tags: string[] }

const TASKS: [Task, string, string][] = [
  ["draft", "Write from notes", "Your notes, e.g. “tell Priya order 4471 ships Monday, sorry for the delay”"],
  ["rewrite", "Improve an email", "Paste the email to improve"],
  ["shorten", "Make it shorter", "Paste the email to shorten"],
  ["subjects", "Subject lines", "Paste the email that needs a subject"],
];
const TASK_NAME: Record<string, string> = { draft: "Write from notes", rewrite: "Improve", shorten: "Shorten", subjects: "Subject lines", summarise: "Summaries", reply: "Suggested replies", translate: "Translation", doc_summary: "Document summaries", doc_extract: "Details from documents", doc_ask: "Questions about documents", doc_text: "Reading pictures", employee: "AI employees", studio: "AI Studio apps", embed: "Indexing for search by meaning", search: "Searches by meaning" };
type TabKey = "write" | "translate" | "docs" | "kb" | "employees" | "studio" | "usage";
const errOf = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";

export function LiveAi() {
  const { orgId, org } = useSession();
  const [tab, setTab] = useState<TabKey>(() => (typeof window !== "undefined" && /studio/.test(window.location.hash) ? "studio" : "write"));
  const [models, setModels] = useState<{ id: string | null; name: string; kind: string }[]>([]);
  useEffect(() => { api<typeof models>("GET", `/orgs/${orgId}/ai/models`).then(setModels).catch(() => setModels([])); }, [orgId]);
  const [st, setSt] = useState<Status | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setSt(await api<Status>("GET", `/orgs/${orgId}/ai`)); setErr(null); } catch (e) { setErr(errOf(e)); } }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="max-w-[1180px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">AI Centre</h1><InfoButton id="ai" />
        {st && (st.configured ? <span className="chip tone-ok"><span className="dot" /> Live · {st.model}</span> : <span className="chip tone-warn"><span className="dot" /> Model server not connected</span>)}
        <span className="flex-1" /><button className="btn" aria-label="Refresh" onClick={() => void load()}><RefreshCw size={16} /></button>
      </div>
      <p className="muted mt-1 max-w-[820px]">Writing help from SampMail's own AI model, running on SampMail's servers: your emails never go to an outside AI company. Everything it writes is a suggestion for you to check; it never sends anything by itself.</p>
      {err && <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>}
      {st && !st.configured && <div role="status" className="glass p-4 mt-4 tone-warn">The AI model server hasn't been connected to this SampMail yet, so writing help is unavailable. The knowledge base works already. (For the hosting team: set AI_BASE_URL and AI_MODEL to the vLLM server.)</div>}
      {st && st.configured && !st.enabled && <div role="status" className="glass p-4 mt-4 tone-warn">AI is turned off for {org?.name}. An owner or admin can turn it on under Usage and settings.</div>}
      <div className="tabs mt-5" role="tablist" aria-label="AI Centre sections">
        {([["write", "Writing assistant"], ["translate", "Translate"], ["docs", "Documents"], ["kb", `Knowledge base${st ? ` (${st.knowledgeArticles})` : ""}`], ["employees", "AI employees"], ["studio", "AI Studio"], ["usage", "Usage and settings"]] as [TabKey, string][]).map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => { setTab(k); if (k === "usage" || k === "kb") void load(); }}>{l}</button>)}
      </div>
      {tab === "write" && <Writer onUsed={load} disabled={!st?.configured || !st?.enabled} />}
      {tab === "translate" && <Translate onUsed={load} disabled={!st?.configured || !st?.enabled} />}
      {tab === "docs" && <Documents onUsed={load} disabled={!st?.configured || !st?.enabled} vision={!!st?.models?.vision} />}
      {tab === "employees" && <Employees canManage={["owner", "admin"].includes(org?.role ?? "")} models={models} />}
      {tab === "studio" && <Studio canBuild={["owner", "admin", "developer", "member"].includes(org?.role ?? "")} disabled={!st?.configured || !st?.enabled} models={models} />}
      {tab === "kb" && <Knowledge onChanged={load} meaning={st?.meaningSearch ?? null} canEdit={["owner", "admin", "developer", "member"].includes(org?.role ?? "")} />}
      {tab === "usage" && st && <Usage st={st} canSet={["owner", "admin"].includes(org?.role ?? "")} onSaved={setSt} />}
    </div>
  );
}

function Writer({ onUsed, disabled }: { onUsed: () => void; disabled: boolean }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [task, setTask] = useState<Task>("draft");
  const [f, setF] = useState({ text: "", tone: "friendly", language: "", instructions: "" });
  const [out, setOut] = useState<{ text?: string; options?: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setOut(null);
    try {
      setOut(await api("POST", `/orgs/${orgId}/ai/write`, { task, text: f.text, tone: f.tone, ...(f.language.trim() ? { language: f.language.trim() } : {}), ...(f.instructions.trim() ? { instructions: f.instructions.trim() } : {}) }));
      setErr(null); onUsed();
    } catch (e2) { setErr(errOf(e2)); } finally { setBusy(false); }
  };
  const copy = (t: string) => { void navigator.clipboard?.writeText(t); notify("Copied."); };
  const placeholder = TASKS.find((t) => t[0] === task)![2];
  return (
    <div className="grid gap-4 mt-4 lg:grid-cols-2">
      <form className="glass p-5 grid gap-3 content-start" onSubmit={run} aria-label="Writing assistant">
        <div className="tabs justify-self-start flex-wrap" role="tablist" aria-label="What to do">{TASKS.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={task === k} className="tab" onClick={() => { setTask(k); setOut(null); }}>{l}</button>)}</div>
        <textarea className="input min-h-[200px]" aria-label="Text" placeholder={placeholder} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} maxLength={40000} required />
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="field"><label htmlFor="ai-tone">Tone</label><select id="ai-tone" value={f.tone} onChange={(e) => setF({ ...f, tone: e.target.value })}><option value="friendly">Friendly</option><option value="formal">Formal</option><option value="brief">Brief</option></select></div>
          <div className="field"><label htmlFor="ai-lang">Language (optional)</label><input id="ai-lang" className="input" placeholder="Same as the text" value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })} maxLength={40} /></div>
        </div>
        <div className="field"><label htmlFor="ai-extra">Anything else (optional)</label><input id="ai-extra" className="input" placeholder="e.g. mention free returns" value={f.instructions} onChange={(e) => setF({ ...f, instructions: e.target.value })} maxLength={500} /></div>
        {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
        <div><button className="btn btn-primary" disabled={busy || disabled || !f.text.trim()}><Sparkles size={15} /> {busy ? "Writing…" : "Write"}</button></div>
      </form>
      <section className="glass p-5 grid gap-3 content-start" aria-label="Suggestion">
        <b>Suggestion</b>
        {!out && <p className="muted m-0 text-[14px]">The result appears here. Check names, numbers and promises before you use it.</p>}
        {out?.text && <><pre className="whitespace-pre-wrap text-[14px] m-0 font-[inherit]" aria-label="Suggested text">{out.text}</pre><div><button className="btn btn-sm" onClick={() => copy(out.text!)}><Copy size={14} /> Copy</button></div></>}
        {out?.options && <ul className="list-none m-0 p-0 grid gap-2" aria-label="Suggested subject lines">{out.options.map((o) => <li key={o} className="flex gap-2 items-center"><span className="flex-1">{o}</span><button className="btn btn-sm" aria-label={`Copy ${o}`} onClick={() => copy(o)}><Copy size={13} /></button></li>)}</ul>}
      </section>
    </div>
  );
}

function Knowledge({ onChanged, canEdit, meaning }: { onChanged: () => void; canEdit: boolean; meaning: Status["meaningSearch"] }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [rows, setRows] = useState<ArticleRow[] | null>(null);
  const [q, setQ] = useState(""); const [active, setActive] = useState("");
  const [edit, setEdit] = useState<Article | "new" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setRows(await api("GET", `/orgs/${orgId}/kb/articles${active ? `?q=${encodeURIComponent(active)}` : ""}`)); } catch (e) { setErr(errOf(e)); } }, [orgId, active]);
  useEffect(() => { void load(); }, [load]);
  const open = async (id: string) => { try { setEdit(await api<Article>("GET", `/orgs/${orgId}/kb/articles/${id}`)); } catch (e) { setErr(errOf(e)); } };
  if (edit) return <ArticleEditor a={edit === "new" ? null : edit} canEdit={canEdit} onDone={(msg) => { setEdit(null); if (msg) notify(msg); void load(); onChanged(); }} />;
  return (
    <div className="grid gap-3 mt-4">
      <p className="text-[14px] muted m-0 max-w-[820px]">Answers your team gives often: returns, delivery times, opening hours. “Suggest a reply”, AI employees and AI Studio apps look here first and say which articles they used.{meaning ? " Search understands meaning too, so “when do I get my money back?” finds “Refunds”, in English, Hindi and other languages." : ""}</p>
      {meaning && meaning.chunks > meaning.indexed && <p role="status" className="text-[13px] tone-info m-0">Preparing search by meaning: {meaning.indexed} of {meaning.chunks} passages done. Searching by words works meanwhile.</p>}
      <div className="flex gap-2 flex-wrap">
        <form className="flex gap-2 flex-1 min-w-[260px] max-w-[560px]" role="search" onSubmit={(e) => { e.preventDefault(); setActive(q.trim()); }}>
          <input className="input flex-1" aria-label="Search articles" placeholder="Search, e.g. “when do I get my refund?”" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="btn"><Search size={15} /> Search</button>
        </form>
        {canEdit && <button className="btn btn-primary" onClick={() => setEdit("new")}><Plus size={15} /> New article</button>}
      </div>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      <section className="grid gap-2" aria-label="Articles">
        {rows?.length === 0 && <p className="glass p-4 muted m-0">{active ? "Nothing matches." : "No articles yet."}</p>}
        {rows?.map((r) => (
          <button key={r.id} className="glass p-4 text-left grid gap-1 cursor-pointer border-0" onClick={() => void open(r.id)}>
            <b className="flex items-center gap-2"><BookOpen size={15} />{r.title}{r.match && r.match !== "words" && <span className="chip text-[11px] font-normal">{r.match === "both" ? "words and meaning" : "similar meaning"}</span>}</b>
            <span className="text-[13px] muted">{r.snippet.replace(/[«»]/g, "")}</span>
            {r.tags && r.tags.length > 0 && <span className="flex gap-1">{r.tags.map((t) => <span key={t} className="chip">{t}</span>)}</span>}
          </button>
        ))}
      </section>
    </div>
  );
}

function ArticleEditor({ a, canEdit, onDone }: { a: Article | null; canEdit: boolean; onDone: (msg?: string) => void }) {
  const { orgId } = useSession();
  const [f, setF] = useState({ title: a?.title ?? "", body: a?.body ?? "", tags: a?.tags.join(", ") ?? "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const body = { title: f.title, body: f.body, tags: f.tags.split(",").map((t) => t.trim()).filter(Boolean) };
    try { await api(a ? "PUT" : "POST", `/orgs/${orgId}/kb/articles${a ? `/${a.id}` : ""}`, body); onDone(a ? "Article saved." : "Article added."); } catch (e2) { setErr(e2 as ApiError); }
  };
  const remove = async () => {
    if (!a || !window.confirm(`Delete “${a.title}”?`)) return;
    try { await api("DELETE", `/orgs/${orgId}/kb/articles/${a.id}`); onDone("Article deleted."); } catch (e) { setErr(e as ApiError); }
  };
  const fe = (k: string) => err?.field(k) && <span className="text-[12px] tone-danger">{err.field(k)}</span>;
  return (
    <form className="glass p-5 grid gap-3 mt-4 max-w-[820px]" onSubmit={save} aria-label={a ? `Edit ${a.title}` : "New article"}>
      <div className="field"><label htmlFor="kb-title">Title</label><input id="kb-title" className="input" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} readOnly={!canEdit} required />{fe("title")}</div>
      <div className="field"><label htmlFor="kb-body">Answer</label><textarea id="kb-body" className="input min-h-[240px]" value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} readOnly={!canEdit} required />{fe("body")}</div>
      <div className="field"><label htmlFor="kb-tags">Tags (comma-separated)</label><input id="kb-tags" className="input" value={f.tags} onChange={(e) => setF({ ...f, tags: e.target.value })} readOnly={!canEdit} /></div>
      {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
      <div className="flex gap-2">{canEdit && <button className="btn btn-primary">{a ? "Save" : "Add article"}</button>}<button type="button" className="btn" onClick={() => onDone()}>Back</button><span className="flex-1" />{a && canEdit && <button type="button" className="btn" onClick={() => void remove()}><Trash2 size={14} /> Delete</button>}</div>
    </form>
  );
}

function Usage({ st, canSet, onSaved }: { st: Status; canSet: boolean; onSaved: (s: Status) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const u = st.usage;
  const toggle = async () => {
    if (st.enabled && !window.confirm("Turn AI off for everyone in this organisation? Suggestions stop until it's turned on again.")) return;
    try { onSaved(await api<Status>("PUT", `/orgs/${orgId}/ai/settings`, { enabled: !st.enabled })); notify(st.enabled ? "AI is off for this organisation." : "AI is on."); } catch (e) { notify(errOf(e)); }
  };
  return (
    <div className="grid gap-4 mt-4">
      <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="This month">
        {[["Requests this month", `${u.requests.toLocaleString("en-IN")}${u.limit ? ` of ${u.limit.toLocaleString("en-IN")}` : ""}`], ["Didn't work", u.failed.toLocaleString("en-IN")], ["Average answer time", u.avg_ms ? `${(u.avg_ms / 1000).toFixed(1)} s` : "—"], ["Words processed (approx.)", Math.round((u.prompt_tokens + u.completion_tokens) * 0.75).toLocaleString("en-IN")]].map(([l, v]) => (
          <div key={l} className="glass p-4"><div className="text-[13px] muted">{l}</div><div className="display text-[22px] font-extrabold">{v}</div></div>
        ))}
      </section>
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="glass p-5 grid gap-2 content-start"><b>Used for (last 30 days)</b>{u.byTask.length === 0 ? <p className="muted m-0 text-[14px]">Not used yet.</p> : u.byTask.map((t) => <div key={t.task} className="flex text-[14px]"><span className="flex-1">{TASK_NAME[t.task] ?? t.task}</span><b>{t.n.toLocaleString("en-IN")}</b></div>)}</section>
        <section className="glass p-5 grid gap-2 content-start">
          <b>Privacy</b>
          <p className="text-[14px] m-0">The models run on SampMail's own servers. SampMail counts requests for this page but doesn't keep what was asked or written. Internal notes in shared inboxes are never sent to the model, and documents you upload aren't stored.</p>
          <ul className="list-none m-0 p-0 grid gap-1 text-[13px]" aria-label="Models">
            {([["Writing and answers", st.models?.chat], ["Search by meaning", st.models?.embedding], ["Reading pictures", st.models?.vision]] as const).map(([l, m]) => <li key={l} className="flex gap-2"><span className="flex-1 muted">{l}</span>{m ? <b>{m}</b> : <span className="faint">Not connected</span>}</li>)}
          </ul>
          {canSet ? <div><button className={`btn ${st.enabled ? "" : "btn-primary"}`} onClick={() => void toggle()}>{st.enabled ? "Turn AI off for this organisation" : "Turn AI on"}</button></div> : <p className="text-[13px] muted m-0">Owners and admins can turn AI off for the organisation.</p>}
        </section>
      </div>
    </div>
  );
}
