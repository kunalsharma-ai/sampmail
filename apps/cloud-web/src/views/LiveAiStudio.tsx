"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Code2, Play, Plus, Rocket, Sparkles, Trash2, Wand2, X } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, API_URL, ApiError } from "@/lib/api";
import { readFile } from "./LiveAiTools";

/** AI Studio: build AI apps without code — a form, plain-word instructions, and a written answer or named fields. */

type InputType = "text" | "paragraph" | "choice" | "number" | "document";
type FieldType = "text" | "number" | "yesno" | "choice" | "list";
interface Input { key: string; label: string; type: InputType; required: boolean; options: string[]; help: string }
interface Field { key: string; label: string; type: FieldType; options: string[] }
type Output = { type: "text" } | { type: "fields"; fields: Field[] };
interface Draft { name: string; slug?: string; description: string; colour: string; inputs: Input[]; instructions: string; output: Output; useKnowledge: boolean; kbTags: string[]; modelId: string | null; temperature: number }
interface Template extends Draft { id: string }
interface AppRow { id: string; name: string; slug: string; description: string; colour: string; version: number; live: boolean; output_type: string; input_count: number; runs30: number; api30: number; updated_at: string; updated_by: string | null }
interface App { id: string; name: string; slug: string; description: string; colour: string; inputs: Input[]; instructions: string; output: Output; use_knowledge: boolean; kb_tags: string[]; model_id: string | null; temperature: number; version: number; published: Record<string, unknown> | null; published_at: string | null; changed: boolean; recent_runs: { version: number; source: string; ok: boolean; ms: number; error: string | null; created_at: string }[] }
interface RunOut { output?: string; fields?: Record<string, unknown>; sources: { id: string; title: string }[]; model: string; ms: number; version: number }

const COLOURS = ["#315CF5", "#875CFF", "#00CFE8", "#00CFA6", "#E7C58B", "#FF7185"];
const INPUT_TYPES: [InputType, string][] = [["paragraph", "Long text"], ["text", "Short text"], ["choice", "Choice"], ["number", "Number"], ["document", "File (PDF, Word, photo)"]];
const FIELD_TYPES: [FieldType, string][] = [["text", "Text"], ["number", "Number"], ["yesno", "Yes / no"], ["choice", "One of a list"], ["list", "List of items"]];
const errOf = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const keyOf = (label: string, taken: string[]) => {
  const base = (label.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "f_$1") || "field").slice(0, 30);
  let k = base, i = 2; while (taken.includes(k)) k = `${base}_${i++}`; return k;
};
const toDraft = (a: App): Draft => ({ name: a.name, slug: a.slug, description: a.description, colour: a.colour, inputs: a.inputs, instructions: a.instructions, output: a.output, useKnowledge: a.use_knowledge, kbTags: a.kb_tags, modelId: a.model_id, temperature: Number(a.temperature) });
const BLANK: Draft = { name: "", description: "", colour: COLOURS[0], inputs: [{ key: "text", label: "Text", type: "paragraph", required: true, options: [], help: "" }], instructions: "", output: { type: "text" }, useKnowledge: false, kbTags: [], modelId: null, temperature: 0.3 };

