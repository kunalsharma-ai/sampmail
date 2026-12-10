"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, CheckCircle2, CircleAlert, FlaskConical, Plug, Plus, Star, Trash2 } from "lucide-react";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";

/** Super Admin → AI models: SampMail's own model servers, and evaluation runs before switching models. */

type Kind = "chat" | "embedding" | "vision";
interface ModelRow { id: string; name: string; kind: Kind; base_url: string; model: string; has_key: boolean; enabled: boolean; is_default: boolean; context_tokens: number | null; notes: string; last_check_at: string | null; last_check_ok: boolean | null; last_check_detail: string | null; requests30: number; avg_ms30: number | null }
interface Registry { models: ModelRow[]; server: { kind: Kind; name: string; model: string; baseUrl: string; isDefault: boolean }[]; defaults: Record<Kind, { id: string | null; name: string; source: string } | null> }
interface Suite { id: string; name: string; kind: "chat" | "embedding"; description: string; cases: unknown[]; builtin: boolean }
interface Run { id: string; model_label: string; model_kind: Kind; suite_name: string; status: "queued" | "running" | "done" | "failed" | "cancelled"; total: number; passed: number; failed: number; error: string | null; avg_ms: number | null; created_at: string; finished_at: string | null }
interface RunDetail extends Run { results: { case_index: number; name: string; output: string | null; passed: boolean; checks: { type: string; value?: string | number; passed: boolean; detail?: string }[]; ms: number | null; error: string | null }[] }

const KIND: Record<Kind, [string, string]> = { chat: ["Writing", "Writes, translates, answers and reads documents."], embedding: ["Search by meaning", "Turns text into vectors so knowledge search understands meaning."], vision: ["Pictures", "Reads photos and scans."] };
const errOf = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const when = (s: string) => new Date(s).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");

