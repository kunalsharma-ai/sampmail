"use client";

import { useState, type FormEvent } from "react";
import { Copy, FileSearch, Languages, Upload } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, ApiError } from "@/lib/api";

/** Translation and document/picture analysis on SampMail's own models (live AI Centre tabs). */

const errOf = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const LANGUAGES = ["English", "Hindi", "Bengali", "Marathi", "Tamil", "Telugu", "Gujarati", "Kannada", "Malayalam", "Punjabi", "Urdu", "Spanish", "French", "German", "Portuguese", "Arabic", "Japanese", "Chinese"];

/** Reads a chosen file as base64 for the API (files up to 10 MB). */
export function readFile(f: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => rej(new Error("Couldn't read the file."));
    r.readAsDataURL(f);
  });
}

export function Translate({ disabled, onUsed }: { disabled: boolean; onUsed: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ text: "", to: "Hindi", formality: "" });
  const [out, setOut] = useState<{ text: string; from: string | null; to: string; warnings: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setOut(null);
    try { setOut(await api("POST", `/orgs/${orgId}/ai/translate`, { text: f.text, to: f.to, ...(f.formality ? { formality: f.formality } : {}) })); setErr(null); onUsed(); }
    catch (e2) { setErr(errOf(e2)); } finally { setBusy(false); }
  };
  return (
    <div className="grid gap-4 mt-4 lg:grid-cols-2">
      <form className="glass p-5 grid gap-3 content-start" onSubmit={run} aria-label="Translate">
        <textarea className="input min-h-[200px]" aria-label="Text to translate" placeholder="Paste an email or message. Placeholders like {{name}} are kept as they are." value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} maxLength={40000} required />
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="field"><label htmlFor="tr-to">Into</label>
            <input id="tr-to" className="input" list="tr-langs" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} maxLength={40} required />
            <datalist id="tr-langs">{LANGUAGES.map((l) => <option key={l} value={l} />)}</datalist></div>
          <div className="field"><label htmlFor="tr-form">Style</label><select id="tr-form" value={f.formality} onChange={(e) => setF({ ...f, formality: e.target.value })}><option value="">As written</option><option value="formal">Formal</option><option value="informal">Informal</option></select></div>
        </div>
        {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
        <div><button className="btn btn-primary" disabled={busy || disabled || !f.text.trim()}><Languages size={15} /> {busy ? "Translating…" : "Translate"}</button></div>
      </form>
      <section className="glass p-5 grid gap-3 content-start" aria-label="Translation">
        <b>Translation{out ? ` into ${out.to}` : ""}</b>
        {!out && <p className="muted m-0 text-[14px]">The translation appears here. The language of your text is detected for you.</p>}
        {out && <>
          {out.from && <span className="text-[13px] muted">Translated from {out.from}</span>}
          <pre className="whitespace-pre-wrap text-[14px] m-0 font-[inherit]" aria-label="Translated text">{out.text}</pre>
          {out.warnings.map((w) => <div key={w} role="status" className="tone-warn text-[13px]">{w}</div>)}
          <div><button className="btn btn-sm" onClick={() => { void navigator.clipboard?.writeText(out.text); notify("Copied."); }}><Copy size={14} /> Copy</button></div>
        </>}
      </section>
    </div>
  );
}

type DocMode = "summary" | "extract" | "ask" | "text";
interface DocOut { document: { filename: string; format: string; pages: number | null; characters: number | null; truncated: boolean }; model: string | null; text?: string; documentType?: string; summary?: string; keyPoints?: string[]; actionItems?: string[]; fields?: { name: string; value: string | null }[]; found?: boolean; answer?: string; quote?: string | null }

