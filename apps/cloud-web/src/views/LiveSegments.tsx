"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Filter, Plus, Trash2, X } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, type ApiError } from "@/lib/api";

/** Segments: saved rules that pick people out of a list, with a live count before saving. */

export type Rule =
  | { type: "field"; field: "email" | "name" | "email_domain" | "timezone" | "attribute"; attribute?: string; op: Op; value?: string }
  | { type: "activity"; activity: "received" | "opened" | "clicked" | "bounced"; days: number; negate: boolean }
  | { type: "list"; listId: string; member: boolean }
  | { type: "added"; days: number; negate: boolean };
type Op = "is" | "is_not" | "contains" | "not_contains" | "starts_with" | "is_set" | "is_not_set" | "greater_than" | "less_than";
export interface Segment { id: string; name: string; match: "all" | "any"; rules: Rule[]; campaigns?: number; updated_at: string }
interface ListRef { id: string; name: string; subscribed: number }

const OPS: [Op, string][] = [["is", "is"], ["is_not", "is not"], ["contains", "contains"], ["not_contains", "doesn't contain"], ["starts_with", "starts with"],
  ["is_set", "has a value"], ["is_not_set", "is empty"], ["greater_than", "is more than"], ["less_than", "is less than"]];
const FIELDS: [string, string][] = [["email", "Email"], ["name", "Name"], ["email_domain", "Email domain"], ["timezone", "Time zone"]];
const fmt = (n: number) => n.toLocaleString("en-IN");

/** One rule in words, for lists and summaries. */
export function ruleText(r: Rule, lists: ListRef[] = []): string {
  if (r.type === "field") {
    const f = r.field === "attribute" ? (r.attribute ?? "field") : FIELDS.find((x) => x[0] === r.field)?.[1] ?? r.field;
    const op = OPS.find((o) => o[0] === r.op)?.[1] ?? r.op;
    return `${f} ${op}${r.op === "is_set" || r.op === "is_not_set" ? "" : ` “${r.value ?? ""}”`}`;
  }
  if (r.type === "activity") return `${r.negate ? "didn't " : ""}${r.negate ? { received: "receive", opened: "open", clicked: "click", bounced: "bounce" }[r.activity] : r.activity} an email in the last ${r.days} days`;
  if (r.type === "list") return `${r.member ? "is" : "isn't"} subscribed to “${lists.find((l) => l.id === r.listId)?.name ?? "a deleted list"}”`;
  return `${r.negate ? "joined more than" : "joined in the last"} ${r.days} days${r.negate ? " ago" : ""}`;
}