export function Studio({ canBuild, disabled, models }: { canBuild: boolean; disabled: boolean; models: { id: string | null; name: string; kind: string }[] }) {
  const { orgId } = useSession();
  const [rows, setRows] = useState<AppRow[] | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [open, setOpen] = useState<{ id: string | null; draft?: Draft; use?: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setRows(await api<AppRow[]>("GET", `/orgs/${orgId}/ai/apps`)); setTemplates(await api<Template[]>("GET", `/orgs/${orgId}/ai/app-templates`)); setErr(null); } catch (e) { setErr(errOf(e)); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  if (open?.use && open.id) return <UseApp id={open.id} disabled={disabled} onBack={() => { setOpen(null); void load(); }} />;
  if (open) return <Builder id={open.id} start={open.draft} canBuild={canBuild} disabled={disabled} models={models} onBack={() => { setOpen(null); void load(); }} />;
  return (
    <div className="grid gap-4 mt-4">
      <div className="flex gap-3 items-start flex-wrap">
        <p className="text-[14px] muted m-0 flex-1 min-w-[280px] max-w-[820px]">Build your own AI tools without code: describe the job in plain words, choose what people fill in, and whether you want a written answer or named fields (good for spreadsheets and other systems). Try it, then publish it for your team and for your apps through the API. It runs on SampMail's own AI.</p>
        {canBuild && <button className="btn btn-primary" onClick={() => setOpen({ id: null, draft: BLANK })}><Plus size={15} /> Blank app</button>}
      </div>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      {rows && rows.length > 0 && (
        <section aria-label="Your apps" className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {rows.map((a) => (
            <article key={a.id} className="glass p-5 grid gap-2 content-start" style={{ borderTop: `3px solid ${a.colour}` }} aria-label={a.name}>
              <div className="flex items-center gap-2"><b className="flex-1 truncate">{a.name}</b>{a.live ? <span className="chip tone-ok"><span className="dot" />Live · v{a.version}</span> : <span className="chip">Draft</span>}</div>
              {a.description && <p className="text-[13px] muted m-0 line-clamp-2">{a.description}</p>}
              <span className="text-[12px] faint">{a.input_count} input{a.input_count === 1 ? "" : "s"} · {a.output_type === "fields" ? "named fields" : "written answer"} · {a.runs30} runs in 30 days{a.api30 ? ` (${a.api30} by API)` : ""}</span>
              <div className="flex gap-2">{a.live && <button className="btn btn-sm btn-primary" onClick={() => setOpen({ id: a.id, use: true })}><Play size={13} /> Use</button>}{canBuild && <button className="btn btn-sm" onClick={() => setOpen({ id: a.id })}><Wand2 size={13} /> Edit</button>}</div>
            </article>
          ))}
        </section>
      )}
      {canBuild && <>
        <b className="mt-2">{rows?.length ? "Start another from a ready-made app" : "Start from a ready-made app"}</b>
        <section aria-label="Ready-made apps" className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {templates.map((t) => (
            <button key={t.id} className="glass p-4 text-left grid gap-1 cursor-pointer border-0" style={{ borderLeft: `4px solid ${t.colour}` }} onClick={() => { const { id: _i, ...d } = t; setOpen({ id: null, draft: d }); }}>
              <b className="flex items-center gap-2"><Sparkles size={14} style={{ color: t.colour }} />{t.name}</b>
              <span className="text-[13px] muted">{t.description}</span>
            </button>
          ))}
        </section>
      </>}
      {rows?.length === 0 && !canBuild && <p className="glass p-4 muted m-0">No AI apps yet. Ask someone who can build them to start one.</p>}
    </div>
  );
}

function Builder({ id, start, canBuild, disabled, models, onBack }: { id: string | null; start?: Draft; canBuild: boolean; disabled: boolean; models: { id: string | null; name: string; kind: string }[]; onBack: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [appId, setAppId] = useState(id);
  const [app, setApp] = useState<App | null>(null);
  const [d, setD] = useState<Draft | null>(start ?? null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [dirty, setDirty] = useState(!id);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (id) api<App>("GET", `/orgs/${orgId}/ai/apps/${id}`).then((a) => { setApp(a); setD(toDraft(a)); }).catch((e) => setErr(e as ApiError)); }, [orgId, id]);
  if (!d) return <p className="glass p-4 mt-4 muted">{err ? err.message : "Loading…"}</p>;
  const set = (p: Partial<Draft>) => { setD({ ...d, ...p }); setDirty(true); };
  const keys = d.inputs.map((i) => i.key);
  const save = async (e?: FormEvent) => {
    e?.preventDefault(); setBusy(true);
    try {
      const a = await api<App>(appId ? "PUT" : "POST", `/orgs/${orgId}/ai/apps${appId ? `/${appId}` : ""}`, d);
      setApp(a); setAppId(a.id); setD(toDraft(a)); setDirty(false); setErr(null); notify("Saved."); return a;
    } catch (x) { setErr(x as ApiError); return null; } finally { setBusy(false); }
  };
  const publish = async () => {
    const a = dirty || !appId ? await save() : app; if (!a) return;
    try { const p = await api<App>("POST", `/orgs/${orgId}/ai/apps/${a.id}/publish`); setApp(p); notify(`Published version ${p.version}. Your team can use it now.`); } catch (x) { setErr(x as ApiError); }
  };
  const unpublish = async () => { if (!appId || !window.confirm("Stop people and other systems using this app? You can publish it again later.")) return; try { setApp(await api<App>("POST", `/orgs/${orgId}/ai/apps/${appId}/unpublish`)); notify("Unpublished."); } catch (x) { setErr(x as ApiError); } };
  const remove = async () => { if (!appId || !window.confirm(`Delete “${d.name}”? Systems calling it will get “not found”.`)) return; try { await api("DELETE", `/orgs/${orgId}/ai/apps/${appId}`); notify("App deleted."); onBack(); } catch (x) { setErr(x as ApiError); } };
  const setInput = (i: number, p: Partial<Input>) => set({ inputs: d.inputs.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  const fields = d.output.type === "fields" ? d.output.fields : [];
  const setField = (i: number, p: Partial<Field>) => set({ output: { type: "fields", fields: fields.map((x, j) => (j === i ? { ...x, ...p } : x)) } });
  const chat = models.filter((m) => (m.kind === "chat" || m.kind === "vision") && m.id);
  const ro = !canBuild;
  return (
    <div className="grid gap-4 mt-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] items-start">
      <form className="glass p-5 grid gap-4" onSubmit={save} aria-label="Build the app">
        <div className="flex items-center gap-2 flex-wrap">
          <button type="button" className="btn btn-sm" aria-label="Back to AI Studio" onClick={onBack}><ArrowLeft size={14} /> AI Studio</button>
          <span className="flex-1" />
          {app?.published ? <span className="chip tone-ok"><span className="dot" />Live · v{app.version}{app.changed || dirty ? " · changes not published" : ""}</span> : <span className="chip">Draft</span>}
        </div>
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <div className="field"><label htmlFor="st-name">App name</label><input id="st-name" className="input" value={d.name} onChange={(e) => set({ name: e.target.value })} readOnly={ro} required maxLength={80} /></div>
          <div className="flex gap-1.5 items-end pb-1" role="radiogroup" aria-label="Colour">{COLOURS.map((c) => <button key={c} type="button" role="radio" aria-checked={d.colour === c} aria-label={c} onClick={() => set({ colour: c })} className="rounded-full" style={{ background: c, width: 22, height: 22, outline: d.colour === c ? "3px solid var(--text)" : "none", outlineOffset: 2 }} />)}</div>
        </div>
        <div className="field"><label htmlFor="st-desc">What it's for (shown to your team)</label><input id="st-desc" className="input" value={d.description} onChange={(e) => set({ description: e.target.value })} readOnly={ro} maxLength={500} /></div>

        <section className="grid gap-2" aria-label="Inputs">
          <b className="text-[14px]">1. What people fill in</b>
          {d.inputs.map((inp, i) => (
            <div key={i} className="grid gap-2 p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
              <div className="grid gap-2 sm:grid-cols-[1fr_190px_auto_auto] items-center">
                <input className="input" aria-label={`Input ${i + 1} label`} value={inp.label} readOnly={ro} onChange={(e) => setInput(i, { label: e.target.value, ...(app ? {} : { key: keyOf(e.target.value, keys.filter((_k, j) => j !== i)) }) })} />
                <select aria-label={`Input ${i + 1} type`} value={inp.type} disabled={ro} onChange={(e) => setInput(i, { type: e.target.value as InputType })}>{INPUT_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                <label className="text-[13px] flex gap-1 items-center"><input type="checkbox" checked={inp.required} disabled={ro} onChange={(e) => setInput(i, { required: e.target.checked })} /> Required</label>
                <button type="button" className="btn btn-sm" aria-label={`Remove ${inp.label}`} disabled={ro || d.inputs.length === 1} onClick={() => set({ inputs: d.inputs.filter((_x, j) => j !== i) })}><X size={13} /></button>
              </div>
              {inp.type === "choice" && <input className="input" aria-label={`${inp.label} choices`} placeholder="Choices, comma-separated" value={inp.options.join(", ")} readOnly={ro} onChange={(e) => setInput(i, { options: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} />}
              <span className="text-[12px] faint">In instructions: <code>{`{{${inp.key}}}`}</code></span>
            </div>
          ))}
          {!ro && d.inputs.length < 20 && <button type="button" className="btn btn-sm justify-self-start" onClick={() => set({ inputs: [...d.inputs, { key: keyOf("Input", keys), label: "Input", type: "text", required: false, options: [], help: "" }] })}><Plus size={13} /> Add input</button>}
          {err?.fields.find((f) => f.field.startsWith("inputs")) && <span className="text-[12px] tone-danger">{err.fields.find((f) => f.field.startsWith("inputs"))!.problem}</span>}
        </section>

        <section className="grid gap-2" aria-label="Instructions">
          <b className="text-[14px]">2. What the app should do</b>
          <textarea className="input min-h-[130px]" aria-label="Instructions" placeholder="e.g. Read the {{email}} and decide whether it's a complaint. Be strict about…" value={d.instructions} readOnly={ro} onChange={(e) => set({ instructions: e.target.value })} maxLength={8000} />
          {!ro && <div className="flex gap-1.5 flex-wrap">{d.inputs.map((inp) => <button type="button" key={inp.key} className="chip cursor-pointer" onClick={() => set({ instructions: `${d.instructions}${d.instructions && !d.instructions.endsWith(" ") ? " " : ""}{{${inp.key}}}` })}>+ {inp.label}</button>)}</div>}
          {err?.field("instructions") && <span className="text-[12px] tone-danger">{err.field("instructions")}</span>}
        </section>

        <section className="grid gap-2" aria-label="Answer">
          <b className="text-[14px]">3. What it gives back</b>
          <div className="tabs justify-self-start" role="tablist" aria-label="Answer type">
            <button type="button" role="tab" aria-selected={d.output.type === "text"} className="tab" disabled={ro} onClick={() => set({ output: { type: "text" } })}>A written answer</button>
            <button type="button" role="tab" aria-selected={d.output.type === "fields"} className="tab" disabled={ro} onClick={() => set({ output: { type: "fields", fields: fields.length ? fields : [{ key: "result", label: "Result", type: "text", options: [] }] } })}>Named fields</button>
          </div>
          {d.output.type === "fields" && <>
            {fields.map((f, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[1fr_170px_auto] items-center">
                <input className="input" aria-label={`Field ${i + 1} name`} value={f.label} readOnly={ro} onChange={(e) => setField(i, { label: e.target.value, key: keyOf(e.target.value, fields.filter((_x, j) => j !== i).map((x) => x.key)) })} />
                <select aria-label={`Field ${i + 1} type`} value={f.type} disabled={ro} onChange={(e) => setField(i, { type: e.target.value as FieldType })}>{FIELD_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                <button type="button" className="btn btn-sm" aria-label={`Remove field ${f.label}`} disabled={ro || fields.length === 1} onClick={() => set({ output: { type: "fields", fields: fields.filter((_x, j) => j !== i) } })}><X size={13} /></button>
                {f.type === "choice" && <input className="input sm:col-span-3" aria-label={`${f.label} choices`} placeholder="Choices, comma-separated" value={f.options.join(", ")} readOnly={ro} onChange={(e) => setField(i, { options: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} />}
              </div>
            ))}
            {!ro && fields.length < 30 && <button type="button" className="btn btn-sm justify-self-start" onClick={() => set({ output: { type: "fields", fields: [...fields, { key: keyOf("Field", fields.map((x) => x.key)), label: "Field", type: "text", options: [] }] } })}><Plus size={13} /> Add field</button>}
          </>}
        </section>

        <details className="text-[14px]"><summary className="cursor-pointer font-semibold">More settings</summary>
          <div className="grid gap-3 mt-3">
            <label className="flex gap-2 items-center"><input type="checkbox" checked={d.useKnowledge} disabled={ro} onChange={(e) => set({ useKnowledge: e.target.checked })} /> Use our knowledge base articles</label>
            {d.useKnowledge && <div className="field"><label htmlFor="st-tags">Only articles tagged (optional)</label><input id="st-tags" className="input" value={d.kbTags.join(", ")} readOnly={ro} onChange={(e) => set({ kbTags: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} /></div>}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="field"><label htmlFor="st-model">Model</label><select id="st-model" value={d.modelId ?? ""} disabled={ro} onChange={(e) => set({ modelId: e.target.value || null })}><option value="">SampMail's default</option>{chat.map((m) => <option key={m.id!} value={m.id!}>{m.name}</option>)}</select></div>
              <div className="field"><label htmlFor="st-temp">Creativity: {d.temperature <= 0.2 ? "exact" : d.temperature <= 0.6 ? "balanced" : "creative"}</label><input id="st-temp" type="range" min={0} max={1.2} step={0.1} value={d.temperature} disabled={ro} onChange={(e) => set({ temperature: Number(e.target.value) })} /></div>
            </div>
            <div className="field"><label htmlFor="st-slug">Address for the API</label><input id="st-slug" className="input" value={d.slug ?? ""} placeholder="Made from the name" readOnly={ro} onChange={(e) => set({ slug: e.target.value || undefined })} maxLength={50} />{err?.field("slug") && <span className="text-[12px] tone-danger">{err.field("slug")}</span>}</div>
          </div>
        </details>
        {err && !err.fields.length && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
        {err && err.fields.length > 0 && !err.field("slug") && !err.field("instructions") && !err.fields.some((f) => f.field.startsWith("inputs")) && <div role="alert" className="tone-danger text-[14px]">{err.fields[0].problem}</div>}
        {canBuild && <div className="flex gap-2 flex-wrap">
          <button className="btn" disabled={busy}>Save</button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void publish()}><Rocket size={14} /> {app?.published ? "Publish changes" : "Publish"}</button>
          {!!app?.published && <button type="button" className="btn" onClick={() => void unpublish()}>Unpublish</button>}
          <span className="flex-1" />{appId && <button type="button" className="btn" onClick={() => void remove()}><Trash2 size={14} /> Delete</button>}
        </div>}
      </form>
      <div className="grid gap-4">
        <RunPanel title="Try it" note={dirty ? "Save first: trying runs the saved version." : "Runs what you've saved, published or not."} inputs={app ? app.inputs : d.inputs} labels={labelsOf(app ? app.output : d.output)} disabled={disabled || !appId || dirty} path={appId ? `/orgs/${orgId}/ai/apps/${appId}/test` : null} onRan={() => appId && api<App>("GET", `/orgs/${orgId}/ai/apps/${appId}`).then(setApp).catch(() => undefined)} />
        {!!app?.published && <ApiHelp slug={app.slug} inputs={app.inputs} />}
        {app && app.recent_runs.length > 0 && (
          <section className="glass p-5 grid gap-1 text-[13px]" aria-label="Recent runs"><b className="text-[14px]">Recent runs</b>
            {app.recent_runs.slice(0, 8).map((r, i) => <div key={i} className="flex gap-2"><span className={r.ok ? "tone-ok" : "tone-danger"}>{r.ok ? "✓" : "✕"}</span><span className="flex-1">{({ studio: "Tried in the studio", app: "Used by the team", api: "Called by the API" } as Record<string, string>)[r.source]}{r.version ? ` · v${r.version}` : ""}{r.error ? ` · ${r.error}` : ""}</span><span className="faint">{(r.ms / 1000).toFixed(1)} s</span></div>)}
          </section>
        )}
      </div>
    </div>
  );
}

const labelsOf = (o: Output | undefined) => Object.fromEntries((o?.type === "fields" ? o.fields : []).map((f) => [f.key, f.label]));

function RunPanel({ title, note, inputs, labels, disabled, path, onRan }: { title: string; note?: string; inputs: Input[]; labels: Record<string, string>; disabled: boolean; path: string | null; onRan?: () => void }) {
  const [vals, setVals] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<Record<string, File | null>>({});
  const [out, setOut] = useState<RunOut | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (e: FormEvent) => {
    e.preventDefault(); if (!path) return; setBusy(true); setOut(null);
    try {
      const body: Record<string, unknown> = {};
      for (const i of inputs) {
        if (i.type === "document") { const f = files[i.key]; if (f) body[i.key] = { filename: f.name, contentBase64: await readFile(f) }; }
        else if (vals[i.key]?.trim()) body[i.key] = i.type === "number" ? Number(vals[i.key]) : vals[i.key];
      }
      setOut(await api<RunOut>("POST", path, { inputs: body })); setErr(null); onRan?.();
    } catch (x) { setErr(errOf(x)); } finally { setBusy(false); }
  };
  return (
    <form className="glass p-5 grid gap-3 content-start" onSubmit={run} aria-label={title}>
      <b>{title}</b>{note && <span className="text-[12px] muted">{note}</span>}
      {inputs.map((i) => (
        <div key={i.key} className="field"><label htmlFor={`run-${i.key}`}>{i.label}{i.required ? "" : " (optional)"}</label>
          {i.type === "paragraph" ? <textarea id={`run-${i.key}`} className="input min-h-[90px]" value={vals[i.key] ?? ""} onChange={(e) => setVals({ ...vals, [i.key]: e.target.value })} />
            : i.type === "choice" ? <select id={`run-${i.key}`} value={vals[i.key] ?? ""} onChange={(e) => setVals({ ...vals, [i.key]: e.target.value })}><option value="">Choose…</option>{i.options.map((o) => <option key={o}>{o}</option>)}</select>
            : i.type === "document" ? <input id={`run-${i.key}`} type="file" accept=".pdf,.docx,.eml,.txt,.csv,.png,.jpg,.jpeg,.webp" onChange={(e) => setFiles({ ...files, [i.key]: e.target.files?.[0] ?? null })} />
            : <input id={`run-${i.key}`} className="input" type={i.type === "number" ? "number" : "text"} value={vals[i.key] ?? ""} onChange={(e) => setVals({ ...vals, [i.key]: e.target.value })} />}
          {i.help && <span className="text-[12px] faint">{i.help}</span>}
        </div>
      ))}
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      <div><button className="btn btn-primary" disabled={busy || disabled}><Play size={14} /> {busy ? "Running…" : "Run"}</button></div>
      {out && (
        <section className="grid gap-2 p-3 rounded-[12px]" style={{ background: "var(--surface)" }} aria-label="Answer">
          {out.output !== undefined && <pre className="whitespace-pre-wrap text-[14px] m-0 font-[inherit]">{out.output}</pre>}
          {out.fields && <table className="w-full text-[14px]"><tbody>{Object.entries(out.fields).map(([k, v]) => <tr key={k} className="border-t" style={{ borderColor: "var(--border)" }}><td className="py-1.5 pr-3 muted">{labels[k] ?? k}</td><td className="py-1.5">{Array.isArray(v) ? v.join(", ") || "—" : typeof v === "boolean" ? (v ? "Yes" : "No") : v === null || v === "" ? <span className="faint">—</span> : String(v)}</td></tr>)}</tbody></table>}
          {out.sources.length > 0 && <span className="text-[12px] muted">From: {out.sources.map((s) => s.title).join(", ")}</span>}
          <span className="text-[12px] faint">{out.model} · {(out.ms / 1000).toFixed(1)} s · check it before you rely on it</span>
        </section>
      )}
    </form>
  );
}

function ApiHelp({ slug, inputs }: { slug: string; inputs: Input[] }) {
  const example = Object.fromEntries(inputs.map((i) => [i.key, i.type === "document" ? { filename: "file.pdf", contentBase64: "…" } : i.type === "number" ? 1 : i.type === "choice" ? i.options[0] ?? "" : "…"]));
  return (
    <section className="glass p-5 grid gap-2 text-[13px]" aria-label="Use it from your apps">
      <b className="text-[14px] flex items-center gap-2"><Code2 size={15} /> Use it from your apps</b>
      <span className="muted">With a sender's API key (Transactional Emails → Senders). Runs the published version.</span>
      <pre className="m-0 p-3 rounded-[10px] overflow-auto text-[12px]" style={{ background: "var(--surface)" }}>{`curl -X POST ${API_URL || "https://api.your-sampmail"}/v1/ai/apps/${slug}/run \\
  -H "Authorization: Bearer smk_…" -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ inputs: example })}'`}</pre>
    </section>
  );
}

function UseApp({ id, disabled, onBack }: { id: string; disabled: boolean; onBack: () => void }) {
  const { orgId } = useSession();
  const [app, setApp] = useState<App | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<App>("GET", `/orgs/${orgId}/ai/apps/${id}`).then(setApp).catch((e) => setErr(errOf(e))); }, [orgId, id]);
  const published = app?.published as { inputs: Input[]; name: string; output: Output } | null | undefined;
  return (
    <div className="grid gap-3 mt-4 max-w-[760px]">
      <button className="btn btn-sm justify-self-start" aria-label="Back to AI Studio" onClick={onBack}><ArrowLeft size={14} /> AI Studio</button>
      {err && <div role="alert" className="tone-danger">{err}</div>}
      {app && published && <>
        <div><h2 className="text-[22px] font-bold m-0" style={{ color: app.colour }}>{published.name}</h2>{app.description && <p className="muted m-0">{app.description}</p>}</div>
        <RunPanel title={`Version ${app.version}`} inputs={published.inputs} labels={labelsOf(published.output)} disabled={disabled} path={`/orgs/${orgId}/ai/apps/${id}/run`} />
      </>}
    </div>
  );
}
