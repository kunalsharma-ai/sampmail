"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Check, CircleAlert, CircleCheck, Clock, Copy, FlaskConical, Hourglass, KeyRound, LayoutGrid, Plus, Sparkles, Trash2, Wand2, X } from "lucide-react";
import { api, ApiError, can } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useStore, type Route } from "@/lib/store";

interface Step { id: string; kind: "domain" | "mailbox" | "inbox" | "module" | "list" | "industry" | "advice"; title: string; why: string; localPart?: string; name?: string; slug?: string; route?: string; status: "todo" | "done" | "waiting" | "failed" | "skipped"; result?: string | null; [k: string]: unknown }
interface Plan { id: string; source: string; request: string; blueprint: string | null; domain: string | null; steps: Step[]; notes: string[]; createdAt: string }
interface Preview { steps: { id: string; allowed: boolean; needs: string | null }[]; domain: { name: string; connected: boolean; verified: boolean } | null; seatsNeeded: number }
interface Blueprint { id: string; name: string; summary: string; colour: [string, string]; mailboxes: unknown[]; inboxes: unknown[]; modules: unknown[]; lists: unknown[]; steps: number }

const EXAMPLES = [
  "I want to create ten employee emails and connect my website for OTP verification.",
  "Set up mycompany.com with mailboxes for Anita, Ravi and Meena and a support inbox.",
  "We send a monthly newsletter and need an AI assistant for customer questions.",
];
const KIND_LABEL: Record<Step["kind"], string> = { domain: "Domain", mailbox: "Mailbox", inbox: "Shared inbox", module: "Sending module", list: "Contact list", industry: "Workspace", advice: "Recommendation" };
const STATUS: Record<Step["status"], { label: string; cls: string; Icon: typeof Check }> = {
  todo: { label: "To do", cls: "", Icon: Clock }, done: { label: "Done", cls: "tone-ok", Icon: CircleCheck }, waiting: { label: "Waiting", cls: "tone-warn", Icon: Hourglass },
  failed: { label: "Didn't work", cls: "tone-danger", Icon: CircleAlert }, skipped: { label: "Skipped", cls: "faint", Icon: X },
};
const ROUTES = new Set(["domains", "accounts", "transactional", "campaigns", "automation", "ai", "servers", "security", "settings", "developer", "inbox", "billing", "portability", "activity", "templates", "delivery"]);

