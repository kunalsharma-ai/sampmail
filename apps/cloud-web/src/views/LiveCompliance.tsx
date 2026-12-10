"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Download, Gavel, Lock, LockOpen, Plus, Search, ShieldCheck, Timer, Trash2 } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, API_URL, ApiError, can, tokenStore } from "@/lib/api";
import { OrgPrivacy } from "./LivePrivacy";

type Kind = "trash" | "junk" | "sent" | "all";
interface Retention { available: boolean; rules: { folder: Kind; days: number }[]; updatedAt: string | null; lastRunAt: string | null; lastResult: { deleted: number; mailboxes: number; skippedOnHold: string[]; failed: string[] } | null }
interface Hold { id: string; mailboxId: string; address: string; reason: string; createdAt: string; createdBy: string | null; releasedAt: string | null; releasedBy: string | null; active: boolean }
interface Mailbox { id: string; address: string; status: string }
interface Hit { mailboxId: string; address: string; folder: string; uid: number; deleted: boolean; from: string[]; to: string[]; subject: string; date: string | null; size: number }

const KINDS: { v: Kind; label: string; hint: string }[] = [
  { v: "trash", label: "Deleted items (Trash)", hint: "Mail people have deleted but not emptied." },
  { v: "junk", label: "Junk / spam", hint: "Mail filed as spam." },
  { v: "sent", label: "Sent mail", hint: "Copies of mail people sent." },
  { v: "all", label: "All mail", hint: "Every folder except notes and mail kept for a legal hold. At least 30 days." },
];
const PRESETS = [[30, "30 days"], [90, "90 days"], [365, "1 year"], [1095, "3 years"], [2555, "7 years"]] as const;
const when = (s: string | null) => (s ? new Date(s).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
const Err = ({ err }: { err: ApiError | null }) => err ? <div role="alert" className="text-[14px] tone-danger">{err.fields.length ? err.fields.map((f) => f.problem).join(" ") : err.message}</div> : null;

/** Retention, legal holds and eDiscovery on real mailboxes (live mode). Needs the compliance permission and MFA. */
export function LiveCompliance() {
  const { orgId, org, me } = useSession();
  const allowed = can(org, "compliance.manage");
  const [tab, setTab] = useState<"retention" | "holds" | "search" | "privacy">("retention");
  if (!allowed) return <section className="glass p-5 mt-4"><p className="m-0 muted">Retention, legal holds and eDiscovery are for owners, admins and compliance officers.</p></section>;
  if (!me?.mfaEnabled && me?.signedInWith !== "sso") return <section className="glass p-5 mt-4 grid gap-2"><h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><Lock size={18} /> Turn on two-step sign-in first</h2><p className="m-0 muted">These tools can read and delete everyone's mail, so they need MFA on your account. Turn it on in Settings → Two-step sign-in.</p></section>;
  return (
    <>
      <div className="tabs mt-5 scroll-x" role="tablist" aria-label="Compliance sections">
        {([["retention", "Retention"], ["holds", "Legal hold"], ["search", "eDiscovery"], ["privacy", "Privacy requests"]] as const).map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === "retention" && <RetentionTab orgId={orgId!} />}
      {tab === "holds" && <HoldsTab orgId={orgId!} />}
      {tab === "search" && <SearchTab orgId={orgId!} />}
      {tab === "privacy" && <OrgPrivacy orgId={orgId!} />}
    </>
  );
}

function RetentionTab({ orgId }: { orgId: string }) {
  const { notify } = useStore();
  const [r, setR] = useState<Retention | null>(null);
  const [rules, setRules] = useState<{ folder: Kind; days: number }[]>([]);
  const [err, setErr] = useState<ApiError | null>(null); const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { const x = await api<Retention>("GET", `/orgs/${orgId}/compliance/retention`); setR(x); setRules(x.rules); } catch (e) { setErr(e as ApiError); } }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  const save = async () => {
    setBusy(true); setErr(null);
    try { const x = await api<Retention>("PUT", `/orgs/${orgId}/compliance/retention`, { rules }); setR(x); setRules(x.rules); notify("Retention rules saved. They run about once a day."); }
    catch (e) { setErr(e as ApiError); } finally { setBusy(false); }
  };
  if (!r) return <section className="glass p-5 mt-4"><Err err={err} />{!err && <span className="muted" role="status">Loading…</span>}</section>;
  const free = KINDS.filter((k) => !rules.some((x) => x.folder === k.v));
  return (
    <section className="glass p-5 mt-4 grid gap-3 max-w-[820px]" aria-label="Retention">
      <h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><Timer size={18} /> Delete old mail automatically</h2>
      <p className="m-0 muted text-[14px]">Mail older than the time you choose is deleted from every mailbox in the organisation, about once a day. Mailboxes on legal hold are skipped. Check periods against your own legal duties (for example the DPDP Act 2023 and tax record rules).</p>
      {!r.available && <p className="m-0 tone-warn text-[14px]">The mail server's background access (a Dovecot master user) isn't set up yet, so rules are saved but can't run until the hosting team turns it on.</p>}
      {rules.length === 0 && <p className="m-0 muted">No rules: mail is kept until people delete it.</p>}
      <ul className="list-none m-0 p-0 grid gap-2">{rules.map((x, i) => {
        const k = KINDS.find((y) => y.v === x.folder)!;
        return (
          <li key={x.folder} className="flex gap-3 items-center flex-wrap p-3 rounded-[12px]" style={{ background: "var(--surface)", borderLeft: `3px solid ${x.folder === "all" ? "#FF7185" : "#E7C58B"}` }}>
            <div className="flex-1 min-w-[180px]"><div className="text-[14px] font-semibold">{k.label}</div><div className="text-[12px] muted">{k.hint}</div></div>
            <label className="text-[13px] muted" htmlFor={`ret-${x.folder}`}>Delete after</label>
            <input id={`ret-${x.folder}`} className="input w-[90px]" inputMode="numeric" value={x.days} onChange={(e) => setRules(rules.map((y, j) => (j === i ? { ...y, days: Number(e.target.value.replace(/\D/g, "")) || 0 } : y)))} />
            <span className="text-[13px] muted">days</span>
            <div className="tabs" role="group" aria-label={`Quick choices for ${k.label}`}>{PRESETS.filter(([d]) => x.folder !== "all" || d >= 30).map(([d, l]) => <button key={d} className="tab" aria-pressed={x.days === d} onClick={() => setRules(rules.map((y, j) => (j === i ? { ...y, days: d } : y)))}>{l}</button>)}</div>
            <button className="icon-btn" aria-label={`Remove the rule for ${k.label}`} onClick={() => setRules(rules.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
          </li>);
      })}</ul>
      {free.length > 0 && <div className="flex gap-2 flex-wrap">{free.map((k) => <button key={k.v} className="btn btn-sm" onClick={() => setRules([...rules, { folder: k.v, days: k.v === "all" ? 2555 : 30 }])}><Plus size={14} /> {k.label}</button>)}</div>}
      <Err err={err} />
      <div className="flex gap-3 items-center flex-wrap">
        <button className="btn btn-primary" onClick={() => void save()} disabled={busy}>{busy ? "Saving…" : "Save rules"}</button>
        {r.lastRunAt && r.lastResult && <span className="text-[13px] muted">Last run {when(r.lastRunAt)}: {r.lastResult.deleted.toLocaleString()} deleted in {r.lastResult.mailboxes} mailboxes{r.lastResult.skippedOnHold.length ? `, ${r.lastResult.skippedOnHold.length} on hold skipped` : ""}{r.lastResult.failed.length ? `, couldn't reach ${r.lastResult.failed.join(", ")}` : ""}.</span>}
      </div>
    </section>
  );
}

function HoldsTab({ orgId }: { orgId: string }) {
  const { notify } = useStore();
  const [holds, setHolds] = useState<Hold[] | null>(null);
  const [mbs, setMbs] = useState<Mailbox[]>([]);
  const [pick, setPick] = useState<string[]>([]); const [reason, setReason] = useState("");
  const [err, setErr] = useState<ApiError | null>(null); const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { const [h, m] = await Promise.all([api<Hold[]>("GET", `/orgs/${orgId}/compliance/holds`), api<Mailbox[]>("GET", `/orgs/${orgId}/mailboxes`)]); setHolds(h); setMbs(m); }
    catch (e) { setErr(e as ApiError); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  const held = new Set((holds ?? []).filter((h) => h.active).map((h) => h.mailboxId));
  const place = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { const r = await api<{ placed: string[] }>("POST", `/orgs/${orgId}/compliance/holds`, { mailboxIds: pick, reason }); notify(`Legal hold placed on ${r.placed.length} mailbox${r.placed.length === 1 ? "" : "es"}.`); setPick([]); setReason(""); await load(); }
    catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const release = async (h: Hold) => {
    if (!window.confirm(`Release the hold on ${h.address}? Mail deleted from now on is gone for good, and retention rules apply again.`)) return;
    try { await api("POST", `/orgs/${orgId}/compliance/holds/${h.id}/release`); notify(`Hold on ${h.address} released.`); await load(); } catch (x) { setErr(x as ApiError); }
  };
  return (
    <section className="glass p-5 mt-4 grid gap-4 max-w-[980px]" aria-label="Legal hold">
      <h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><Gavel size={18} /> Legal hold</h2>
      <p className="m-0 muted text-[14px]">While a mailbox is on hold, nothing in it is lost: mail the person deletes is kept in a read-only &ldquo;Legal Hold&rdquo; folder they can&rsquo;t empty, retention rules skip it, and the mailbox can&rsquo;t be deleted. Use it on legal advice, and say why for the record.</p>
      <form className="grid gap-3" onSubmit={place} aria-label="Place a legal hold" noValidate>
        <fieldset className="grid gap-1 max-h-[220px] overflow-auto p-2 rounded-[12px] border border-[var(--border)]"><legend className="text-[13px] muted px-1">Mailboxes</legend>
          {mbs.filter((m) => !held.has(m.id)).map((m) => (
            <label key={m.id} className="flex items-center gap-2 text-[14px] cursor-pointer"><input type="checkbox" checked={pick.includes(m.id)} onChange={(e) => setPick(e.target.checked ? [...pick, m.id] : pick.filter((x) => x !== m.id))} /> {m.address}{m.status !== "active" && <span className="chip text-[11px]">suspended</span>}</label>))}
          {mbs.length > 0 && mbs.every((m) => held.has(m.id)) && <span className="muted text-[13px]">Every mailbox is on hold.</span>}
        </fieldset>
        <div className="field"><label htmlFor="hold-reason">Reason (case or matter)</label><input id="hold-reason" className="input" value={reason} maxLength={500} placeholder="Matter 2026-14: supplier dispute" onChange={(e) => setReason(e.target.value)} /></div>
        <Err err={err} />
        <button className="btn btn-primary justify-self-start" type="submit" disabled={busy || !pick.length || reason.trim().length < 3}><Lock size={14} /> Place hold on {pick.length || ""} mailbox{pick.length === 1 ? "" : "es"}</button>
      </form>
      {holds && holds.length > 0 && <ul className="list-none m-0 p-0 grid gap-2" aria-label="Holds">{holds.map((h) => (
        <li key={h.id} className="flex gap-3 items-center flex-wrap p-3 rounded-[12px]" style={{ background: h.active ? "rgba(135,92,255,0.12)" : "var(--surface)", border: `1px solid ${h.active ? "#875CFF66" : "var(--border)"}` }}>
          <div className="flex-1 min-w-[220px]"><div className="font-semibold">{h.address}</div><div className="text-[13px] muted">{h.reason} · placed {when(h.createdAt)}{h.createdBy ? ` by ${h.createdBy}` : ""}{h.releasedAt ? ` · released ${when(h.releasedAt)}${h.releasedBy ? ` by ${h.releasedBy}` : ""}` : ""}</div></div>
          <span className="chip" style={{ color: h.active ? "#875CFF" : undefined }}>{h.active ? "On hold" : "Released"}</span>
          {h.active && <button className="btn btn-sm" onClick={() => void release(h)}><LockOpen size={14} /> Release</button>}
        </li>))}</ul>}
    </section>
  );
}

function SearchTab({ orgId }: { orgId: string }) {
  const { notify } = useStore();
  const [mbs, setMbs] = useState<Mailbox[]>([]);
  const [q, setQ] = useState({ text: "", from: "", to: "", subject: "", since: "", before: "", includeDeleted: true });
  const [scope, setScope] = useState<string[]>([]);
  const [res, setRes] = useState<{ hits: Hit[]; searched: number; truncated: boolean; failed: string[] } | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [err, setErr] = useState<ApiError | null>(null); const [busy, setBusy] = useState(false);
  useEffect(() => { api<Mailbox[]>("GET", `/orgs/${orgId}/mailboxes`).then(setMbs).catch(() => setMbs([])); }, [orgId]);
  const key = (h: Hit) => `${h.mailboxId}|${h.folder}|${h.uid}`;
  const run = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    const body = Object.fromEntries(Object.entries({ ...q, mailboxIds: scope.length ? scope : undefined }).filter(([, v]) => v !== "" && v !== undefined));
    try { const r = await api<typeof res & object>("POST", `/orgs/${orgId}/compliance/search`, body); setRes(r); setSel(new Set(r.hits.map(key))); }
    catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const exportMbox = async () => {
    if (!res) return;
    const items = res.hits.filter((h) => sel.has(key(h))).map((h) => ({ mailboxId: h.mailboxId, folder: h.folder, uid: h.uid }));
    setBusy(true);
    try {
      const r = await fetch(`${API_URL}/v1/orgs/${orgId}/compliance/export`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tokenStore.get()}` }, body: JSON.stringify({ items }) });
      if (!r.ok) { const j = await r.json().catch(() => null); throw new ApiError(r.status, j?.error ?? "error", j?.message ?? "The export didn't work."); }
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement("a"); a.href = url; a.download = `ediscovery-${new Date().toISOString().slice(0, 10)}.mbox`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
      notify(`Exported ${r.headers.get("x-message-count") ?? items.length} messages as an mbox file.`);
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const f = (k: keyof typeof q, label: string, type = "text", ph = "") => (
    <div className="field"><label htmlFor={`ed-${k}`}>{label}</label><input id={`ed-${k}`} className="input" type={type} placeholder={ph} value={q[k] as string} onChange={(e) => setQ({ ...q, [k]: e.target.value })} /></div>);
  return (
    <section className="glass p-5 mt-4 grid gap-4" aria-label="eDiscovery">
      <h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><ShieldCheck size={18} /> eDiscovery search</h2>
      <p className="m-0 muted text-[14px] max-w-[860px]">Search everyone&rsquo;s mail, including mail kept by a legal hold after it was deleted, and export what you find as an mbox file for review tools. Every search and export is written to the audit log with your name.</p>
      <form className="grid gap-3" onSubmit={run} aria-label="Search all mailboxes" noValidate>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {f("text", "Words anywhere", "text", "Project Falcon")}{f("from", "From", "text", "name@client.example")}{f("to", "To or Cc")}
          {f("subject", "Subject")}{f("since", "Sent on or after", "date")}{f("before", "Sent before", "date")}
        </div>
        <details><summary className="cursor-pointer text-[14px]">Mailboxes: {scope.length ? `${scope.length} chosen` : "all"}</summary>
          <div className="grid gap-1 mt-2 max-h-[180px] overflow-auto">{mbs.map((m) => <label key={m.id} className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={scope.includes(m.id)} onChange={(e) => setScope(e.target.checked ? [...scope, m.id] : scope.filter((x) => x !== m.id))} /> {m.address}</label>)}</div>
        </details>
        <label className="flex gap-2 items-center text-[14px]"><input type="checkbox" checked={q.includeDeleted} onChange={(e) => setQ({ ...q, includeDeleted: e.target.checked })} /> Include mail kept by a legal hold after it was deleted</label>
        <Err err={err} />
        <button className="btn btn-primary justify-self-start" type="submit" disabled={busy}><Search size={14} /> {busy && !res ? "Searching…" : "Search"}</button>
      </form>
      {res && <div className="grid gap-2">
        <div className="flex gap-3 items-center flex-wrap">
          <strong className="flex-1">{res.hits.length.toLocaleString()} message{res.hits.length === 1 ? "" : "s"} in {res.searched} mailbox{res.searched === 1 ? "" : "es"}{res.truncated ? " (first 500; narrow the search for the rest)" : ""}</strong>
          <button className="btn" disabled={busy || sel.size === 0} onClick={() => void exportMbox()}><Download size={14} /> Export {sel.size} as mbox</button>
        </div>
        {res.failed.length > 0 && <span className="text-[13px] tone-warn">Couldn&rsquo;t open: {res.failed.join(", ")}</span>}
        {res.hits.length > 0 && <div className="scroll-x"><table className="w-full text-[14px] border-collapse min-w-[760px]" aria-label="Results">
          <thead><tr className="text-left muted text-[12px]"><th className="p-2"><input type="checkbox" aria-label="Select all" checked={sel.size === res.hits.length} onChange={(e) => setSel(e.target.checked ? new Set(res.hits.map(key)) : new Set())} /></th><th className="p-2">Mailbox</th><th className="p-2">Folder</th><th className="p-2">From</th><th className="p-2">Subject</th><th className="p-2">Date</th></tr></thead>
          <tbody>{res.hits.map((h) => (
            <tr key={key(h)} className="border-t border-[var(--border)]">
              <td className="p-2"><input type="checkbox" aria-label={`Select ${h.subject}`} checked={sel.has(key(h))} onChange={(e) => { const n = new Set(sel); if (e.target.checked) n.add(key(h)); else n.delete(key(h)); setSel(n); }} /></td>
              <td className="p-2">{h.address}</td>
              <td className="p-2">{h.deleted ? <span className="chip" style={{ color: "#875CFF" }}>Deleted, kept by hold</span> : h.folder}</td>
              <td className="p-2 truncate max-w-[200px]">{h.from.join(", ")}</td>
              <td className="p-2">{h.subject || <span className="muted">(no subject)</span>}</td>
              <td className="p-2 whitespace-nowrap">{h.date ? new Date(h.date).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : ""}</td>
            </tr>))}</tbody>
        </table></div>}
      </div>}
    </section>
  );
}