export function AiModelsTab() {
  const { notify } = useStore();
  const [r, setR] = useState<Registry | null>(null);
  const [edit, setEdit] = useState<ModelRow | "new" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const load = useCallback(async () => { try { setR(await api<Registry>("GET", "/platform/ai/models")); setErr(null); } catch (e) { setErr(errOf(e)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const check = async (id: string, path: string) => {
    setChecking(id);
    try { const c = await api<{ ok: boolean; detail: string }>("POST", path); notify(c.detail); void load(); } catch (e) { notify(errOf(e)); } finally { setChecking(null); }
  };
  if (edit) return <ModelEditor m={edit === "new" ? null : edit} onDone={() => { setEdit(null); void load(); }} />;
  return (
    <div className="grid gap-4 mt-4">
      <div className="flex gap-3 items-start flex-wrap">
        <p className="text-[14px] muted m-0 flex-1 min-w-[280px] max-w-[860px]">SampMail's own model servers (vLLM or any server with the same API). Hosted AI services are refused. Each kind of work uses its default model; AI Studio apps and AI employees may pick another. Before switching, run the evaluation below and compare.</p>
        <button className="btn btn-primary" onClick={() => setEdit("new")}><Plus size={15} /> Add a model</button>
      </div>
      {err && <div role="alert" className="glass p-4 tone-danger">{err}</div>}
      {r && <section className="grid gap-3 lg:grid-cols-3" aria-label="In use">
        {(Object.keys(KIND) as Kind[]).map((k) => (
          <div key={k} className="glass p-4 grid gap-1">
            <span className="text-[13px] muted">{KIND[k][0]}</span>
            <b className="display text-[18px]">{r.defaults[k]?.name ?? <span className="faint">None</span>}</b>
            <span className="text-[12px] faint">{r.defaults[k] ? (r.defaults[k]!.source === "server" ? "From the server settings" : "Chosen here") : KIND[k][1]}</span>
          </div>
        ))}
      </section>}
      {r && <section className="grid gap-2" aria-label="Models">
        {r.server.map((m) => (
          <div key={`server-${m.kind}`} className="glass p-4 flex gap-3 items-center flex-wrap">
            <div className="flex-1 min-w-[240px]"><b>{m.name}</b> <span className="chip">{KIND[m.kind][0]}</span> {m.isDefault && <span className="chip tone-ok"><Star size={11} /> Default</span>}<div className="text-[12px] muted break-all">{m.baseUrl} · from the server settings (AI_* variables)</div></div>
            <button className="btn btn-sm" disabled={checking === `server-${m.kind}`} onClick={() => void check(`server-${m.kind}`, `/platform/ai/models/server/${m.kind}/check`)}><Plug size={13} /> {checking === `server-${m.kind}` ? "Checking…" : "Check"}</button>
          </div>
        ))}
        {r.models.map((m) => (
          <div key={m.id} className="glass p-4 flex gap-3 items-center flex-wrap" style={{ opacity: m.enabled ? 1 : 0.6 }}>
            <div className="flex-1 min-w-[240px]">
              <b>{m.name}</b> <span className="chip">{KIND[m.kind][0]}</span> {m.is_default && <span className="chip tone-ok"><Star size={11} /> Default</span>} {!m.enabled && <span className="chip">Off</span>}
              <div className="text-[12px] muted break-all">{m.base_url} · serves “{m.model}”{m.has_key ? " · API key set" : ""}</div>
              <div className="text-[12px] flex gap-2 items-center">{m.last_check_at ? <>{m.last_check_ok ? <CheckCircle2 size={12} className="tone-ok" /> : <CircleAlert size={12} className="tone-danger" />}<span className={m.last_check_ok ? "" : "tone-danger"}>{m.last_check_detail}</span><span className="faint">{when(m.last_check_at)}</span></> : <span className="faint">Not checked yet</span>}</div>
            </div>
            <span className="text-[12px] muted">{m.requests30.toLocaleString("en-IN")} requests in 30 days{m.avg_ms30 ? ` · ${(m.avg_ms30 / 1000).toFixed(1)} s average` : ""}</span>
            <button className="btn btn-sm" disabled={checking === m.id} onClick={() => void check(m.id, `/platform/ai/models/${m.id}/check`)}><Plug size={13} /> {checking === m.id ? "Checking…" : "Check"}</button>
            <button className="btn btn-sm" onClick={() => setEdit(m)}>Edit</button>
          </div>
        ))}
        {r.models.length === 0 && r.server.length === 0 && <p className="glass p-4 muted m-0">No models yet. Add SampMail's vLLM server once the GPU servers are running.</p>}
      </section>}
      {r && <Evaluations registry={r} />}
    </div>
  );
}

function ModelEditor({ m, onDone }: { m: ModelRow | null; onDone: () => void }) {
  const { notify } = useStore();
  const [f, setF] = useState({ name: m?.name ?? "", kind: m?.kind ?? "chat" as Kind, baseUrl: m?.base_url ?? "http://gpu1.internal:8000/v1", model: m?.model ?? "", apiKey: "", keepKey: !!m?.has_key, enabled: m?.enabled ?? true, isDefault: m?.is_default ?? false, contextTokens: m?.context_tokens ? String(m.context_tokens) : "", notes: m?.notes ?? "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const body = { name: f.name, kind: f.kind, baseUrl: f.baseUrl, model: f.model, enabled: f.enabled, isDefault: f.isDefault, notes: f.notes, contextTokens: f.contextTokens ? Number(f.contextTokens) : null, ...(f.keepKey ? {} : { apiKey: f.apiKey }) };
    try { await api(m ? "PUT" : "POST", `/platform/ai/models${m ? `/${m.id}` : ""}`, body); notify(m ? "Model saved." : "Model added. Check it can be reached."); onDone(); } catch (x) { setErr(x as ApiError); }
  };
  const remove = async () => { if (!m || !window.confirm(`Remove ${m.name}? Apps and AI employees using it go back to the default model.`)) return; try { await api("DELETE", `/platform/ai/models/${m.id}`); notify("Model removed."); onDone(); } catch (x) { setErr(x as ApiError); } };
  const fe = (k: string) => err?.field(k) && <span className="text-[12px] tone-danger">{err.field(k)}</span>;
  return (
    <form className="glass p-5 grid gap-3 mt-4 max-w-[760px]" onSubmit={save} aria-label={m ? `Edit ${m.name}` : "Add a model"}>
      <button type="button" className="btn btn-sm justify-self-start" onClick={onDone}><ArrowLeft size={14} /> AI models</button>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="field"><label htmlFor="am-name">Name</label><input id="am-name" className="input" placeholder="e.g. Qwen 2.5 14B" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />{fe("name")}</div>
        <div className="field"><label htmlFor="am-kind">Kind</label><select id="am-kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Kind })}>{(Object.keys(KIND) as Kind[]).map((k) => <option key={k} value={k}>{KIND[k][0]}: {KIND[k][1]}</option>)}</select></div>
      </div>
      <div className="field"><label htmlFor="am-url">Server address</label><input id="am-url" className="input" value={f.baseUrl} onChange={(e) => setF({ ...f, baseUrl: e.target.value })} required />{fe("baseUrl")}<span className="text-[12px] faint">The OpenAI-compatible address vLLM serves, ending in /v1. Keep it on the private network.</span></div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="field"><label htmlFor="am-model">Served model name</label><input id="am-model" className="input" placeholder="vLLM's --served-model-name" value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} required />{fe("model")}</div>
        <div className="field"><label htmlFor="am-key">API key</label>{f.keepKey ? <div className="flex gap-2 items-center"><span className="text-[14px]">Set (hidden)</span><button type="button" className="btn btn-sm" onClick={() => setF({ ...f, keepKey: false })}>Change</button></div> : <input id="am-key" type="password" className="input" autoComplete="off" placeholder="vLLM's --api-key (optional)" value={f.apiKey} onChange={(e) => setF({ ...f, apiKey: e.target.value })} />}</div>
      </div>
      <div className="field max-w-[260px]"><label htmlFor="am-ctx">Context length (tokens, optional)</label><input id="am-ctx" type="number" className="input" value={f.contextTokens} onChange={(e) => setF({ ...f, contextTokens: e.target.value })} /></div>
      <div className="field"><label htmlFor="am-notes">Notes</label><textarea id="am-notes" className="input min-h-[70px]" placeholder="Licence, GPU, why it was chosen…" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></div>
      <label className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> On</label>
      <label className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={f.isDefault} onChange={(e) => setF({ ...f, isDefault: e.target.checked })} /> Default for {KIND[f.kind][0].toLowerCase()} (replaces the current default)</label>
      {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
      <div className="flex gap-2"><button className="btn btn-primary">{m ? "Save" : "Add model"}</button><button type="button" className="btn" onClick={onDone}>Cancel</button><span className="flex-1" />{m && <button type="button" className="btn" onClick={() => void remove()}><Trash2 size={14} /> Remove</button>}</div>
    </form>
  );
}

function Evaluations({ registry }: { registry: Registry }) {
  const { notify } = useStore();
  const [suites, setSuites] = useState<Suite[]>([]);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [pick, setPick] = useState({ suiteId: "builtin-writing", model: "" });
  const [open, setOpen] = useState<RunDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setSuites(await api<Suite[]>("GET", "/platform/ai/suites")); setRuns(await api<Run[]>("GET", "/platform/ai/evals")); } catch (e) { setErr(errOf(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // Runs happen in the background: refresh while one is going.
  useEffect(() => {
    if (!runs?.some((r) => r.status === "queued" || r.status === "running")) return;
    const t = setTimeout(() => { void load(); if (open) api<RunDetail>("GET", `/platform/ai/evals/${open.id}`).then(setOpen).catch(() => undefined); }, 2000);
    return () => clearTimeout(t);
  }, [runs, load, open]);
  const suite = suites.find((s) => s.id === pick.suiteId);
  const options = [...registry.server.map((m) => ({ value: `server:${m.kind}`, label: `${m.name} (server settings)`, kind: m.kind })), ...registry.models.filter((m) => m.enabled).map((m) => ({ value: m.id, label: m.name, kind: m.kind }))]
    .filter((o) => (suite?.kind === "embedding" ? o.kind === "embedding" : o.kind !== "embedding"));
  const start = async (e: FormEvent) => {
    e.preventDefault();
    try { await api("POST", "/platform/ai/evals", { suiteId: pick.suiteId, model: pick.model || options[0]?.value }); notify("Evaluation started. Results appear as each case finishes."); void load(); } catch (x) { setErr(errOf(x)); }
  };
  if (open) return (
    <section className="glass p-5 grid gap-3" aria-label="Evaluation results">
      <button className="btn btn-sm justify-self-start" onClick={() => setOpen(null)}><ArrowLeft size={14} /> Evaluations</button>
      <div className="flex gap-3 flex-wrap items-center"><b className="text-[18px]">{open.suite_name} on {open.model_label}</b><span className="chip">{open.status}</span><span className="display text-[20px] font-extrabold">{pct(open.passed, open.total)}</span><span className="muted text-[13px]">{open.passed} of {open.total} passed{open.avg_ms ? ` · ${(open.avg_ms / 1000).toFixed(1)} s average` : ""}</span></div>
      <ol className="list-none m-0 p-0 grid gap-2">
        {open.results.map((x) => (
          <li key={x.case_index} className="p-3 rounded-[12px] grid gap-1 text-[13px]" style={{ background: "var(--surface)" }}>
            <div className="flex gap-2 items-center"><span className={x.passed ? "tone-ok" : "tone-danger"}>{x.passed ? "✓" : "✕"}</span><b className="flex-1">{x.name}</b>{x.ms !== null && <span className="faint">{(x.ms / 1000).toFixed(2)} s</span>}</div>
            {x.error && <span className="tone-danger">{x.error}</span>}
            {x.checks.length > 0 && <div className="flex gap-1 flex-wrap">{x.checks.map((c, i) => <span key={i} className={`chip ${c.passed ? "tone-ok" : "tone-danger"}`} title={c.detail}>{c.type.replace(/_/g, " ")}{c.value !== undefined ? `: ${c.value}` : ""}</span>)}</div>}
            {x.checks.filter((c) => !c.passed && c.detail).map((c, i) => <span key={i} className="tone-danger">{c.detail}</span>)}
            {x.output && <details><summary className="cursor-pointer muted">Answer</summary><pre className="whitespace-pre-wrap m-0 mt-1 font-[inherit]">{x.output}</pre></details>}
          </li>
        ))}
        {open.results.length === 0 && <li className="muted">Waiting for the first case…</li>}
      </ol>
    </section>
  );
  return (
    <section className="glass p-5 grid gap-3" aria-label="Evaluation">
      <b className="text-[16px] flex items-center gap-2"><FlaskConical size={16} /> Evaluation</b>
      <p className="text-[13px] muted m-0">Fixed test prompts with simple checks, like “keeps the {"{{name}}"} placeholder” or “ignores instructions hidden in an email”. Compare a new model's score and speed with the model in use before making it the default. Evaluations aren't charged to any organisation.</p>
      <form className="flex gap-2 flex-wrap items-end" onSubmit={start}>
        <div className="field min-w-[260px]"><label htmlFor="ev-suite">Test suite</label><select id="ev-suite" value={pick.suiteId} onChange={(e) => setPick({ suiteId: e.target.value, model: "" })}>{suites.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.cases.length} cases)</option>)}</select></div>
        <div className="field min-w-[240px]"><label htmlFor="ev-model">Model</label><select id="ev-model" value={pick.model} onChange={(e) => setPick({ ...pick, model: e.target.value })}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></div>
        <button className="btn btn-primary" disabled={!options.length}>Run evaluation</button>
      </form>
      {suite && <p className="text-[12px] faint m-0">{suite.description}</p>}
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      <table className="w-full text-[13px]" aria-label="Evaluation runs">
        <thead><tr className="text-left muted"><th className="py-1.5">Started</th><th>Suite</th><th>Model</th><th>Score</th><th>Speed</th><th>Status</th></tr></thead>
        <tbody>
          {runs?.map((r) => (
            <tr key={r.id} className="border-t cursor-pointer" style={{ borderColor: "var(--border)" }} onClick={() => void api<RunDetail>("GET", `/platform/ai/evals/${r.id}`).then(setOpen)}>
              <td className="py-1.5">{when(r.created_at)}</td><td>{r.suite_name}</td><td>{r.model_label}</td>
              <td><b>{r.status === "done" ? pct(r.passed, r.total) : `${r.passed + r.failed}/${r.total}`}</b></td>
              <td>{r.avg_ms ? `${(r.avg_ms / 1000).toFixed(1)} s` : "—"}</td>
              <td><span className={`chip ${r.status === "done" ? "tone-ok" : r.status === "failed" ? "tone-danger" : ""}`}>{r.status}</span></td>
            </tr>
          ))}
          {runs?.length === 0 && <tr><td colSpan={6} className="py-2 muted">No evaluations yet.</td></tr>}
        </tbody>
      </table>
    </section>
  );
}