export function Documents({ disabled, vision, onUsed }: { disabled: boolean; vision: boolean; onUsed: () => void }) {
  const { orgId } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<DocMode>("summary");
  const [question, setQuestion] = useState("");
  const [fields, setFields] = useState("Invoice number, Total, Due date");
  const [out, setOut] = useState<DocOut | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (e: FormEvent) => {
    e.preventDefault(); if (!file) return;
    if (file.size > 10 * 1024 * 1024) { setErr("Files up to 10 MB can be read."); return; }
    setBusy(true); setOut(null);
    try {
      const body = { mode, filename: file.name, contentBase64: await readFile(file), ...(mode === "ask" ? { question } : {}), ...(mode === "extract" ? { fields: fields.split(",").map((x) => x.trim()).filter(Boolean) } : {}) };
      setOut(await api<DocOut>("POST", `/orgs/${orgId}/ai/documents`, body)); setErr(null); onUsed();
    } catch (e2) { setErr(errOf(e2)); } finally { setBusy(false); }
  };
  const modes: [DocMode, string][] = [["summary", "Summarise"], ["extract", "Find details"], ["ask", "Ask a question"], ["text", "Get the text"]];
  return (
    <div className="grid gap-4 mt-4 lg:grid-cols-2">
      <form className="glass p-5 grid gap-3 content-start" onSubmit={run} aria-label="Read a document">
        <p className="text-[14px] muted m-0">PDFs, Word files (.docx), emails (.eml), CSV and text files{vision ? ", and photos or scans (PNG, JPG, WebP)" : ""}. Files are read on SampMail's own servers and not kept.</p>
        <label className="glass p-4 flex items-center gap-3 cursor-pointer" style={{ borderStyle: "dashed" }}>
          <Upload size={18} /><span className="flex-1 truncate">{file ? `${file.name} · ${(file.size / 1024).toFixed(0)} KB` : "Choose a file (up to 10 MB)"}</span>
          <input type="file" className="sr-only" aria-label="Document" accept=".pdf,.docx,.eml,.txt,.csv,.md,.html,.json,.png,.jpg,.jpeg,.webp,.gif" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setOut(null); }} />
        </label>
        <div className="tabs justify-self-start flex-wrap" role="tablist" aria-label="What to do">{modes.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={mode === k} className="tab" onClick={() => { setMode(k); setOut(null); }}>{l}</button>)}</div>
        {mode === "ask" && <div className="field"><label htmlFor="doc-q">Question</label><input id="doc-q" className="input" placeholder="e.g. What is the notice period?" value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={1000} required /></div>}
        {mode === "extract" && <div className="field"><label htmlFor="doc-f">What to find (comma-separated)</label><input id="doc-f" className="input" value={fields} onChange={(e) => setFields(e.target.value)} required /></div>}
        {mode === "text" && <p className="text-[13px] muted m-0">Takes the text out of documents without using AI; photos and scans are read by the picture model.</p>}
        {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
        <div><button className="btn btn-primary" disabled={busy || !file || (disabled && mode !== "text")}><FileSearch size={15} /> {busy ? "Reading…" : "Read it"}</button></div>
      </form>
      <section className="glass p-5 grid gap-3 content-start" aria-label="Result">
        <b>Result</b>
        {!out && <p className="muted m-0 text-[14px]">Check names, numbers and dates against the document before you use them.</p>}
        {out && <>
          <div className="text-[13px] muted">{out.document.filename} · {out.document.format}{out.document.pages ? ` · ${out.document.pages} page${out.document.pages > 1 ? "s" : ""}` : ""}{out.document.truncated ? " · only the first part was read" : ""}{out.model ? ` · ${out.model}` : " · no AI used"}</div>
          {out.text !== undefined && <pre className="whitespace-pre-wrap text-[13px] m-0 font-[inherit] max-h-[420px] overflow-auto" aria-label="Document text">{out.text}</pre>}
          {out.summary !== undefined && <>
            {out.documentType && <span className="chip justify-self-start">{out.documentType}</span>}
            <p className="m-0">{out.summary}</p>
            {!!out.keyPoints?.length && <div><b className="text-[13px]">Key points</b><ul className="m-0 pl-5 text-[14px]">{out.keyPoints.map((k) => <li key={k}>{k}</li>)}</ul></div>}
            {!!out.actionItems?.length && <div><b className="text-[13px]">To do</b><ul className="m-0 pl-5 text-[14px]">{out.actionItems.map((k) => <li key={k}>{k}</li>)}</ul></div>}
          </>}
          {out.fields && <table className="w-full text-[14px]" aria-label="Details found"><tbody>{out.fields.map((f) => <tr key={f.name} className="border-t" style={{ borderColor: "var(--border)" }}><td className="py-1.5 pr-3 muted">{f.name}</td><td className="py-1.5">{f.value ?? <span className="faint">Not in the document</span>}</td></tr>)}</tbody></table>}
          {out.answer !== undefined && <>
            <p className="m-0">{out.answer}</p>
            {out.quote && <blockquote className="m-0 pl-3 text-[13px] muted" style={{ borderLeft: "3px solid var(--border)" }}>“{out.quote}”</blockquote>}
            {out.found === false && <span className="tone-warn text-[13px]">The document doesn't seem to answer this.</span>}
          </>}
        </>}
      </section>
    </div>
  );
}
