"use client";

import { useState, type DragEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, CircleStop, Clock, GitBranch, GripVertical, Mail, PenLine, X, Zap } from "lucide-react";

/**
 * Drag-and-drop workflow builder. Steps are dragged from the palette onto the flow (or between steps), reordered by
 * dragging their handle (or with the arrow buttons), and set up in the panel beside the flow. Checks branch: "yes" and
 * "no" each carry on, jump to a later step, stop, or finish. Branches are kept by step identity while editing, so
 * moving steps doesn't silently re-point them; a branch that ends up pointing backwards is flagged.
 */

export type Target = "next" | "stop" | "end" | number;
export type Step =
  | { type: "email"; subject: string; html: string; text?: string; to: string }
  | { type: "wait"; amount: number; unit: "minutes" | "hours" | "days" }
  | { type: "condition"; check: "subscribed" | "data_equals" | "field_equals" | "opened" | "clicked"; field?: string; value?: string; yes?: Target; no?: Target }
  | { type: "set_field"; field: string; value: string }
  | { type: "end" };
type UTarget = "next" | "stop" | "end" | { uid: string };
type UStep = { uid: string; step: Step; yes?: UTarget; no?: UTarget };

let seq = 0;
const uid = () => `s${Date.now().toString(36)}${(seq++).toString(36)}`;
export const blank: Record<Step["type"], () => Step> = {
  email: () => ({ type: "email", subject: "", html: "<p>Hi {{first_name}},</p>\n<p></p>", to: "contact" }),
  wait: () => ({ type: "wait", amount: 1, unit: "days" }),
  condition: () => ({ type: "condition", check: "opened", yes: "next", no: "next" }),
  set_field: () => ({ type: "set_field", field: "", value: "" }),
  end: () => ({ type: "end" }),
};
const PALETTE: { type: Step["type"]; label: string; icon: typeof Mail; hint: string }[] = [
  { type: "email", label: "Email", icon: Mail, hint: "Send an email to the person or your team" },
  { type: "wait", label: "Wait", icon: Clock, hint: "Pause for minutes, hours or days" },
  { type: "condition", label: "Check", icon: GitBranch, hint: "Branch on opens, clicks, fields or subscription" },
  { type: "set_field", label: "Set field", icon: PenLine, hint: "Write a value onto the contact" },
  { type: "end", label: "End", icon: CircleStop, hint: "Finish here" },
];
const ICON = Object.fromEntries(PALETTE.map((p) => [p.type, p.icon])) as Record<Step["type"], typeof Mail>;
const CHECK_TEXT: Record<string, string> = {
  opened: "opened an email from this workflow", clicked: "clicked a link in an email from this workflow", subscribed: "still subscribed to the list",
  data_equals: "event data field is", field_equals: "contact field is",
};

/** Saved steps → editor steps (index targets become step identities). */
export function toEditor(steps: Step[]): UStep[] {
  const ids = steps.map(() => uid());
  const t = (x: Target | undefined, d: UTarget): UTarget => (x === undefined ? d : typeof x === "number" ? (ids[x] ? { uid: ids[x] } : "end") : x);
  return steps.map((s, i) => (s.type === "condition" ? { uid: ids[i], step: s, yes: t(s.yes, "next"), no: t(s.no, "stop") } : { uid: ids[i], step: s }));
}
/** Editor steps → saved steps. Also returns branch problems by step number. */
export function fromEditor(us: UStep[]): { steps: Step[]; problems: Record<number, string> } {
  const problems: Record<number, string> = {};
  const steps = us.map((u, i) => {
    if (u.step.type !== "condition") return u.step;
    const t = (x: UTarget | undefined, which: string): Target => {
      if (!x || typeof x === "string") return x ?? "next";
      const j = us.findIndex((y) => y.uid === x.uid);
      if (j < 0) { problems[i] = `The “${which}” branch pointed at a step that was removed.`; return "end"; }
      if (j <= i) problems[i] = `The “${which}” branch now points back to step ${j + 1}. Branches can only go to a later step.`;
      return j;
    };
    return { ...u.step, yes: t(u.yes, "yes"), no: t(u.no, "no") };
  });
  return { steps, problems };
}