export function SegmentsTab({ canManage }: { canManage: boolean }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [rows, setRows] = useState<Segment[] | null>(null);
  const [lists, setLists] = useState<ListRef[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState<Segment | "new" | null>(null);
  const load = useCallback(async () => {
    try { setRows(await api<Segment[]>("GET", `/orgs/${orgId}/segments`)); setLists(await api<ListRef[]>("GET", `/orgs/${orgId}/lists`)); setErr(null); }
    catch (e) { setErr((e as ApiError).message); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  if (editing) return <SegmentEditor initial={editing === "new" ? null : editing} lists={lists} onDone={() => { setEditing(null); void load(); }} />;
  const remove = async (s: Segment) => {
    try { await api("DELETE", `/orgs/${orgId}/segments/${s.id}`); notify(`Segment “${s.name}” deleted.`); void load(); } catch (e) { setErr((e as ApiError).message); }
  };
  return (
    <div className="grid gap-3 mt-4">
      <p className="muted text-[14px] m-0 max-w-[760px]">A segment picks people out of a list by their details or what they did, like “country is India” or “opened an email in the last 30 days”. Choose one when you write a campaign; only the people who match get it.</p>
      {canManage && <div><button className="btn btn-primary" onClick={() => setEditing("new")}><Plus size={16} /> Create segment</button></div>}
      {err && <div role="alert" className="glass p-3 tone-danger text-[14px]">{err}</div>}
      {rows === null && !err && <div className="glass p-6 muted" role="status">Loading segments…</div>}
      {rows?.length === 0 && <div className="glass p-6 text-center"><b>No segments yet</b><p className="muted text-[14px] mt-1">Import contacts with extra columns (country, city, plan …) to segment by them.</p></div>}
      {rows?.map((s) => (
        <div key={s.id} className="glass lum-border p-4 grid gap-2 sm:grid-cols-[1fr_auto] items-center">
          <div className="min-w-0">
            <div className="flex items-center gap-2"><Filter size={16} aria-hidden="true" /><b className="break-words">{s.name}</b>{!!s.campaigns && <span className="chip">{s.campaigns} campaign{s.campaigns === 1 ? "" : "s"}</span>}</div>
            <div className="text-[13px] muted mt-1 break-words">{s.rules.length ? s.rules.map((r) => ruleText(r, lists)).join(s.match === "all" ? " and " : " or ") : "Everyone on the list"}</div>
          </div>
          {canManage && <div className="flex gap-2"><button className="btn btn-sm" onClick={() => setEditing(s)}>Edit</button>
            <button className="btn btn-sm" aria-label={`Delete segment ${s.name}`} onClick={() => void remove(s)}><Trash2 size={14} /></button></div>}
        </div>))}
    </div>
  );
}

function SegmentEditor({ initial, lists, onDone }: { initial: Segment | null; lists: ListRef[]; onDone: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [name, setName] = useState(initial?.name ?? "");
  const [match, setMatch] = useState<"all" | "any">(initial?.match ?? "all");
  const [rules, setRules] = useState<Rule[]>(initial?.rules ?? [{ type: "field", field: "attribute", attribute: "", op: "is", value: "" }]);
  const [fields, setFields] = useState<string[]>([]);
  const [listId, setListId] = useState(lists[0]?.id ?? "");
  const [preview, setPreview] = useState<{ listSubscribed: number; matching: number; examples: { email: string; name: string }[] } | null>(null);
  const [perr, setPerr] = useState<string | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  useEffect(() => { api<{ attributes: string[] }>("GET", `/orgs/${orgId}/segments/fields`).then((f) => setFields(f.attributes)).catch(() => undefined); }, [orgId]);
  // Live count against the chosen list, a moment after the last change.
  useEffect(() => {
    if (!listId) return;
    const t = setTimeout(() => {
      api("POST", `/orgs/${orgId}/segments/preview`, { listId, match, rules }).then((p) => { setPreview(p); setPerr(null); }).catch((e) => { setPreview(null); setPerr((e as ApiError).message); });
    }, 400);
    return () => clearTimeout(t);
  }, [orgId, listId, match, rules]);
  const upd = (i: number, r: Partial<Rule>) => setRules((x) => x.map((y, j) => (j === i ? ({ ...y, ...r } as Rule) : y)));
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      if (initial) await api("PATCH", `/orgs/${orgId}/segments/${initial.id}`, { name, match, rules }); else await api("POST", `/orgs/${orgId}/segments`, { name, match, rules });
      notify(`Segment “${name}” saved.`); onDone();
    } catch (x) { setErr(x as ApiError); }
  };
  return (
    <form className="grid lg:grid-cols-[1fr_340px] gap-4 mt-4" onSubmit={submit} noValidate>
      <div className="glass p-4 grid gap-3 content-start">
        <b className="text-[18px]">{initial ? "Edit segment" : "New segment"}</b>
        <div className="field grid gap-1"><label htmlFor="sg-name">Name</label><input id="sg-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. India, active in the last 90 days" />
          {err?.field("name") && <span className="text-[13px] tone-danger">{err.field("name")}</span>}</div>
        <div className="flex items-center gap-2 text-[14px]">People who match
          <label htmlFor="sg-match" className="sr-only">Match</label>
          <select id="sg-match" className="input" value={match} onChange={(e) => setMatch(e.target.value as "all" | "any")}><option value="all">all of these rules</option><option value="any">any of these rules</option></select></div>
        <datalist id="sg-fields">{fields.map((f) => <option key={f} value={f} />)}</datalist>
        {rules.map((r, i) => (
          <div key={i} className="rounded-[14px] p-3 flex gap-2 flex-wrap items-end" style={{ background: "var(--surface)" }}>
            <div className="field grid gap-1"><label htmlFor={`sg-t${i}`}>Rule {i + 1}</label>
              <select id={`sg-t${i}`} className="input" value={r.type} onChange={(e) => {
                const t = e.target.value as Rule["type"];
                setRules((x) => x.map((y, j) => (j !== i ? y : t === "field" ? { type: "field", field: "attribute", attribute: "", op: "is", value: "" } : t === "activity" ? { type: "activity", activity: "opened", days: 30, negate: false }
                  : t === "list" ? { type: "list", listId: lists[0]?.id ?? "", member: true } : { type: "added", days: 30, negate: false })));
              }}><option value="field">A detail</option><option value="activity">Email activity</option><option value="list">Another list</option><option value="added">When they joined</option></select></div>
            {r.type === "field" && <>
              <div className="field grid gap-1"><label htmlFor={`sg-f${i}`}>Detail</label>
                <select id={`sg-f${i}`} className="input" value={r.field} onChange={(e) => upd(i, { field: e.target.value as "email" })}>
                  <option value="attribute">A contact field…</option>{FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
              {r.field === "attribute" && <div className="field grid gap-1"><label htmlFor={`sg-a${i}`}>Field</label><input id={`sg-a${i}`} className="input w-[140px]" list="sg-fields" value={r.attribute ?? ""} onChange={(e) => upd(i, { attribute: e.target.value.toLowerCase() })} placeholder="country" /></div>}
              <div className="field grid gap-1"><label htmlFor={`sg-o${i}`}>Condition</label>
                <select id={`sg-o${i}`} className="input" value={r.op} onChange={(e) => upd(i, { op: e.target.value as Op })}>{OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
              {r.op !== "is_set" && r.op !== "is_not_set" && <div className="field grid gap-1"><label htmlFor={`sg-v${i}`}>Value</label><input id={`sg-v${i}`} className="input w-[160px]" value={r.value ?? ""} onChange={(e) => upd(i, { value: e.target.value })} /></div>}
            </>}
            {r.type === "activity" && <>
              <div className="field grid gap-1"><label htmlFor={`sg-n${i}`}>Did or didn't</label>
                <select id={`sg-n${i}`} className="input" value={r.negate ? "no" : "yes"} onChange={(e) => upd(i, { negate: e.target.value === "no" })}><option value="yes">did</option><option value="no">didn't</option></select></div>
              <div className="field grid gap-1"><label htmlFor={`sg-ac${i}`}>What</label>
                <select id={`sg-ac${i}`} className="input" value={r.activity} onChange={(e) => upd(i, { activity: e.target.value as "opened" })}>
                  <option value="opened">open an email</option><option value="clicked">click a link</option><option value="received">receive an email</option><option value="bounced">bounce</option></select></div>
              <div className="field grid gap-1"><label htmlFor={`sg-d${i}`}>In the last (days)</label><input id={`sg-d${i}`} className="input w-[100px]" type="number" min={1} max={730} value={r.days} onChange={(e) => upd(i, { days: Number(e.target.value) })} /></div>
            </>}
            {r.type === "list" && <>
              <div className="field grid gap-1"><label htmlFor={`sg-m${i}`}>Is or isn't</label>
                <select id={`sg-m${i}`} className="input" value={r.member ? "is" : "not"} onChange={(e) => upd(i, { member: e.target.value === "is" })}><option value="is">is subscribed to</option><option value="not">isn't subscribed to</option></select></div>
              <div className="field grid gap-1"><label htmlFor={`sg-l${i}`}>List</label>
                <select id={`sg-l${i}`} className="input" value={r.listId} onChange={(e) => upd(i, { listId: e.target.value })}>{lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
            </>}
            {r.type === "added" && <>
              <div className="field grid gap-1"><label htmlFor={`sg-ad${i}`}>Joined</label>
                <select id={`sg-ad${i}`} className="input" value={r.negate ? "before" : "within"} onChange={(e) => upd(i, { negate: e.target.value === "before" })}><option value="within">in the last</option><option value="before">more than … ago</option></select></div>
              <div className="field grid gap-1"><label htmlFor={`sg-dd${i}`}>Days</label><input id={`sg-dd${i}`} className="input w-[100px]" type="number" min={1} max={3650} value={r.days} onChange={(e) => upd(i, { days: Number(e.target.value) })} /></div>
            </>}
            <button type="button" className="icon-btn" aria-label={`Remove rule ${i + 1}`} onClick={() => setRules((x) => x.filter((_, j) => j !== i))}><X size={14} /></button>
          </div>))}
        {rules.length < 20 && <button type="button" className="btn btn-sm justify-self-start" onClick={() => setRules((x) => [...x, { type: "field", field: "attribute", attribute: "", op: "is", value: "" }])}><Plus size={14} /> Add a rule</button>}
        {err && !err.fields.length && <div role="alert" className="text-[14px] tone-danger">{err.message}</div>}
        <div className="flex gap-2"><button className="btn btn-primary" type="submit" disabled={!name.trim()}>Save segment</button><button type="button" className="btn" onClick={onDone}>Cancel</button></div>
      </div>
      <aside className="glass p-4 grid gap-2 content-start" aria-live="polite" aria-label="Who matches">
        <b>Who matches</b>
        <div className="field grid gap-1"><label htmlFor="sg-list">Try it on</label>
          <select id="sg-list" className="input" value={listId} onChange={(e) => setListId(e.target.value)}>{lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
        {!lists.length && <span className="muted text-[14px]">Create a contact list to see who matches.</span>}
        {perr && <span className="text-[13px] tone-warn">{perr}</span>}
        {preview && <>
          <div><span className="text-[28px] font-extrabold">{fmt(preview.matching)}</span> <span className="muted">of {fmt(preview.listSubscribed)} subscribed</span></div>
          {preview.examples.length > 0 && <ul className="text-[13px] muted grid gap-0.5 m-0 pl-4">{preview.examples.map((x) => <li key={x.email} className="break-all">{x.name ? `${x.name} · ` : ""}{x.email}</li>)}</ul>}
        </>}
      </aside>
    </form>
  );
}
