"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Bot, Check, LayoutGrid, LayoutTemplate, Search, Star, Store, Upload, Workflow, X } from "lucide-react";
import { renderHtml, type Template } from "@sampmail/email-builder";
import { api, ApiError, can } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useStore, type Route } from "@/lib/store";

type Kind = "design" | "automation" | "ai_app" | "blueprint";
interface Item { id: string; kind: Kind; title: string; summary: string; category: string; payload: Record<string, any>; publisher: string; builtIn: boolean; installs: number; rating: number | null; reviews: number }
interface Detail extends Item { reviewList: { rating: number; body: string; by: string; org: string; created_at: string }[] }
interface Mine { id: string; kind: string; title: string; status: string; rejectReason: string | null; installs: number; rating: number | null }
const KINDS: Record<Kind, { label: string; icon: typeof Bot; c: [string, string] }> = {
  blueprint: { label: "Blueprint", icon: LayoutGrid, c: ["#E7C58B", "#FF7185"] }, design: { label: "Email design", icon: LayoutTemplate, c: ["#315CF5", "#00CFE8"] },
  automation: { label: "Automation", icon: Workflow, c: ["#875CFF", "#315CF5"] }, ai_app: { label: "AI app", icon: Bot, c: ["#00CFA6", "#00CFE8"] },
};
const NEEDS: Record<Kind, string> = { design: "templates.manage", automation: "automation.manage", ai_app: "ai.use", blueprint: "org.settings" };
const arr = <T,>(x: unknown): T[] => (Array.isArray(x) ? x : Array.isArray((x as { items?: T[] })?.items) ? (x as { items: T[] }).items : []);
const STEP = (s: any) => s.type === "email" ? `Email: “${s.subject}”` : s.type === "wait" ? `Wait ${s.amount} ${s.unit}` : s.type === "condition" ? `If ${s.check === "opened" ? "they opened" : s.check === "clicked" ? "they clicked" : s.check}…` : s.type === "set_field" ? `Set ${s.field} to “${s.value}”` : "End";

function Stars({ value }: { value: number | null }) {
  if (value == null) return <span className="muted text-[12px]">No reviews yet</span>;
  return <span className="inline-flex items-center gap-0.5 text-[12px]" aria-label={`${value} out of 5`}>{[1, 2, 3, 4, 5].map((i) => <Star key={i} size={12} fill={i <= Math.round(value) ? "#E7C58B" : "none"} color="#E7C58B" />)} <span className="ml-1">{value}</span></span>;
}

function Preview({ item }: { item: Item }) {
  const p = item.payload;
  if (item.kind === "design") {
    const html = renderHtml(p.doc as Template, p.sample ?? {});
    return <iframe title={`Preview of ${item.title}`} sandbox="" srcDoc={html} className="w-full h-[420px] rounded-[12px] bg-white" />;
  }
  if (item.kind === "automation") return (
    <div className="grid gap-1.5 text-[14px]"><div className="muted text-[13px]">Starts {p.trigger === "list_joined" ? "when someone joins a list you choose" : <>when your application sends the event <code>{p.event}</code></>}</div>
      <ol className="m-0 pl-5 grid gap-1">{(p.steps as any[]).map((s, i) => <li key={i}>{STEP(s)}</li>)}</ol></div>);
  if (item.kind === "ai_app") return (
    <div className="grid gap-1.5 text-[14px]"><div><strong>You give it:</strong> {(p.inputs as any[]).map((i) => i.label).join(", ")}</div>
      <div><strong>It returns:</strong> {p.output.type === "text" ? "text" : (p.output.fields as any[]).map((f) => f.label).join(", ")}</div>
      <div className="muted text-[13px]">Runs on your organisation&rsquo;s own AI models; nothing goes to an outside AI service.</div></div>);
  return <div className="text-[14px]">Sets up {p.mailboxes} mailboxes, {p.inboxes} shared inbox{p.inboxes === 1 ? "" : "es"}, {p.modules} sending applications and {p.lists} contact lists, as a plan you check before anything happens.</div>;
}

