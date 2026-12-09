"use client";

import { useMemo, useState } from "react";
import { checkTemplate, renderHtml, renderText, variablesIn, type Block, type BlockType, type Template } from "@sampmail/email-builder";
import { ArrowDown, ArrowUp, Check, CircleAlert, CircleX, Code2, Copy, GripVertical, History, Monitor, Moon, Plus, Smartphone, Trash2, Type } from "lucide-react";
import { useStore } from "@/lib/store";
import { SimBadge } from "@/components/InfoButton";

let uid = 100;
const nid = () => `b${++uid}`;

const NEW_BLOCK: Record<BlockType, () => Block> = {
  header: () => ({ id: nid(), type: "header", brand: "Your brand", color: "#315CF5" }),
  heading: () => ({ id: nid(), type: "heading", text: "A clear heading" }),
  text: () => ({ id: nid(), type: "text", text: "Write your message here. Use {{first_name}} to personalise." }),
  button: () => ({ id: nid(), type: "button", label: "View details", url: "https://", color: "#315CF5" }),
  otp: () => ({ id: nid(), type: "otp", code: "{{code}}", minutes: 5 }),
  invoice: () => ({ id: nid(), type: "invoice", number: "{{invoice_number}}", amount: "{{amount}}", due: "{{due_date}}" }),
  survey: () => ({ id: nid(), type: "survey", title: "{{survey_title}}", minutes: 15, reward: "{{reward}}", url: "{{survey_url}}" }),
  image: () => ({ id: nid(), type: "image", alt: "", caption: "" }),
  divider: () => ({ id: nid(), type: "divider" }),
  footer: () => ({ id: nid(), type: "footer", text: "You receive this because you have an account with us.", unsubscribe: true }),
};
const LABEL: Record<BlockType, string> = { header: "Header", heading: "Heading", text: "Text", button: "Button", otp: "OTP code", invoice: "Invoice", survey: "Survey invitation", image: "Image", divider: "Divider", footer: "Footer" };

const STARTERS: Record<string, { kind: "marketing" | "transactional"; t: Template; sample: Record<string, string> }> = {
  otp: { kind: "transactional", sample: { first_name: "Priya", code: "482913" }, t: { name: "OTP verification", subject: "{{code}} is your MyFrequentRewards code", preheader: "It expires in 5 minutes.", blocks: [
    { id: "a1", type: "header", brand: "MyFrequentRewards", color: "#315CF5" },
    { id: "a2", type: "heading", text: "Confirm it's you, {{first_name}}" },
    { id: "a3", type: "text", text: "Enter this code to finish signing in. If you didn't try to sign in, you can ignore this email." },
    { id: "a4", type: "otp", code: "{{code}}", minutes: 5 },
    { id: "a5", type: "footer", text: "MyFrequentRewards · Frequent Research Fieldwork Solutions Pvt Ltd", unsubscribe: false },
  ] } },
  invoice: { kind: "transactional", sample: { first_name: "Arjun", invoice_number: "INV-10482", amount: "₹2,45,000", due_date: "24 Dec 2026", pay_url: "https://pay.talk2tax.example/INV-10482" }, t: { name: "Invoice", subject: "Invoice {{invoice_number}} from Frequent Research", preheader: "Amount due {{amount}} by {{due_date}}", blocks: [
    { id: "i1", type: "header", brand: "Talk2Tax", color: "#0E7C66" },
    { id: "i2", type: "text", text: "Hi {{first_name}}, please find your invoice below. The PDF is attached." },
    { id: "i3", type: "invoice", number: "{{invoice_number}}", amount: "{{amount}}", due: "{{due_date}}" },
    { id: "i4", type: "button", label: "Pay invoice", url: "{{pay_url}}", color: "#0E7C66" },
    { id: "i5", type: "footer", text: "Talk2Tax billing · GSTIN shown on the invoice", unsubscribe: false },
  ] } },
  survey: { kind: "marketing", sample: { first_name: "Neha", survey_title: "Your views on home appliances", reward: "150 points", survey_url: "https://t2o.example/s/8812" }, t: { name: "Survey invitation", subject: "{{first_name}}, a new survey matches your profile", preheader: "About 15 minutes · {{reward}}", blocks: [
    { id: "s1", type: "header", brand: "Turn2Opinion", color: "#875CFF" },
    { id: "s2", type: "heading", text: "A new survey for you" },
    { id: "s3", type: "survey", title: "{{survey_title}}", minutes: 15, reward: "{{reward}}", url: "{{survey_url}}" },
    { id: "s4", type: "image", alt: "", caption: "" },
    { id: "s5", type: "footer", text: "You joined the Turn2Opinion panel. We only invite you to surveys that match your profile.", unsubscribe: true },
  ] } },
};