export function PlanEditor({ initial, onChange }: { initial: Plan; onChange?: (p: Plan) => void }) {
  const { orgId } = useSession();
  const { go, notify } = useStore();
  const [plan, setPlan] = useState(initial);
  const [domain, setDomain] = useState(initial.domain ?? "");
  const [picked, setPicked] = useState<Set<string>>(new Set(initial.steps.filter((s) => s.status !== "done").map((s) => s.id)));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [secrets, setSecrets] = useState<{ label: string; value: string }[]>([]);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  useEffect(() => { setPlan(initial); setDomain(initial.domain ?? ""); setPicked(new Set(initial.steps.filter((s) => s.status !== "done").map((s) => s.id))); setSecrets([]); setDirty(false); }, [initial]);
  const loadPreview = useCallback(() => api<Preview>("GET", `/orgs/${orgId}/setup/plans/${plan.id}/preview`).then(setPreview).catch(() => null), [orgId, plan.id]);
  useEffect(() => { void loadPreview(); }, [loadPreview]);
  const allowed = (id: string) => preview?.steps.find((s) => s.id === id)?.allowed !== false;
  const edit = (id: string, f: Partial<Step>) => { setPlan((p) => ({ ...p, steps: p.steps.map((s) => (s.id === id ? { ...s, ...f } : s)) })); setDirty(true); };
  const remove = (id: string) => { setPlan((p) => ({ ...p, steps: p.steps.filter((s) => s.id !== id) })); setDirty(true); };
  const addMailbox = () => { const id = Math.random().toString(36).slice(2, 10); setPlan((p) => ({ ...p, steps: [...p.steps, { id, kind: "mailbox", localPart: "", name: "", title: "New mailbox", why: "A personal mailbox.", status: "todo" }] })); setPicked((s) => new Set([...s, id])); setDirty(true); };
  const save = async () => {
    const steps = plan.steps.map((s) => (s.kind === "mailbox" || s.kind === "inbox" ? { ...s, title: `${KIND_LABEL[s.kind]} ${s.localPart || "?"}@` } : s));
    const p = await api<Plan>("PUT", `/orgs/${orgId}/setup/plans/${plan.id}`, { domain: domain.trim() || null, steps: steps.map(({ result, ...s }) => ({ ...s, result: result ?? null })) });
    setPlan(p); setDirty(false); onChange?.(p); void loadPreview();
    setPicked((cur) => new Set([...cur, ...p.steps.filter((s) => s.status !== "done" && !initial.steps.some((x) => x.id === s.id)).map((s) => s.id)]));
    return p;
  };
  const run = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const p = dirty || (domain.trim() || null) !== plan.domain ? await save() : plan;
      const r = await api<{ plan: Plan; secrets: { label: string; value: string }[] }>("POST", `/orgs/${orgId}/setup/plans/${p.id}/run`, { include: p.steps.filter((s) => picked.has(s.id) || (s.kind === "domain" && s.status !== "done")).map((s) => s.id) });
      setPlan(r.plan); setSecrets(r.secrets); onChange?.(r.plan); void loadPreview();
      setPicked(new Set(r.plan.steps.filter((s) => s.status === "waiting" || s.status === "failed").map((s) => s.id)));
      const done = r.plan.steps.filter((s) => s.status === "done").length;
      notify(`${done} of ${r.plan.steps.length} steps done.`);
    } catch (x) { setErr((x as ApiError).message); } finally { setBusy(false); }
  };
  const needsDomain = plan.steps.some((s) => ["mailbox", "inbox", "module"].includes(s.kind));
  return (
    <form className="grid gap-3" onSubmit={run} aria-label="Setup plan">
      {needsDomain && (
        <div className="flex gap-2 items-end flex-wrap">
          <div className="field"><label htmlFor="plan-domain">Domain for these addresses</label><input id="plan-domain" className="input" placeholder="yourcompany.com" value={domain} onChange={(e) => { setDomain(e.target.value); setDirty(true); }} /></div>
          {preview?.domain && <span className={`chip ${preview.domain.verified ? "tone-ok" : "tone-warn"}`}>{preview.domain.verified ? "Verified" : preview.domain.connected ? "Waiting for DNS records" : "Not connected yet"}</span>}
          {preview?.domain && !preview.domain.verified && preview.domain.connected && <button type="button" className="btn btn-sm" onClick={() => go("domains")}>Show DNS records</button>}
        </div>)}
      {plan.notes.map((n) => <p key={n} className="text-[14px] tone-warn m-0">{n}</p>)}
      <ol className="list-none m-0 p-0 grid gap-2">
        {plan.steps.map((s, i) => { const st = STATUS[s.status]; const can_ = allowed(s.id); const editable = (s.kind === "mailbox" || s.kind === "inbox") && s.status !== "done"; return (
          <li key={s.id} className="glass p-3 grid gap-2" style={{ borderRadius: 16 }}>
            <div className="flex gap-3 items-start">
              <input type="checkbox" className="mt-1" aria-label={`Include step ${i + 1}: ${s.title}`} checked={picked.has(s.id) && s.status !== "done"} disabled={s.status === "done" || !can_}
                onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(s.id); else n.delete(s.id); return n; })} />
              <div className="flex-1 min-w-0">
                <div className="flex gap-2 items-center flex-wrap"><span className="chip text-[11px]">{KIND_LABEL[s.kind]}</span><strong className="break-words">{s.title}</strong></div>
                <div className="text-[13px] muted mt-0.5">{s.why}</div>
                {!can_ && <div className="text-[13px] tone-warn mt-0.5">Your role can&rsquo;t do this step ({preview?.steps.find((x) => x.id === s.id)?.needs}).</div>}
                {s.result && <div className={`text-[13px] mt-1 ${st.cls}`}>{s.result}</div>}
              </div>
              <span className={`chip text-[12px] ${st.cls}`}><st.Icon size={12} /> {st.label}</span>
              {s.kind === "advice" && s.route && ROUTES.has(s.route) && <button type="button" className="btn btn-sm" onClick={() => go(s.route as Route)}>Open</button>}
              {s.status !== "done" && <button type="button" className="icon-btn" aria-label={`Remove step ${s.title}`} onClick={() => remove(s.id)}><Trash2 size={14} /></button>}
            </div>
            {editable && (
              <div className="flex gap-2 flex-wrap pl-7">
                <div className="field"><label htmlFor={`lp-${s.id}`}>Address</label><div className="flex items-center gap-1"><input id={`lp-${s.id}`} className="input" style={{ width: 160 }} value={s.localPart ?? ""} onChange={(e) => edit(s.id, { localPart: e.target.value.toLowerCase() })} /><span className="muted text-[13px]">@{domain || "domain"}</span></div></div>
                <div className="field"><label htmlFor={`nm-${s.id}`}>Name</label><input id={`nm-${s.id}`} className="input" style={{ width: 200 }} value={s.name ?? ""} onChange={(e) => edit(s.id, { name: e.target.value })} /></div>
              </div>)}
          </li>); })}
      </ol>
      <div className="flex gap-2 flex-wrap">
        <button type="button" className="btn btn-sm" onClick={addMailbox}><Plus size={14} /> Add a mailbox</button>
        {dirty && <button type="button" className="btn btn-sm" onClick={() => void save().catch((x) => setErr((x as ApiError).message))}>Save changes</button>}
      </div>
      {preview && preview.seatsNeeded > 0 && <p className="text-[13px] muted m-0">Creates {preview.seatsNeeded} mailbox{preview.seatsNeeded === 1 ? "" : "es"}{" "}(each uses a seat on your plan).</p>}
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      {secrets.length > 0 && (
        <div className="glass p-3 grid gap-2" style={{ borderColor: "#E7C58B88" }} role="status">
          <div className="flex items-center gap-2"><KeyRound size={16} className="tone-warn" /><strong>Copy these now: SampMail can&rsquo;t show them again</strong></div>
          {secrets.map((x) => (
            <div key={x.label} className="flex gap-2 items-center flex-wrap text-[14px]"><span className="flex-1 min-w-[200px]">{x.label}</span><code className="px-2 py-1 rounded-[8px] break-all" style={{ background: "var(--surface-2)" }}>{x.value}</code>
              <button type="button" className="icon-btn" aria-label={`Copy ${x.label}`} onClick={() => { void navigator.clipboard?.writeText(x.value); notify("Copied."); }}><Copy size={14} /></button></div>))}
        </div>)}
      <div><button className="btn btn-primary" type="submit" disabled={busy || ![...picked].some((id) => plan.steps.find((s) => s.id === id && s.status !== "done"))}><Wand2 size={16} /> {busy ? "Working…" : "Run the ticked steps"}</button></div>
      <p className="text-[12px] faint m-0">Each step uses the same checks as doing it by hand, and is recorded in Activity. Nothing runs until you press the button.</p>
    </form>
  );
}