function Install({ item, onDone }: { item: Detail; onDone: () => void }) {
  const { orgId, org } = useSession();
  const { go, notify } = useStore();
  const [modules, setModules] = useState<{ id: string; name: string }[]>([]); const [lists, setLists] = useState<{ id: string; name: string }[]>([]);
  const [moduleId, setModuleId] = useState(""); const [listId, setListId] = useState(""); const [domain, setDomain] = useState(""); const [name, setName] = useState(item.title);
  const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [review, setReview] = useState(5); const [text, setText] = useState("");
  useEffect(() => {
    if (item.kind !== "automation" || !orgId) return;
    api("GET", `/orgs/${orgId}/modules`).then((m) => { const a = arr<{ id: string; name: string }>(m); setModules(a); if (a[0]) setModuleId(a[0].id); }).catch(() => null);
    api("GET", `/orgs/${orgId}/lists`).then((l) => { const a = arr<{ id: string; name: string }>(l); setLists(a); if (a[0]) setListId(a[0].id); }).catch(() => null);
  }, [item, orgId]);
  const allowed = can(org, NEEDS[item.kind]);
  const install = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<{ route: string; note: string | null }>("POST", `/orgs/${orgId}/marketplace/${item.id}/install`, { name: item.kind === "blueprint" ? undefined : name, moduleId: moduleId || undefined, listId: item.payload.trigger === "list_joined" ? listId || undefined : undefined, domain: domain || undefined });
      notify(r.note ?? `“${item.title}” added.`); onDone(); go(r.route as Route);
    } catch (x) { setErr((x as ApiError).message); } finally { setBusy(false); }
  };
  const sendReview = async () => { try { await api("POST", `/orgs/${orgId}/marketplace/${item.id}/review`, { rating: review, body: text }); notify("Thanks for the review."); onDone(); } catch (x) { setErr((x as ApiError).message); } };
  if (!allowed) return <p className="tone-warn text-[14px] m-0">Your role can&rsquo;t add {KINDS[item.kind].label.toLowerCase()}s. Ask an owner or admin.</p>;
  return (
    <div className="grid gap-3">
      <form className="grid gap-2" onSubmit={install} aria-label="Install">
        {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
        {item.kind !== "blueprint" && <div className="field"><label htmlFor="mk-name">Name in your organisation</label><input id="mk-name" className="input" value={name} onChange={(e) => setName(e.target.value)} /></div>}
        {item.kind === "automation" && <div className="field"><label htmlFor="mk-mod">Sends from</label><select id="mk-mod" className="input" value={moduleId} onChange={(e) => setModuleId(e.target.value)}>{modules.length === 0 && <option value="">Create a sending application first</option>}{modules.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></div>}
        {item.kind === "automation" && item.payload.trigger === "list_joined" && <div className="field"><label htmlFor="mk-list">Starts when someone joins</label><select id="mk-list" className="input" value={listId} onChange={(e) => setListId(e.target.value)}>{lists.length === 0 && <option value="">Create a contact list first</option>}{lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>}
        {item.kind === "blueprint" && <div className="field"><label htmlFor="mk-domain">Your domain (optional)</label><input id="mk-domain" className="input" placeholder="yourcompany.com" value={domain} onChange={(e) => setDomain(e.target.value)} /></div>}
        <button className="btn btn-primary justify-self-start" type="submit" disabled={busy}><Check size={16} /> {busy ? "Adding…" : item.kind === "blueprint" ? "Make a plan from it" : "Add to my organisation"}</button>
        {item.kind === "automation" && <span className="text-[12px] muted">It arrives as a draft. Nothing is sent until you switch it on.</span>}
      </form>
      <details className="text-[14px]"><summary className="cursor-pointer">Review it</summary>
        <div className="flex gap-2 items-center mt-2 flex-wrap"><select aria-label="Rating" className="input max-w-[90px]" value={review} onChange={(e) => setReview(Number(e.target.value))}>{[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n} ★</option>)}</select>
          <input className="input flex-1 min-w-[200px]" aria-label="Your review" placeholder="What worked for you?" value={text} onChange={(e) => setText(e.target.value)} /><button type="button" className="btn btn-sm" onClick={() => void sendReview()}>Post review</button></div></details>
    </div>);
}

function Publish({ onDone }: { onDone: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [kind, setKind] = useState<"design" | "automation" | "ai_app">("design");
  const [sources, setSources] = useState<{ id: string; name: string }[]>([]); const [sourceId, setSourceId] = useState("");
  const [title, setTitle] = useState(""); const [summary, setSummary] = useState(""); const [category, setCategory] = useState("Other");
  const [mine, setMine] = useState<Mine[]>([]); const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<Mine[]>("GET", `/orgs/${orgId}/marketplace/listings`).then(setMine).catch(() => null), [orgId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const path = kind === "design" ? "designs" : kind === "automation" ? "automations" : "ai/apps";
    api("GET", `/orgs/${orgId}/${path}`).then((x) => { const a = arr<{ id: string; name: string }>(x); setSources(a); setSourceId(a[0]?.id ?? ""); }).catch(() => setSources([]));
  }, [kind, orgId]);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { const r = await api<{ message: string }>("POST", `/orgs/${orgId}/marketplace/publish`, { kind, sourceId, title, summary, category }); notify(r.message); setTitle(""); setSummary(""); void load(); onDone(); }
    catch (x) { setErr((x as ApiError).message); }
  };
  return (
    <div className="grid md:grid-cols-2 gap-3 mt-4">
      <form className="glass p-5 grid gap-3 content-start" onSubmit={submit} aria-label="Publish">
        <h2 className="text-[18px] font-bold m-0">Share something you made</h2>
        <p className="muted text-[13px] m-0">Other organisations get a copy. Lists, sending applications, knowledge bases and your own addresses are never included. SampMail&rsquo;s team reviews each listing first.</p>
        {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
        <div className="flex gap-2">{(["design", "automation", "ai_app"] as const).map((k) => <button key={k} type="button" className={`btn btn-sm ${kind === k ? "btn-primary" : ""}`} onClick={() => setKind(k)}>{KINDS[k].label}</button>)}</div>
        <div className="field"><label htmlFor="pub-src">Which one</label><select id="pub-src" className="input" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>{sources.length === 0 && <option value="">None yet</option>}{sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
        <div className="field"><label htmlFor="pub-title">Title</label><input id="pub-title" className="input" value={title} onChange={(e) => setTitle(e.target.value)} required /></div>
        <div className="field"><label htmlFor="pub-summary">What it does</label><input id="pub-summary" className="input" value={summary} onChange={(e) => setSummary(e.target.value)} required /></div>
        <div className="field"><label htmlFor="pub-cat">Category</label><select id="pub-cat" className="input" value={category} onChange={(e) => setCategory(e.target.value)}>{["Onboarding", "Newsletters", "Transactional", "Market research", "Ecommerce", "Retention", "Healthcare", "Education", "Finance", "Recruitment", "AI apps", "Other"].map((c) => <option key={c}>{c}</option>)}</select></div>
        <button className="btn btn-primary justify-self-start" type="submit" disabled={!sourceId}><Upload size={16} /> Send for review</button>
      </form>
      <section className="glass p-5 content-start grid gap-2" aria-label="Your listings">
        <h2 className="text-[18px] font-bold m-0">Your listings</h2>
        {mine.length === 0 ? <p className="muted m-0">Nothing shared yet.</p> : mine.map((m) => (
          <div key={m.id} className="flex gap-2 items-center flex-wrap text-[14px] border-t border-white/10 pt-2"><span className="flex-1 min-w-[160px]">{m.title}</span>
            <span className={`chip text-[12px] ${m.status === "approved" ? "tone-ok" : m.status === "rejected" ? "tone-danger" : "tone-info"}`}>{m.status === "pending" ? "In review" : m.status}</span>
            <span className="muted text-[12px]">{m.installs} install{m.installs === 1 ? "" : "s"}</span>
            {m.rejectReason && <div className="w-full text-[12px] tone-danger">{m.rejectReason}</div>}</div>))}
      </section>
    </div>);
}

function ReviewQueue() {
  const { notify } = useStore();
  const [q, setQ] = useState<any[] | null>(null);
  const load = useCallback(() => api<any[]>("GET", "/platform/marketplace").then(setQ).catch(() => setQ(null)), []);
  useEffect(() => { void load(); }, [load]);
  if (!q || q.length === 0) return null;
  const decide = async (id: string, approve: boolean) => {
    const reason = approve ? null : window.prompt("Why? The publisher sees this.");
    if (!approve && !reason) return;
    try { await api("POST", `/platform/marketplace/${id}/decision`, approve ? { approve } : { approve, reason }); notify(approve ? "Approved." : "Rejected."); void load(); } catch (x) { notify((x as ApiError).message); }
  };
  return (
    <section className="glass p-5 mt-4" aria-label="Waiting for review" style={{ borderColor: "#E7C58B88" }}>
      <h2 className="text-[18px] font-bold m-0">Waiting for review (platform team)</h2>
      {q.map((l) => <div key={l.id} className="flex gap-2 items-center flex-wrap border-t border-white/10 pt-2 mt-2 text-[14px]"><span className="flex-1"><strong>{l.title}</strong> · {KINDS[l.kind as Kind].label} by {l.publisher_name}<div className="muted text-[13px]">{l.summary}</div></span>
        <button className="btn btn-sm btn-primary" onClick={() => void decide(l.id, true)}><Check size={14} /> Approve</button><button className="btn btn-sm" onClick={() => void decide(l.id, false)}><X size={14} /> Reject</button></div>)}
    </section>);
}

/** The marketplace: ready-made blueprints, email designs, automations and AI apps, from SampMail and other organisations. */
export function Marketplace() {
  const [tab, setTab] = useState<"browse" | "publish">("browse");
  const [items, setItems] = useState<Item[] | null>(null); const [kind, setKind] = useState<Kind | "">(""); const [q, setQ] = useState("");
  const [open, setOpen] = useState<Detail | null>(null); const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<{ items: Item[] }>("GET", `/marketplace${kind ? `?kind=${kind}` : ""}`).then((r) => setItems(r.items)).catch((e: ApiError) => setErr(e.message)), [kind]);
  useEffect(() => { void load(); }, [load]);
  const shown = useMemo(() => (items ?? []).filter((i) => !q.trim() || `${i.title} ${i.summary} ${i.category}`.toLowerCase().includes(q.trim().toLowerCase())), [items, q]);
  const show = async (i: Item) => { try { setOpen(await api<Detail>("GET", `/marketplace/${i.id}`)); } catch (e) { setErr((e as ApiError).message); } };
  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><Store size={26} className="tone-info" aria-hidden="true" /><h1 className="text-[32px] font-extrabold m-0">Marketplace</h1></div>
      <p className="muted mt-1 max-w-[820px]">Ready-made blueprints, email designs, automations and AI apps. Adding one makes your own copy to change as you like; automations arrive switched off.</p>
      <div className="tabs mt-4" role="tablist" aria-label="Marketplace">
        <button role="tab" aria-selected={tab === "browse"} className="tab" onClick={() => setTab("browse")}>Browse</button>
        <button role="tab" aria-selected={tab === "publish"} className="tab" onClick={() => setTab("publish")}>Share yours</button>
      </div>
      {err && <div role="alert" className="glass p-3 mt-3 tone-danger">{err}</div>}
      <ReviewQueue />
      {tab === "publish" ? <Publish onDone={() => void load()} /> : (<>
        <div className="flex gap-2 flex-wrap items-center mt-4">
          <label className="relative flex-1 min-w-[220px]"><Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 muted" aria-hidden="true" /><input className="input pl-9" aria-label="Search the marketplace" placeholder="Search: survey, welcome, invoice…" value={q} onChange={(e) => setQ(e.target.value)} /></label>
          {([["", "Everything"], ["blueprint", "Blueprints"], ["design", "Email designs"], ["automation", "Automations"], ["ai_app", "AI apps"]] as const).map(([k, l]) => <button key={k} className={`btn btn-sm ${kind === k ? "btn-primary" : ""}`} onClick={() => setKind(k)}>{l}</button>)}
        </div>
        <div className="grid gap-3 mt-4 grid-cols-[repeat(auto-fill,minmax(270px,1fr))]">
          {shown.map((i) => { const K = KINDS[i.kind]; return (
            <button key={i.id} className="glass p-4 text-left cursor-pointer card-lift grid gap-2 content-start" onClick={() => void show(i)} aria-label={`${i.title}, ${K.label}`}>
              <div className="flex items-center gap-2"><div className="dim-icon" style={{ ["--c1" as string]: K.c[0], ["--c2" as string]: K.c[1] }}><K.icon size={18} /></div><span className="chip text-[11px]">{K.label}</span><span className="flex-1" />{!i.builtIn && <span className="chip text-[11px]">Community</span>}</div>
              <div className="font-bold text-[16px]">{i.title}</div><div className="text-[13px] muted line-clamp-2">{i.summary}</div>
              <div className="flex items-center gap-2 text-[12px] muted"><span>{i.publisher}</span>·<span>{i.installs} added</span><span className="flex-1" /><Stars value={i.rating} /></div>
            </button>); })}
          {items && shown.length === 0 && <p className="muted">Nothing matches.</p>}
        </div>
      </>)}
      {open && (
        <div role="dialog" aria-modal="true" aria-label={open.title} className="fixed inset-0 z-50 grid place-items-center p-4" style={{ background: "#080C18cc" }} onClick={() => setOpen(null)}>
          <div className="glass p-6 w-full max-w-[860px] max-h-[90vh] overflow-auto grid gap-3" style={{ background: "linear-gradient(160deg,#10182C,#080C18)" }} onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 flex-wrap"><span className="chip text-[12px]">{KINDS[open.kind].label}</span><span className="chip text-[12px]">{open.category}</span><span className="flex-1" /><button className="icon-btn" aria-label="Close" onClick={() => setOpen(null)}><X size={16} /></button></div>
            <h2 className="text-[24px] font-extrabold m-0">{open.title}</h2>
            <div className="muted text-[14px]">{open.summary} · by {open.publisher} · {open.installs} added · <Stars value={open.rating} /></div>
            <div className="grid md:grid-cols-[1.3fr_1fr] gap-4">
              <Preview item={open} />
              <div className="grid gap-3 content-start"><Install item={open} onDone={() => { setOpen(null); void load(); }} />
                {open.reviewList.length > 0 && <div className="grid gap-2"><strong className="text-[14px]">Reviews</strong>{open.reviewList.map((r, n) => <div key={n} className="text-[13px]"><Stars value={r.rating} /> <span className="muted">{r.by}, {r.org}</span>{r.body && <div>{r.body}</div>}</div>)}</div>}</div>
            </div>
          </div>
        </div>)}
    </div>
  );
}