const VERSIONS = [{ v: "v3", who: "Meera", when: "Today 16:20", note: "Shorter subject" }, { v: "v2", who: "Kunal", when: "2 Dec", note: "Approved for production" }, { v: "v1", who: "Rahul", when: "28 Nov", note: "First draft" }];

function Field({ label, value, onChange, multiline }: { label: string; value: string; onChange: (v: string) => void; multiline?: boolean }) {
  const id = "f-" + label.replace(/\W+/g, "-").toLowerCase();
  return <div className="field"><label htmlFor={id}>{label}</label>{multiline ? <textarea id={id} className="input min-h-[96px]" value={value} onChange={(e) => onChange(e.target.value)} /> : <input id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)} />}</div>;
}

export function Templates() {
  const { notify } = useStore();
  const [starter, setStarter] = useState<keyof typeof STARTERS>("survey");
  const [t, setT] = useState<Template>(STARTERS.survey.t);
  const [sample, setSample] = useState(STARTERS.survey.sample);
  const [kind, setKind] = useState<"marketing" | "transactional">("marketing");
  const [sel, setSel] = useState<string | null>("s4");
  const [view, setView] = useState<"desktop" | "mobile" | "dark" | "html" | "text">("desktop");
  const [drag, setDrag] = useState<string | null>(null);

  const load = (k: keyof typeof STARTERS) => { setStarter(k); setT(STARTERS[k].t); setSample(STARTERS[k].sample); setKind(STARTERS[k].kind); setSel(null); };
  const update = (id: string, patch: Partial<Block>) => setT((x) => ({ ...x, blocks: x.blocks.map((b) => (b.id === id ? ({ ...b, ...patch } as Block) : b)) }));
  const move = (id: string, dir: -1 | 1) => setT((x) => { const i = x.blocks.findIndex((b) => b.id === id); const j = i + dir; if (j < 0 || j >= x.blocks.length) return x; const bl = [...x.blocks]; [bl[i], bl[j]] = [bl[j], bl[i]]; return { ...x, blocks: bl }; });
  const dropOn = (target: string) => { if (!drag || drag === target) return; setT((x) => { const bl = [...x.blocks]; const from = bl.findIndex((b) => b.id === drag); const [it] = bl.splice(from, 1); bl.splice(bl.findIndex((b) => b.id === target), 0, it); return { ...x, blocks: bl }; }); setDrag(null); };
  const add = (type: BlockType) => { const b = NEW_BLOCK[type](); setT((x) => { const bl = [...x.blocks]; const fi = bl.findIndex((y) => y.type === "footer"); bl.splice(fi < 0 ? bl.length : fi, 0, b); return { ...x, blocks: bl }; }); setSel(b.id); };

  const html = useMemo(() => renderHtml(t, sample), [t, sample]);
  const inner = useMemo(() => { const m = html.match(/<table role="presentation" width="600"[\s\S]*<\/table><\/td><\/tr><\/table>/); return m ? m[0].replace(/<\/td><\/tr><\/table>$/, "") : ""; }, [html]);
  const issues = useMemo(() => checkTemplate(t, kind), [t, kind]);
  const vars = variablesIn(t);
  const b = t.blocks.find((x) => x.id === sel);
  const copy = async (s: string) => { try { await navigator.clipboard.writeText(s); notify("Copied"); } catch { notify("Copy is not available here."); } };

  return (
    <div className="max-w-[1400px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[30px] font-extrabold">Template Studio</h1><SimBadge />
        <span className="flex-1" />
        <div className="tabs" role="tablist" aria-label="Starter template">{(Object.keys(STARTERS) as (keyof typeof STARTERS)[]).map((k) => <button key={k} role="tab" aria-selected={starter === k} className="tab" onClick={() => load(k)}>{STARTERS[k].t.name}</button>)}</div>
      </div>
      <p className="muted mt-1">Build emails from blocks. The output is real, email-client-safe HTML and plain text, checked before it can be used.</p>

      <div className="grid gap-4 mt-4 xl:grid-cols-[300px_minmax(0,1fr)_340px] lg:grid-cols-[300px_minmax(0,1fr)]">
        {/* blocks */}
        <section className="glass p-3 grid gap-3 content-start" aria-label="Blocks">
          <Field label="Subject" value={t.subject} onChange={(v) => setT({ ...t, subject: v })} />
          <Field label="Preview text" value={t.preheader} onChange={(v) => setT({ ...t, preheader: v })} />
          <div className="tabs" role="radiogroup" aria-label="Email type">{(["transactional", "marketing"] as const).map((k) => <button key={k} role="radio" aria-checked={kind === k} aria-selected={kind === k} className="tab" onClick={() => setKind(k)}>{k === "marketing" ? "Marketing" : "Transactional"}</button>)}</div>
          <ul className="list-none m-0 p-0 grid gap-1.5">
            {t.blocks.map((x, i) => (
              <li key={x.id} draggable onDragStart={() => setDrag(x.id)} onDragOver={(e) => e.preventDefault()} onDrop={() => dropOn(x.id)}
                className="flex items-center gap-1.5 p-2 rounded-[12px] border cursor-pointer" style={{ borderColor: sel === x.id ? "var(--accent-2)" : "var(--border)", background: sel === x.id ? "var(--surface-2)" : "var(--surface)", opacity: drag === x.id ? 0.5 : 1 }}
                onClick={() => setSel(x.id)}>
                <GripVertical size={14} className="faint shrink-0" aria-hidden="true" />
                <span className="flex-1 text-[14px] font-semibold truncate">{LABEL[x.type]}{issues.some((s) => s.blockId === x.id) && <CircleAlert size={13} className="inline ml-1.5 tone-danger" aria-label="Has a problem" />}</span>
                <button className="icon-btn" style={{ width: 28, height: 28 }} aria-label={`Move ${LABEL[x.type]} up`} disabled={i === 0} onClick={(e) => { e.stopPropagation(); move(x.id, -1); }}><ArrowUp size={13} /></button>
                <button className="icon-btn" style={{ width: 28, height: 28 }} aria-label={`Move ${LABEL[x.type]} down`} disabled={i === t.blocks.length - 1} onClick={(e) => { e.stopPropagation(); move(x.id, 1); }}><ArrowDown size={13} /></button>
                <button className="icon-btn" style={{ width: 28, height: 28 }} aria-label={`Delete ${LABEL[x.type]}`} onClick={(e) => { e.stopPropagation(); setT({ ...t, blocks: t.blocks.filter((y) => y.id !== x.id) }); if (sel === x.id) setSel(null); }}><Trash2 size={13} /></button>
              </li>
            ))}
          </ul>
          <details className="glass p-2" style={{ borderRadius: 14 }}>
            <summary className="cursor-pointer font-semibold text-[14px] flex items-center gap-2 px-1"><Plus size={15} /> Add a block</summary>
            <div className="grid grid-cols-2 gap-1.5 mt-2">{(Object.keys(NEW_BLOCK) as BlockType[]).map((k) => <button key={k} className="btn btn-sm justify-start" onClick={() => add(k)}>{LABEL[k]}</button>)}</div>
          </details>
        </section>

        {/* preview */}
        <section className="glass p-4 grid gap-3 content-start min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="tabs" role="tablist" aria-label="Preview mode">
              {([["desktop", Monitor, "Desktop"], ["mobile", Smartphone, "Mobile"], ["dark", Moon, "Dark"], ["html", Code2, "HTML"], ["text", Type, "Plain text"]] as const).map(([v, I, l]) => <button key={v} role="tab" aria-selected={view === v} className="tab flex items-center gap-1.5" onClick={() => setView(v)}><I size={14} />{l}</button>)}
            </div>
          </div>
          <div className="text-[13px] muted truncate">Subject: <b className="text-[var(--ink)]">{t.subject.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => sample[k] ?? `{{${k}}}`)}</b></div>
          {view === "html" || view === "text" ? (
            <div className="relative">
              <pre className="mono m-0 p-4 rounded-[14px] overflow-auto max-h-[560px] text-[12px] leading-relaxed whitespace-pre-wrap break-all" style={{ background: "color-mix(in srgb, var(--surface-solid) 80%, black)", border: "1px solid var(--border)" }}>{view === "html" ? html : renderText(t, sample)}</pre>
              <button className="btn btn-sm absolute top-2 right-2" onClick={() => copy(view === "html" ? html : renderText(t, sample))}><Copy size={13} /> Copy</button>
            </div>
          ) : (
            <div className="rounded-[16px] p-4 overflow-auto" style={{ background: view === "dark" ? "#0d0d0d" : "#eef1f7", maxHeight: 620 }}>
              <div className="mx-auto transition-all" style={{ width: view === "mobile" ? 360 : "100%", maxWidth: 600, filter: view === "dark" ? "invert(0.88) hue-rotate(180deg)" : undefined }}
                dangerouslySetInnerHTML={{ __html: inner }} />
            </div>
          )}
          {view === "dark" && <p className="text-[12px] faint m-0">Approximates how Gmail and Outlook automatically darken emails. Real client screenshots come with the rendering lab in a later phase.</p>}
        </section>

        {/* inspector + checks */}
        <section className="grid gap-4 content-start lg:col-span-2 xl:col-span-1">
          <div className="glass p-4 grid gap-3">
            <b>{b ? `Edit ${LABEL[b.type]}` : "Select a block to edit it"}</b>
            {b?.type === "header" && <><Field label="Brand name" value={b.brand} onChange={(v) => update(b.id, { brand: v })} /><Field label="Colour" value={b.color} onChange={(v) => update(b.id, { color: v })} /></>}
            {b?.type === "heading" && <Field label="Text" value={b.text} onChange={(v) => update(b.id, { text: v })} />}
            {b?.type === "text" && <Field label="Text" multiline value={b.text} onChange={(v) => update(b.id, { text: v })} />}
            {b?.type === "button" && <><Field label="Label" value={b.label} onChange={(v) => update(b.id, { label: v })} /><Field label="Link" value={b.url} onChange={(v) => update(b.id, { url: v })} /></>}
            {b?.type === "image" && <><Field label="Description for screen readers (alt text)" value={b.alt} onChange={(v) => update(b.id, { alt: v })} /><Field label="Caption" value={b.caption} onChange={(v) => update(b.id, { caption: v })} /></>}
            {b?.type === "footer" && <><Field label="Text" multiline value={b.text} onChange={(v) => update(b.id, { text: v })} /><label className="flex items-center gap-2 text-[14px] cursor-pointer"><input type="checkbox" className="w-5 h-5 accent-[var(--accent)]" checked={b.unsubscribe} onChange={(e) => update(b.id, { unsubscribe: e.target.checked })} /> Unsubscribe link</label></>}
            {b?.type === "survey" && <><Field label="Survey title" value={b.title} onChange={(v) => update(b.id, { title: v })} /><Field label="Reward" value={b.reward} onChange={(v) => update(b.id, { reward: v })} /><Field label="Link" value={b.url} onChange={(v) => update(b.id, { url: v })} /></>}
            {(b?.type === "otp" || b?.type === "invoice") && <p className="text-[13px] muted m-0">Filled from your application's data: {b.type === "otp" ? "{{code}}" : "{{invoice_number}}, {{amount}}, {{due_date}}"}.</p>}
          </div>

          <div className="glass p-4 grid gap-2">
            <b>Sample data</b>
            {vars.filter((v) => !v.endsWith("_url") || v === "survey_url" || v === "pay_url").map((v) => (
              <div key={v} className="flex items-center gap-2"><code className="mono text-[12px] w-[112px] shrink-0 truncate">{v}</code><input className="input" style={{ minHeight: 36, padding: "6px 10px", fontSize: 14 }} aria-label={`Sample value for ${v}`} value={sample[v] ?? ""} onChange={(e) => setSample({ ...sample, [v]: e.target.value })} /></div>
            ))}
          </div>

          <div className="glass p-4 grid gap-2">
            <b>Checks</b>
            {issues.length === 0 && <div className="flex gap-2 text-[14px] tone-ok"><Check size={16} /> Ready to use.</div>}
            {issues.map((s, i) => (
              <button key={i} className="flex gap-2 text-left text-[14px] bg-transparent border-0 p-0 cursor-pointer" onClick={() => s.blockId && setSel(s.blockId)}>
                {s.level === "error" ? <CircleX size={16} className="tone-danger shrink-0 mt-0.5" /> : <CircleAlert size={16} className="tone-warn shrink-0 mt-0.5" />}<span>{s.message}</span>
              </button>
            ))}
            <button className="btn btn-primary mt-2" disabled={issues.some((s) => s.level === "error")} onClick={() => notify("Prototype: saved as a new version on this page only. Approval workflows arrive in Phase 5.")}>Save and send for approval</button>
          </div>

          <div className="glass p-4 grid gap-2">
            <b className="flex items-center gap-2"><History size={15} /> Versions</b>
            {VERSIONS.map((v) => <div key={v.v} className="text-[13px] flex gap-2"><span className="chip">{v.v}</span><span className="flex-1 muted">{v.note} · {v.who}, {v.when}</span></div>)}
          </div>
        </section>
      </div>
    </div>
  );
}
