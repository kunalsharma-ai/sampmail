"use client";

import { useCallback, useEffect, useState } from "react";
import { Activity, Bot, CircleCheck, Circle, Clock, Database, Download, Eye, EyeOff, FileUp, GitBranch, Mail, Server, ShieldCheck, Sparkles, Upload, UserRound, Wrench } from "lucide-react";
import { api, ApiError, can } from "@/lib/api";
import { useSession } from "@/lib/session";
import { atLeast, useStore, type Route } from "@/lib/store";

export interface TimelineItem { at: string; kind: "communication" | "change" | "ai" | "workflow" | "approval" | "system"; title: string; detail: string | null; actor: string | null; route: string | null }
interface HomeData {
  org: string;
  counts: { mailboxes: number; domains: number; domainsVerified: number; members: number; membersWithoutMfa: number; modules: number; sent24h: number; accepted24h: number; failed24h: number; waiting: number; acceptedRate24h: number | null; campaignsActive: number; automationsActive: number; approvals: number; sharedInboxes: number; openConversations: number; aiEmployees: number };
  passport: { done: number; total: number; steps: { id: string; label: string; done: boolean; detail: string; route: string }[] };
  recommendations: { text: string; route: string; tone: "warn" | "info" }[];
  servers: { id: string; name: string; hostname: string; status: string; checkedAt: string | null; problems: number | null }[] | null;
  recent: TimelineItem[];
}

export const KIND: Record<TimelineItem["kind"], { label: string; icon: typeof Mail; c: string }> = {
  communication: { label: "Mail", icon: Mail, c: "#00CFE8" },
  change: { label: "Change", icon: Wrench, c: "#315CF5" },
  ai: { label: "AI", icon: Sparkles, c: "#875CFF" },
  workflow: { label: "Workflow", icon: GitBranch, c: "#00CFA6" },
  approval: { label: "Approval", icon: ShieldCheck, c: "#E7C58B" },
  system: { label: "System", icon: Server, c: "#FF7185" },
};
export const when = (iso: string) => {
  const d = new Date(iso), mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return "just now"; if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60 && d.getDate() === new Date().getDate()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};
const ROUTES = new Set(["home", "inbox", "domains", "settings", "accounts", "transactional", "campaigns", "automation", "ai", "servers", "delivery", "security", "developer", "templates", "billing", "activity", "portability"]);
const asRoute = (r: string | null) => (r && ROUTES.has(r) ? (r as Route) : null);
const PASSPORT_ROUTE: Record<string, Route> = { backup: "portability" };