export function MagicSetup() {
  const { orgId } = useSession();
  const [tab, setTab] = useState<"magic" | "blueprints">(typeof window !== "undefined" && window.location.hash.includes("blueprints") ? "blueprints" : "magic");
  const [text, setText] = useState("");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [msg_, setMsg] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [blueprints, setBlueprints] = useState<Blueprint[] | null>(null);
  const [bpDomain, setBpDomain] = useState("");
  const loadPlans = useCallback(() => api<Plan[]>("GET", `/orgs/${orgId}/setup/plans`).then(setPlans).catch(() => null), [orgId]);
  useEffect(() => { void loadPlans(); api<Blueprint[]>("GET", "/setup/blueprints").then(setBlueprints).catch(() => null); }, [loadPlans]);
  const ask = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try { const r = await api<{ understood: boolean; message: string | null; plan: Plan | null }>("POST", `/orgs/${orgId}/setup/magic`, { text }); if (r.plan) { setPlan(r.plan); void loadPlans(); } else setMsg(r.message); }
    catch (x) { setMsg((x as ApiError).message); } finally { setBusy(false); }
  };
  const useBlueprint = async (b: Blueprint) => {
    setMsg(null);
    try { const p = await api<Plan>("POST", `/orgs/${orgId}/setup/blueprints/${b.id}`, { domain: bpDomain.trim() || null }); setPlan(p); setTab("magic"); void loadPlans(); }
    catch (x) { setMsg((x as ApiError).message); }
  };
  return (
    <div className="max-w-[1100px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><Wand2 size={26} className="tone-info" aria-hidden="true" /><h1 className="text-[32px] font-extrabold m-0">Magic Setup</h1></div>
      <p className="muted mt-1 max-w-[780px]">Say what you want to do in your own words, or start from a blueprint for your kind of organisation. SampMail turns it into a plan you can check and change, explains each step, and does only the steps you tick.</p>
      <div role="tablist" aria-label="Magic Setup" className="flex gap-1 mt-4">
        <button role="tab" aria-selected={tab === "magic"} className={`btn btn-sm ${tab === "magic" ? "btn-primary" : ""}`} onClick={() => setTab("magic")}><Sparkles size={14} /> Describe it</button>
        <button role="tab" aria-selected={tab === "blueprints"} className={`btn btn-sm ${tab === "blueprints" ? "btn-primary" : ""}`} onClick={() => setTab("blueprints")}><LayoutGrid size={14} /> Business Blueprints</button>
      </div>
      {msg_ && <div role="alert" className="glass p-3 mt-3 tone-warn">{msg_}</div>}
      {tab === "magic" ? (
        <div className="grid gap-3 mt-3">
          <form className="glass p-5 grid gap-3" onSubmit={ask} aria-label="Describe what to set up">
            <label htmlFor="magic-text" className="font-bold">What would you like to set up?</label>
            <textarea id="magic-text" className="input" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="For example: create five employee emails on mycompany.com and a support inbox" />
            <div className="flex gap-2 flex-wrap">{EXAMPLES.map((x) => <button key={x} type="button" className="chip cursor-pointer text-left" onClick={() => setText(x)}>{x}</button>)}</div>
            <div className="flex gap-2 items-center flex-wrap"><button className="btn btn-primary" type="submit" disabled={busy || text.trim().length < 3}><Wand2 size={16} /> {busy ? "Reading…" : "Make a plan"}</button>
              <span className="text-[12px] faint">Understood by wording rules on SampMail&rsquo;s own servers. Nothing is sent to an outside AI.</span></div>
          </form>
          {plan && <section className="glass p-5 grid gap-2" aria-label="Your plan"><h2 className="text-[18px] font-bold m-0">Your plan</h2><p className="muted text-[14px] m-0">“{plan.request}”</p><PlanEditor initial={plan} onChange={() => void loadPlans()} /></section>}
          {plans.length > 0 && (
            <section className="glass p-5"><h2 className="text-[16px] font-bold m-0">Earlier plans</h2>
              <ul className="list-none m-0 p-0 mt-2 grid gap-1">{plans.map((p) => { const done = p.steps.filter((s) => s.status === "done").length; return (
                <li key={p.id} className="flex gap-2 items-center text-[14px] flex-wrap"><span className="flex-1 min-w-[200px] truncate">{p.request}</span><span className="chip text-[12px]">{done} of {p.steps.length} done</span><button className="btn btn-sm" onClick={() => setPlan(p)}>Open</button></li>); })}</ul>
            </section>)}
        </div>
      ) : (
        <div className="grid gap-3 mt-3">
          <div className="glass p-4 flex gap-2 items-end flex-wrap"><div className="field"><label htmlFor="bp-domain">Your domain (optional)</label><input id="bp-domain" className="input" placeholder="yourcompany.com" value={bpDomain} onChange={(e) => setBpDomain(e.target.value)} /></div>
            <span className="text-[13px] muted pb-2">A blueprint becomes a plan: you can change or untick anything before it runs.</span></div>
          <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(300px,1fr))]">
            {(blueprints ?? []).map((b) => (
              <article key={b.id} className="glass lum-border card-lift p-4 grid gap-2 content-start">
                <div className="h-2 rounded-full" style={{ background: `linear-gradient(90deg, ${b.colour[0]}, ${b.colour[1]})` }} />
                <h3 className="text-[17px] font-bold m-0">{b.name}</h3>
                <p className="text-[14px] muted m-0">{b.summary}</p>
                <div className="flex gap-1 flex-wrap text-[12px]">
                  {b.mailboxes.length > 0 && <span className="chip">{b.mailboxes.length} mailboxes</span>}{b.inboxes.length > 0 && <span className="chip">{b.inboxes.length} shared inboxes</span>}
                  {b.modules.length > 0 && <span className="chip">{b.modules.length} sending modules</span>}{b.lists.length > 0 && <span className="chip">{b.lists.length} lists</span>}
                </div>
                <button className="btn btn-sm justify-self-start" onClick={() => void useBlueprint(b)}>Use this blueprint</button>
              </article>))}
          </div>
        </div>)}
    </div>
  );
}