export function stepTitle(s: Step) {
  switch (s.type) {
    case "email": return `Email “${s.subject || "(no subject)"}”${s.to !== "contact" ? ` to ${s.to || "…"}` : ""}`;
    case "wait": return `Wait ${s.amount} ${s.amount === 1 ? s.unit.replace(/s$/, "") : s.unit}`;
    case "condition": return `If ${CHECK_TEXT[s.check]}${s.check === "data_equals" || s.check === "field_equals" ? ` ${s.field || "…"} = “${s.value ?? ""}”` : ""}`;
    case "set_field": return `Set ${s.field || "…"} to “${s.value}”`;
    case "end": return "End";
  }
}

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return <div className="field grid gap-1"><label htmlFor={id}>{label}</label>{children}{hint && !error && <span className="text-[12px] faint">{hint}</span>}{error && <span className="text-[13px] tone-danger">{error}</span>}</div>;
}

export function Builder({ steps, setSteps, triggerText, triggerType, error, stats }: {
  steps: UStep[]; setSteps: (f: (s: UStep[]) => UStep[]) => void; triggerText: string; triggerType: "list_joined" | "event"; error: (k: string) => string | undefined;
  stats?: Record<string, number>;
}) {
  const [sel, setSel] = useState<string | null>(steps[0]?.uid ?? null);
  const [drag, setDrag] = useState<{ kind: "new"; type: Step["type"] } | { kind: "move"; uid: string } | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const { problems } = fromEditor(steps);

  const insert = (at: number, type: Step["type"]) => {
    const u: UStep = { uid: uid(), step: blank[type]() };
    if (type === "condition") { u.yes = "next"; u.no = "next"; }
    setSteps((x) => [...x.slice(0, at), u, ...x.slice(at)]); setSel(u.uid);
  };
  const moveTo = (id: string, at: number) => setSteps((x) => {
    const from = x.findIndex((y) => y.uid === id); if (from < 0) return x;
    const y = [...x]; const [it] = y.splice(from, 1); y.splice(at > from ? at - 1 : at, 0, it); return y;
  });
  const drop = (at: number) => (e: DragEvent) => {
    e.preventDefault(); setOver(null);
    if (drag?.kind === "new") insert(at, drag.type); else if (drag?.kind === "move") moveTo(drag.uid, at);
    setDrag(null);
  };
  const put = (id: string, f: (u: UStep) => UStep) => setSteps((x) => x.map((y) => (y.uid === id ? f(y) : y)));
  const selected = steps.find((s) => s.uid === sel) ?? null;
  const selIdx = selected ? steps.indexOf(selected) : -1;

  const Zone = ({ at }: { at: number }) => (
    <li aria-hidden="true" className="h-6 grid place-items-center" onDragOver={(e) => { e.preventDefault(); setOver(at); }} onDragLeave={() => setOver(null)} onDrop={drop(at)}>
      <div className="w-full rounded-full transition-all" style={{ height: over === at ? 18 : 2, background: over === at ? "var(--accent-2)" : drag ? "var(--border)" : "transparent", opacity: over === at ? 0.5 : 1 }} />
    </li>);
  const targetText = (t: UTarget | undefined) => !t || t === "next" ? "carry on" : t === "stop" ? "stop" : t === "end" ? "finish" : `go to step ${steps.findIndex((y) => y.uid === t.uid) + 1}`;

  return (
    <div className="grid lg:grid-cols-[180px_minmax(0,1fr)_minmax(0,400px)] gap-4 items-start">
      <aside className="glass p-3 grid gap-2 lg:sticky lg:top-4" aria-label="Steps you can add">
        <b className="text-[14px]">Add a step</b>
        <span className="text-[12px] faint">Drag onto the flow, or click to add at the end.</span>
        {PALETTE.map((p) => (
          <button key={p.type} type="button" draggable className="btn btn-sm justify-start cursor-grab" title={p.hint}
            onDragStart={(e) => { e.dataTransfer.effectAllowed = "copy"; e.dataTransfer.setData("text/plain", p.type); setDrag({ kind: "new", type: p.type }); }} onDragEnd={() => { setDrag(null); setOver(null); }}
            onClick={() => insert(steps.length, p.type)} aria-label={`Add ${p.label} step`}><p.icon size={14} /> {p.label}</button>))}
      </aside>

      <ol className="list-none m-0 p-0 grid" aria-label="Workflow">
        <li className="glass p-3 flex items-center gap-2 text-[14px]" style={{ borderColor: "var(--accent-2)" }}><Zap size={16} aria-hidden="true" /> <b>Starts:</b> {triggerText}</li>
        <Zone at={0} />
        {steps.map((u, i) => {
          const I = ICON[u.step.type]; const s = u.step;
          return [
            <li key={u.uid} aria-label={`Step ${i + 1}: ${stepTitle(s)}`}
              className="glass p-3 grid gap-1 cursor-pointer" onClick={() => setSel(u.uid)}
              style={{ borderColor: sel === u.uid ? "var(--accent-2)" : problems[i] || error(`steps.${i}`) ? "var(--coral, #FF7185)" : undefined, opacity: drag?.kind === "move" && drag.uid === u.uid ? 0.4 : 1 }}
              onDragOver={(e) => e.preventDefault()} onDrop={drop(i + 1)}>
              <div className="flex items-center gap-2">
                <span draggable className="cursor-grab faint" aria-hidden="true" onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", u.uid); setDrag({ kind: "move", uid: u.uid }); }} onDragEnd={() => { setDrag(null); setOver(null); }}><GripVertical size={16} /></span>
                <span className="chip">{i + 1}</span><I size={16} aria-hidden="true" />
                <span className="flex-1 min-w-0 break-words text-[14px]">{stepTitle(s)}</span>
                {stats && <span className="text-[12px] faint whitespace-nowrap">{(stats[i] ?? 0).toLocaleString("en-IN")} reached</span>}
                <button type="button" className="icon-btn" aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={(e) => { e.stopPropagation(); moveTo(u.uid, i - 1); }}><ArrowUp size={14} /></button>
                <button type="button" className="icon-btn" aria-label={`Move step ${i + 1} down`} disabled={i === steps.length - 1} onClick={(e) => { e.stopPropagation(); moveTo(u.uid, i + 2); }}><ArrowDown size={14} /></button>
                <button type="button" className="icon-btn" aria-label={`Remove step ${i + 1}`} onClick={(e) => { e.stopPropagation(); setSteps((x) => x.filter((y) => y.uid !== u.uid)); }}><X size={14} /></button>
              </div>
              {s.type === "condition" && <div className="flex gap-2 flex-wrap text-[12px] pl-7">
                <span className="chip tone-ok">Yes → {targetText(u.yes)}</span><span className="chip tone-warn">No → {targetText(u.no)}</span></div>}
              {(problems[i] || error(`steps.${i}`)) && <span className="text-[13px] tone-danger pl-7">{problems[i] ?? error(`steps.${i}`)}</span>}
            </li>,
            <Zone key={`z${u.uid}`} at={i + 1} />,
          ];
        })}
        <li className="text-center text-[13px] faint p-2">{steps.length ? "Finished" : "Drag a step here to begin"}</li>
      </ol>

      <section className="glass p-4 grid gap-3 content-start lg:sticky lg:top-4" aria-label="Step settings">
        {!selected ? <span className="muted text-[14px]">Choose a step to set it up.</span> : (() => {
          const s = selected.step, i = selIdx, id = selected.uid;
          const set = (p: Partial<Step>) => put(id, (u) => ({ ...u, step: { ...u.step, ...p } as Step }));
          const later = steps.slice(i + 1).map((y, k) => ({ uid: y.uid, n: i + k + 2, title: stepTitle(y.step) }));
          const TargetSelect = ({ which }: { which: "yes" | "no" }) => {
            const v = selected[which]; const val = !v ? "next" : typeof v === "string" ? v : v.uid;
            return (<Field id={`wf-${which}`} label={which === "yes" ? "If yes" : "If no"} error={error(`steps.${i}.${which}`)}>
              <select id={`wf-${which}`} className="input" value={val} onChange={(e) => { const x = e.target.value; put(id, (u) => ({ ...u, [which]: x === "next" || x === "stop" || x === "end" ? x : { uid: x } })); }}>
                <option value="next">Carry on to the next step</option>
                {later.slice(1).map((l) => <option key={l.uid} value={l.uid}>Go to step {l.n}: {l.title.slice(0, 50)}</option>)}
                <option value="end">Finish (counts as completed)</option><option value="stop">Stop (counts as stopped)</option>
                {typeof v === "object" && !later.some((l) => l.uid === v.uid) && <option value={v.uid}>(an earlier step — choose again)</option>}
              </select></Field>);
          };
          return <>
            <b>Step {i + 1}: {PALETTE.find((p) => p.type === s.type)?.label}</b>
            {s.type === "email" && <>
              <Field id="wf-to" label="To"><select id="wf-to" className="input" value={s.to === "contact" ? "contact" : "team"} onChange={(e) => set({ to: e.target.value === "contact" ? "contact" : "" })}>
                <option value="contact">The person</option><option value="team">Someone on my team</option></select></Field>
              {s.to !== "contact" && <Field id="wf-addr" label="Team address" error={error(`steps.${i}.to`)}><input id="wf-addr" className="input" type="email" value={s.to} onChange={(e) => set({ to: e.target.value })} /></Field>}
              <Field id="wf-subject" label="Subject" error={error(`steps.${i}.subject`)}><input id="wf-subject" className="input" value={s.subject} onChange={(e) => set({ subject: e.target.value })} /></Field>
              <Field id="wf-html" label="Email (HTML)" hint={`Placeholders: {{first_name}}, {{name}}, {{email}}, contact fields like {{field_country}}${triggerType === "event" ? ", and data your app sends, like {{panel_id}}" : ""}. Emails to the person get an unsubscribe link.`} error={error(`steps.${i}.html`)}>
                <textarea id="wf-html" className="input mono text-[13px] min-h-[180px]" value={s.html} onChange={(e) => set({ html: e.target.value })} spellCheck={false} /></Field>
            </>}
            {s.type === "wait" && <div className="flex gap-2 items-end">
              <Field id="wf-amount" label="Wait for"><input id="wf-amount" className="input w-[100px]" type="number" min={1} max={365} value={s.amount} onChange={(e) => set({ amount: Math.max(1, Number(e.target.value) || 1) })} /></Field>
              <label htmlFor="wf-unit" className="sr-only">Unit</label>
              <select id="wf-unit" className="input" value={s.unit} onChange={(e) => set({ unit: e.target.value as "days" })}><option value="minutes">minutes</option><option value="hours">hours</option><option value="days">days</option></select></div>}
            {s.type === "condition" && <>
              <Field id="wf-check" label="Check whether they…" error={error(`steps.${i}.check`)}><select id="wf-check" className="input" value={s.check} onChange={(e) => set({ check: e.target.value as "opened" })}>
                <option value="opened">opened an email from this workflow</option><option value="clicked">clicked a link in one</option>
                {triggerType === "list_joined" && <option value="subscribed">are still subscribed to the list</option>}
                <option value="field_equals">have a contact field value</option>{triggerType === "event" && <option value="data_equals">sent event data with a value</option>}</select></Field>
              {(s.check === "field_equals" || s.check === "data_equals") && <div className="grid grid-cols-2 gap-2">
                <Field id="wf-field" label={s.check === "field_equals" ? "Contact field" : "Data field"} error={error(`steps.${i}.field`)}><input id="wf-field" className="input mono" value={s.field ?? ""} onChange={(e) => set({ field: e.target.value })} placeholder="country" /></Field>
                <Field id="wf-value" label="Is"><input id="wf-value" className="input" value={s.value ?? ""} onChange={(e) => set({ value: e.target.value })} placeholder="India" /></Field></div>}
              {(s.check === "opened" || s.check === "clicked") && <span className="text-[12px] faint">Put a wait before this check so people have time to read the email.</span>}
              <TargetSelect which="yes" /><TargetSelect which="no" />
              {problems[i] && <span className="text-[13px] tone-danger">{problems[i]}</span>}
            </>}
            {s.type === "set_field" && <div className="grid grid-cols-2 gap-2">
              <Field id="wf-sf" label="Contact field" error={error(`steps.${i}.field`)}><input id="wf-sf" className="input mono" value={s.field} onChange={(e) => set({ field: e.target.value.toLowerCase() })} placeholder="stage" /></Field>
              <Field id="wf-sv" label="Value"><input id="wf-sv" className="input" value={s.value} onChange={(e) => set({ value: e.target.value })} placeholder="welcomed" /></Field></div>}
            {s.type === "end" && <span className="text-[14px] muted">People who reach this step finish the workflow. Use it to end a branch.</span>}
          </>;
        })()}
      </section>
    </div>
  );
}