/** The live "Your day at a glance" widgets: real counts, Setup Passport, recommendations, servers and recent activity. */
export function LiveHomeWidgets() {
  const { prefs, setPrefs, go } = useStore();
  const { orgId } = useSession();
  const [data, setData] = useState<HomeData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [customising, setCustomising] = useState(false);
  const load = useCallback(() => { if (orgId) api<HomeData>("GET", `/orgs/${orgId}/home`).then(setData).catch((e: ApiError) => setErr(e.message)); }, [orgId]);
  useEffect(() => { setData(null); load(); }, [load]);
  const pro = atLeast(prefs.mode, "professional");
  const shown = (w: string) => !prefs.hiddenWidgets.includes(w);
  const toggle = (w: string) => setPrefs({ hiddenWidgets: shown(w) ? [...prefs.hiddenWidgets, w] : prefs.hiddenWidgets.filter((x) => x !== w) });
  const widgets = ["Overview", "Setup Passport", "Recommendations", ...(data?.servers?.length ? ["Server health"] : []), "Recent activity"];
  const c = data?.counts;
  const stat = (label: string, v: number | string, r: Route) => (
    <button key={label} className="text-left bg-transparent border-0 cursor-pointer p-0" onClick={() => go(r)}>
      <div className="display text-[32px] font-extrabold">{v}</div><div className="text-[13px] muted">{label}</div>
    </button>);
  return (
    <>
      <div className="flex items-center justify-between mt-10 mb-3">
        <h2 className="text-[20px] font-bold">Your organisation at a glance</h2>
        <button className="btn btn-sm btn-ghost" aria-expanded={customising} onClick={() => setCustomising(!customising)}>{customising ? "Done" : "Personalise"}</button>
      </div>
      {customising && (
        <div className="glass p-3 mb-3 flex gap-2 flex-wrap fade-in">
          {widgets.map((w) => <button key={w} className="chip cursor-pointer" aria-pressed={shown(w)} onClick={() => toggle(w)}>{shown(w) ? <Eye size={12} /> : <EyeOff size={12} />} {w}</button>)}
        </div>)}
      {err && <div role="alert" className="glass p-3 tone-danger">{err}</div>}
      {!data ? (!err && <div className="glass p-5 muted" role="status">Loading your organisation…</div>) : (
        <div className="grid gap-3 lg:grid-cols-3">
          {shown("Overview") && c && (
            <div className="glass p-5 lg:col-span-2">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                {stat("Active mailboxes", c.mailboxes, "accounts")}
                {stat("Verified domains", `${c.domainsVerified}${c.domains > c.domainsVerified ? ` / ${c.domains}` : ""}`, "domains")}
                {stat("People in the team", c.members, "settings")}
                {pro ? stat("Emails sent (24h)", c.sent24h, "delivery") : stat("Open conversations", c.openConversations, "inbox")}
              </div>
              {pro && (
                <div className="mt-5 pt-4 border-t border-[var(--border)] grid sm:grid-cols-4 gap-4 text-[14px]">
                  <div><div className="muted text-[13px]">Accepted by receiving servers (24h)</div><div className={`font-bold text-[20px] ${c.acceptedRate24h === null ? "" : c.acceptedRate24h >= 95 ? "tone-ok" : "tone-warn"}`}>{c.acceptedRate24h === null ? "—" : `${c.acceptedRate24h}%`}</div><div className="text-[12px] faint">Acceptance is not the same as inbox placement.</div></div>
                  <div><div className="muted text-[13px]">Waiting to send</div><div className="font-bold text-[20px]">{c.waiting}</div></div>
                  <div><div className="muted text-[13px]">Active campaigns</div><div className="font-bold text-[20px]">{c.campaignsActive}</div></div>
                  <div><div className="muted text-[13px]">Automations running</div><div className="font-bold text-[20px]">{c.automationsActive}</div></div>
                </div>)}
            </div>)}

          {shown("Setup Passport") && (
            <div className="glass p-5" data-testid="passport">
              <div className="flex items-center justify-between"><h3 className="font-bold text-[16px] m-0">Setup Passport</h3><span className="chip">{data.passport.done} of {data.passport.total}</span></div>
              <div className="h-1.5 rounded-full mt-3" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${(data.passport.done / data.passport.total) * 100}%`, background: "linear-gradient(90deg,#00CFA6,#00CFE8,#315CF5)" }} /></div>
              <ul className="list-none p-0 m-0 mt-3 grid gap-1.5 text-[14px]">
                {data.passport.steps.map((s) => (
                  <li key={s.id}>
                    <button className="w-full flex items-start gap-2 bg-transparent border-0 p-0 text-left cursor-pointer" onClick={() => go(PASSPORT_ROUTE[s.id] ?? asRoute(s.route) ?? "home")} aria-label={`${s.label}: ${s.done ? "done" : "to do"}. ${s.detail}`}>
                      {s.done ? <CircleCheck size={16} className="tone-ok mt-0.5 shrink-0" /> : <Circle size={16} className="faint mt-0.5 shrink-0" />}
                      <span className="flex-1"><span className={s.done ? "" : "font-semibold"}>{s.label}</span><span className="block text-[12px] muted">{s.detail}</span></span>
                    </button>
                  </li>))}
              </ul>
            </div>)}

          {shown("Recommendations") && (
            <div className="glass p-5 lg:col-span-2">
              <div className="flex items-center gap-2"><Sparkles size={16} className="tone-info" /><h3 className="font-bold text-[16px] m-0">Recommendations</h3></div>
              <p className="text-[12px] faint mt-1 mb-0">Checked from your organisation&rsquo;s settings and sending. Nothing runs until you choose it.</p>
              {data.recommendations.length === 0 ? <p className="muted m-0 mt-2">Nothing needs your attention.</p> : (
                <ul className="list-none m-0 mt-2 p-0 grid gap-1.5">{data.recommendations.map((r) => (
                  <li key={r.text} className="flex gap-2 items-start"><span className={`dot mt-2 ${r.tone === "warn" ? "tone-warn" : "tone-info"}`} style={{ background: "currentColor" }} />
                    <span className="flex-1">{r.text}</span>{asRoute(r.route) && <button className="btn btn-sm" onClick={() => go(asRoute(r.route)!)}>Open</button>}</li>))}</ul>)}
            </div>)}

          {shown("Server health") && !!data.servers?.length && (
            <div className="glass p-5">
              <h3 className="font-bold text-[16px] m-0">Your mail servers</h3>
              <ul className="list-none p-0 m-0 mt-3 grid gap-2.5">
                {data.servers.map((s) => (
                  <li key={s.id} className="flex items-center gap-2 text-[14px]">
                    <span className={`dot dot-live ${s.status === "deployed" && !s.problems ? "tone-ok" : "tone-warn"}`} />
                    <span className="flex-1 min-w-0"><span className="block truncate">{s.name}</span><span className="block text-[12px] muted truncate">{s.hostname}</span></span>
                    <span className="chip text-[12px]">{s.status}{s.problems ? ` · ${s.problems} checks` : ""}</span>
                  </li>))}
              </ul>
            </div>)}

          {shown("Recent activity") && (
            <div className="glass p-5 lg:col-span-3">
              <div className="flex items-center justify-between gap-2"><h3 className="font-bold text-[16px] m-0">Recent activity</h3><button className="btn btn-sm" onClick={() => go("activity")}><Clock size={14} /> Full timeline</button></div>
              {data.recent.length === 0 ? <p className="muted m-0 mt-2">Nothing yet.</p> : <TimelineList items={data.recent} compact />}
            </div>)}
        </div>)}
    </>
  );
}

export function TimelineList({ items, compact = false }: { items: TimelineItem[]; compact?: boolean }) {
  const { go } = useStore();
  return (
    <ol className="list-none p-0 m-0 mt-3 grid gap-2.5">
      {items.map((a, i) => { const k = KIND[a.kind]; const r = asRoute(a.route); return (
        <li key={`${a.at}-${i}`} className="flex gap-3 text-[14px] items-start">
          <span className={`${compact ? "w-[92px]" : "w-[132px]"} shrink-0 faint text-[13px] pt-0.5`}>{when(a.at)}</span>
          <span className="w-7 h-7 rounded-full grid place-items-center shrink-0" style={{ background: `${k.c}26`, color: k.c }} title={k.label}><k.icon size={14} aria-hidden="true" /></span>
          <span className="flex-1 min-w-0"><span className="block">{a.title}</span>{a.detail && <span className="block text-[13px] muted break-words">{a.detail}</span>}</span>
          {a.actor && <span className="chip text-[12px] hidden sm:inline-flex">{a.actor}</span>}
          {!compact && r && <button className="btn btn-sm btn-ghost" onClick={() => go(r)}>Open</button>}
        </li>); })}
    </ol>
  );
}

/** The Universal Activity Timeline: everything the person may see, newest first, with filters. */
export function ActivityTimeline() {
  const { orgId } = useSession();
  const [kinds, setKinds] = useState<TimelineItem["kind"][]>([]);
  const [items, setItems] = useState<TimelineItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fetchPage = useCallback(async (before?: string) => {
    const q = new URLSearchParams({ limit: "50", ...(kinds.length ? { kinds: kinds.join(",") } : {}), ...(before ? { before } : {}) });
    return api<{ items: TimelineItem[]; next: string | null }>("GET", `/orgs/${orgId}/timeline?${q}`);
  }, [orgId, kinds]);
  useEffect(() => { if (!orgId) return; setItems(null); setErr(null); fetchPage().then((r) => { setItems(r.items); setNext(r.next); }).catch((e: ApiError) => setErr(e.message)); }, [fetchPage, orgId]);
  const more = async () => { if (!next) return; setBusy(true); try { const r = await fetchPage(next); setItems((x) => [...(x ?? []), ...r.items]); setNext(r.next); } catch (e) { setErr((e as ApiError).message); } finally { setBusy(false); } };
  const toggle = (k: TimelineItem["kind"]) => setKinds((ks) => (ks.includes(k) ? ks.filter((x) => x !== k) : [...ks, k]));
  return (
    <div className="max-w-[1100px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><Activity size={26} className="tone-info" aria-hidden="true" /><h1 className="text-[32px] font-extrabold m-0">Activity</h1></div>
      <p className="muted mt-1 max-w-[780px]">Mail sent by your applications and campaigns, changes to settings, AI actions, workflow events and approvals, in time order. You see what your role allows: people without audit access see their own changes.</p>
      <div className="flex gap-2 flex-wrap mt-4" role="group" aria-label="Show only">
        {(Object.keys(KIND) as TimelineItem["kind"][]).map((k) => { const K = KIND[k]; const on = kinds.includes(k); return (
          <button key={k} className="chip cursor-pointer" aria-pressed={on} onClick={() => toggle(k)} style={on ? { background: `${K.c}33`, borderColor: K.c } : undefined}><K.icon size={12} /> {K.label}</button>); })}
        {kinds.length > 0 && <button className="btn btn-sm btn-ghost" onClick={() => setKinds([])}>Show everything</button>}
      </div>
      {err && <div role="alert" className="glass p-3 mt-3 tone-danger">{err}</div>}
      <section className="glass p-5 mt-3" aria-label="Timeline">
        {items === null ? (!err && <span className="muted" role="status">Loading…</span>) : items.length === 0 ? <span className="muted">Nothing to show yet.</span> : <TimelineList items={items} />}
        {next && <button className="btn btn-sm mt-4" onClick={() => void more()} disabled={busy}>{busy ? "Loading…" : "Older"}</button>}
      </section>
    </div>
  );
}

/** Portability centre: take everything with you, any time. */
type MoveResult = { dryRun: boolean; from: string; result: Record<string, { found: number; added: number; skipped: number; note?: string }>; stillToDo: string[] };
const PART: Record<string, string> = { domains: "Domains", contacts: "Contacts", lists: "Contact lists", memberships: "List memberships (with consent records)", suppressions: "Do-not-email list", designs: "Template Studio designs" };

/** Moving in: a SampMail export file from another organisation, previewed first and then brought across. */
function MoveIn({ orgId, allowed }: { orgId: string | null; allowed: boolean }) {
  const { notify } = useStore();
  const [doc, setDoc] = useState<unknown>(null); const [file, setFile] = useState("");
  const [res, setRes] = useState<MoveResult | null>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const pick = async (f: File | undefined) => {
    setErr(null); setRes(null); setDoc(null); if (!f) return;
    try {
      const d = JSON.parse(await f.text()); setDoc(d); setFile(f.name); setBusy(true);
      setRes(await api<MoveResult>("POST", `/orgs/${orgId}/import?dryRun=1`, d));
    } catch (e) { setErr(e instanceof SyntaxError ? "That file isn't a SampMail export (it isn't JSON)." : (e as Error).message); } finally { setBusy(false); }
  };
  const run = async () => {
    setBusy(true); setErr(null);
    try { const r = await api<MoveResult>("POST", `/orgs/${orgId}/import`, doc); setRes(r); notify("Your data has been moved in."); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  if (!allowed) return null;
  return (
    <section className="glass p-5 mt-3 grid gap-3" data-testid="move-in">
      <div className="flex items-center gap-3"><div className="dim-icon" style={{ ["--c1" as string]: "#875CFF", ["--c2" as string]: "#315CF5" }}><Upload size={22} /></div>
        <div><h2 className="text-[18px] font-bold m-0">Move an organisation in</h2>
          <p className="muted text-[14px] m-0">Choose an export file from another SampMail organisation. You&rsquo;ll see what would come across before anything changes. Nothing here is overwritten.</p></div></div>
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      <label className="btn justify-self-start cursor-pointer"><FileUp size={16} /> {file ? `Choose another file (${file})` : "Choose export file"}
        <input type="file" accept="application/json,.json" className="sr-only" onChange={(e) => void pick(e.target.files?.[0])} /></label>
      {busy && <p className="muted m-0">Reading…</p>}
      {res && (
        <div className="grid gap-2">
          <strong className="text-[14px]">{res.dryRun ? `What would come across from ${res.from}` : `Moved in from ${res.from}`}</strong>
          <table className="text-[14px] w-full"><thead><tr className="text-left muted"><th className="font-semibold py-1">Part</th><th className="font-semibold">In the file</th><th className="font-semibold">{res.dryRun ? "Would be added" : "Added"}</th><th className="font-semibold">Already here or left alone</th></tr></thead>
            <tbody>{Object.entries(res.result).map(([k, v]) => <tr key={k} className="border-t border-white/10"><td className="py-1.5">{PART[k] ?? k}{v.note && <div className="muted text-[12px]">{v.note}</div>}</td><td>{v.found.toLocaleString()}</td><td className="tone-ok font-semibold">{v.added.toLocaleString()}</td><td>{v.skipped.toLocaleString()}</td></tr>)}</tbody></table>
          <details className="text-[13px]"><summary className="cursor-pointer">What you&rsquo;ll still need to set up</summary><ul className="m-0 pl-5 mt-1 grid gap-1">{res.stillToDo.map((t) => <li key={t}>{t}</li>)}</ul></details>
          {res.dryRun && <button className="btn btn-primary justify-self-start" disabled={busy} onClick={() => void run()}><Upload size={16} /> Bring it in</button>}
        </div>)}
    </section>
  );
}

export function Portability() {
  const { orgId, org } = useSession();
  const { go, notify } = useStore();
  const [hist, setHist] = useState<{ id: string; at: string; tables: number; rows: number; bytes: number; by: string | null }[] | null>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const allowed = can(org, "data.export");
  const load = useCallback(() => { if (orgId && allowed) api("GET", `/orgs/${orgId}/export/history`).then(setHist).catch((e: ApiError) => setErr(e.message)); }, [orgId, allowed]);
  useEffect(() => { load(); }, [load]);
  const download = async () => {
    setBusy(true); setErr(null);
    try {
      const { API_URL, tokenStore } = await import("@/lib/api");
      const res = await fetch(`${API_URL}/v1/orgs/${orgId}/export`, { method: "POST", headers: { authorization: `Bearer ${tokenStore.get()}` } });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.message ?? "The export didn't work. Try again.");
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "sampmail-export.json";
      const u = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = u; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 10_000);
      notify("Export downloaded."); load();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const size = (b: number) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
  return (
    <div className="max-w-[1000px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><Database size={26} className="tone-info" aria-hidden="true" /><h1 className="text-[32px] font-extrabold m-0">Portability centre</h1></div>
      <p className="muted mt-1 max-w-[780px]">Your data is yours. Download all of it whenever you like, as a backup or to move somewhere else, and bring an organisation in from another SampMail. Nothing here locks you in.</p>
      {err && <div role="alert" className="glass p-3 mt-3 tone-danger">{err}</div>}
      <div className="grid md:grid-cols-2 gap-3 mt-4">
        <section className="glass p-5 grid gap-3 content-start">
          <div className="dim-icon" style={{ ["--c1" as string]: "#315CF5", ["--c2" as string]: "#00CFE8" }}><Download size={22} /></div>
          <h2 className="text-[18px] font-bold m-0">Everything about your organisation</h2>
          <p className="muted text-[14px] m-0">One JSON file: team and roles, domains and DNS records, mailboxes and aliases, sending modules and templates, contact lists with consent records, segments, campaigns, automations, designs, shared inboxes, AI settings and knowledge base, and recent history. Passwords, keys and tokens are never included.</p>
          {allowed ? <button className="btn btn-primary justify-self-start" onClick={() => void download()} disabled={busy}><Download size={16} /> {busy ? "Preparing…" : "Download full export"}</button>
            : <p className="text-[14px] tone-warn m-0">Your role can&rsquo;t download exports. Ask an owner or admin.</p>}
          {hist && hist.length > 0 && (
            <div><strong className="text-[14px]">Earlier exports</strong>
              <ul className="list-none m-0 p-0 mt-1 grid gap-1 text-[13px]">{hist.map((h) => <li key={h.id} className="flex gap-2"><span className="flex-1">{new Date(h.at).toLocaleString()} · {h.by ?? "someone"}</span><span className="muted">{h.tables} tables · {h.rows.toLocaleString()} rows · {size(h.bytes)}</span></li>)}</ul></div>)}
        </section>
        <section className="glass p-5 grid gap-3 content-start">
          <div className="dim-icon" style={{ ["--c1" as string]: "#00CFA6", ["--c2" as string]: "#875CFF" }}><FileUp size={22} /></div>
          <h2 className="text-[18px] font-bold m-0">Mail, contacts and calendars</h2>
          <ul className="m-0 pl-5 text-[14px] grid gap-1.5">
            <li><strong>Mail:</strong> in My Email, open Mail settings → Backup to download any folder as an <em>mbox</em> file (Thunderbird, Apple Mail and most programs read it) or restore one.</li>
            <li><strong>Any IMAP program</strong> can copy a whole mailbox to another provider; SampMail uses standard IMAP.</li>
            <li><strong>Contacts and calendars</strong> sync over standard CardDAV and CalDAV, so any phone or program can export them.</li>
            <li><strong>Moving mail in:</strong> Email Accounts → Import copies mail from another provider over IMAP.</li>
          </ul>
          <button className="btn justify-self-start" onClick={() => go("inbox")}><Bot size={16} /> Open My Email</button>
        </section>
      </div>
      <MoveIn orgId={orgId} allowed={allowed} />
      <section className="glass p-5 mt-3 flex items-center gap-3 flex-wrap">
        <div className="dim-icon" style={{ ["--c1" as string]: "#E7C58B", ["--c2" as string]: "#FF7185" }}><UserRound size={22} /></div>
        <div className="flex-1 min-w-[240px]"><h2 className="text-[18px] font-bold m-0">Just your own data?</h2>
          <p className="muted text-[14px] m-0">This page moves a whole organisation. To download or delete only your personal account, use your account settings.</p></div>
        <button className="btn" onClick={() => go("settings")}>Open account settings</button>
      </section>
    </div>
  );
}