/** Home: the quick actions of the organisation's industry workspace, when it has one. */
export function IndustryWorkspace() {
  const { orgId } = useSession();
  const { go } = useStore();
  const [w, setW] = useState<{ id: string; name: string; colour: [string, string]; workspace: { actions: { title: string; desc: string; route: string }[]; tips: string[] } } | null>(null);
  useEffect(() => { if (orgId) api<{ industry: typeof w }>("GET", `/orgs/${orgId}/industry`).then((r) => setW(r.industry)).catch(() => setW(null)); }, [orgId]);
  if (!w) return null;
  return (
    <section className="glass p-5 mt-6" aria-label={`${w.name} workspace`} style={{ borderColor: `${w.colour[0]}66` }}>
      <div className="flex items-center gap-2 flex-wrap"><span className="h-3 w-10 rounded-full" style={{ background: `linear-gradient(90deg, ${w.colour[0]}, ${w.colour[1]})` }} /><h2 className="text-[18px] font-bold m-0 flex-1">{w.name} workspace</h2><button className="btn btn-sm btn-ghost" onClick={() => go("setup")}>Change</button></div>
      <div className="grid gap-2 mt-3 grid-cols-[repeat(auto-fill,minmax(220px,1fr))]">
        {w.workspace.actions.map((a) => <button key={a.title} className="glass p-3 text-left cursor-pointer card-lift" onClick={() => ROUTES.has(a.route) && go(a.route as Route)}><div className="font-bold">{a.title}</div><div className="text-[13px] muted">{a.desc}</div></button>)}
      </div>
      {w.workspace.tips.length > 0 && <ul className="m-0 mt-3 pl-5 text-[13px] muted grid gap-1">{w.workspace.tips.map((t_) => <li key={t_}>{t_}</li>)}</ul>}
    </section>
  );
}

interface Practice { id: string; name: string; slug: string; created_at: string; industry: string | null; captured: number }

export function Playground() {
  const { org, selectOrg, refresh } = useSession();
  const { go, notify } = useStore();
  const [list, setList] = useState<Practice[] | null>(null);
  const [blueprints, setBlueprints] = useState<Blueprint[]>([]);
  const [industry, setIndustry] = useState("small-business");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<Practice[]>("GET", "/playground").then(setList).catch((e: ApiError) => setErr(e.message)), []);
  useEffect(() => { void load(); api<Blueprint[]>("GET", "/setup/blueprints").then(setBlueprints).catch(() => null); }, [load]);
  const start = async () => {
    setBusy(true); setErr(null);
    try { const r = await api<{ org: { id: string } }>("POST", "/playground", { industry }); await refresh(); selectOrg(r.org.id); notify("Practice organisation ready. Nothing here reaches real people."); go("home"); }
    catch (x) { setErr((x as ApiError).message); } finally { setBusy(false); }
  };
  const close = async (p: Practice) => {
    if (!window.confirm(`Close “${p.name}”? You won't be able to open it again.`)) return;
    try { await api("POST", `/playground/${p.id}/close`); await refresh(); void load(); notify("Practice organisation closed."); } catch (x) { setErr((x as ApiError).message); }
  };
  return (
    <div className="max-w-[1000px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><FlaskConical size={26} className="tone-info" aria-hidden="true" /><h1 className="text-[32px] font-extrabold m-0">Safe Playground</h1></div>
      <p className="muted mt-1 max-w-[780px]">Practise creating mailboxes, campaigns, automations, servers and AI employees in a separate practice organisation filled with sample data. It can&rsquo;t affect your real organisation.</p>
      {err && <div role="alert" className="glass p-3 mt-3 tone-danger">{err}</div>}
      <div className="grid md:grid-cols-[1.2fr_1fr] gap-3 mt-4">
        <section className="glass p-5 grid gap-3 content-start">
          <h2 className="text-[18px] font-bold m-0">Start practising</h2>
          <div className="field"><label htmlFor="pg-industry">Sample data for</label>
            <select id="pg-industry" className="input" value={industry} onChange={(e) => setIndustry(e.target.value)}>{blueprints.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
          <button className="btn btn-primary justify-self-start" onClick={() => void start()} disabled={busy}><FlaskConical size={16} /> {busy ? "Preparing…" : "Open a practice organisation"}</button>
          {list && list.length > 0 && (
            <div><strong className="text-[14px]">Your practice organisations</strong>
              <ul className="list-none m-0 p-0 mt-1 grid gap-1.5">{list.map((p) => (
                <li key={p.id} className="flex gap-2 items-center flex-wrap text-[14px]"><span className="flex-1 min-w-[180px]">{p.name}{org?.id === p.id && <span className="chip text-[11px] ml-2">open now</span>}</span><span className="muted text-[13px]">{p.captured} captured email{p.captured === 1 ? "" : "s"}</span>
                  <button className="btn btn-sm" onClick={() => { selectOrg(p.id); go("home"); }}>Open</button><button className="btn btn-sm btn-ghost" onClick={() => void close(p)}>Close</button></li>))}</ul></div>)}
        </section>
        <section className="glass p-5 grid gap-2 content-start text-[14px]">
          <h2 className="text-[18px] font-bold m-0">What&rsquo;s different in practice</h2>
          <ul className="m-0 pl-5 grid gap-1.5">
            <li><strong>Mail is captured, not sent.</strong> Campaigns, automations and app mail go through every step and stop before leaving SampMail.</li>
            <li><strong>Practice domains</strong> end in .example or .test and count as verified straight away. Mail servers never see them.</li>
            <li><strong>Practice mailboxes</strong> can&rsquo;t sign in to real mail apps.</li>
            <li><strong>Switched off:</strong> inviting people, billing, single sign-on and deploying to real servers.</li>
          </ul>
          {can(org, "org.settings") && <p className="faint text-[12px] m-0">Practice organisations are listed under your organisations with a “Practice” banner.</p>}
        </section>
      </div>
    </div>
  );
}

export function PracticeBanner() {
  const { org } = useSession();
  const { go } = useStore();
  if (!org?.playground) return null;
  return (
    <div role="note" className="mx-3 sm:mx-5 mt-3 px-4 py-2 rounded-[14px] flex items-center gap-2 flex-wrap text-[14px]" style={{ background: "linear-gradient(90deg,#E7C58B33,#875CFF33)", border: "1px solid #E7C58B88" }}>
      <FlaskConical size={16} aria-hidden="true" /><span className="flex-1"><strong>Practice organisation.</strong> Safe to try anything: mail is captured, not sent, and nothing reaches real servers or people.</span>
      <button className="btn btn-sm" onClick={() => go("playground")}>Playground</button>
    </div>
  );
}
