"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Copy, KeyRound, LifeBuoy, MonitorDown, Pause, Play, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { api, ApiError, serverMeta, type Domain, type ServerMeta, can } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { InfoButton } from "@/components/InfoButton";
import { incoming, MailAppSetup, NO_MAIL_HOSTS, outgoing } from "./MailAppSetup";

interface Mailbox { id: string; address: string; local_part: string; name: string; quota_mb: number; status: "active" | "suspended"; created_at: string; password_changed_at: string; /** Masked, like r•••@gmail.com. */ recovery_email: string | null; recovery_pending: string | null; domain_id: string; domain: string }
interface Alias { id: string; address: string; destinations: string[]; created_at: string; domain_id: string; domain: string }
const gb = (mb: number) => (mb >= 1024 ? `${+(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
const QUOTAS = [1024, 2048, 5120, 10240, 25600, 51200];

function Secret({ title, value, notice, onSetup, onClose }: { title: string; value: string; notice: string; onSetup: () => void; onClose: () => void }) {
  const { notify } = useStore();
  const copy = async () => { try { await navigator.clipboard.writeText(value); notify("Copied"); } catch { notify("Copy isn't available here. Select the text instead."); } };
  return (
    <div role="alert" className="glass p-4 mt-3 grid gap-2" style={{ borderColor: "var(--accent-2)" }}>
      <b>{title}</b>
      <div className="flex gap-2 items-center"><code className="mono text-[15px] break-all flex-1">{value}</code><button className="icon-btn" aria-label="Copy password" onClick={copy}><Copy size={14} /></button></div>
      <span className="text-[13px]" style={{ color: "var(--warn)" }}>{notice}</span>
      <div className="flex gap-2 flex-wrap"><button className="btn btn-sm" onClick={onSetup}><MonitorDown size={14} /> Set up a mail app</button>
        <button className="btn btn-sm" onClick={onClose}>I've passed it on safely</button></div>
    </div>
  );
}

/** Domains that can't have addresses yet: why, the record that proves ownership, and a button to check it again. */
function UnprovedDomains({ domains, canCheck, onChecked }: { domains: Domain[]; canCheck: boolean; onChecked: (d: Domain) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<{ id: string; message: string } | null>(null);
  const check = async (d: Domain) => {
    setBusy(d.id); setErr(null);
    try {
      const r = await api<Domain>("POST", `/orgs/${orgId}/domains/${d.id}/check`);
      onChecked(r); notify(r.verified ? `${r.name} is ready. You can add addresses on it now.` : `${r.name} isn't proved yet.`);
    } catch (e) { setErr({ id: d.id, message: (e as ApiError).message }); } finally { setBusy(null); }
  };
  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); notify("Copied"); } catch { notify("Copy isn't available here. Select the text instead."); } };
  return (
    <section className="glass p-4 mt-4 grid gap-3" aria-label="Domains that need proof of ownership">
      <div><b>{domains.length === 1 ? "1 domain can't have addresses yet" : `${domains.length} domains can't have addresses yet`}</b>
        <p className="m-0 text-[14px] muted">SampMail first needs to see a DNS record that proves you own the domain. Once it does, the domain appears in the list for new addresses.</p></div>
      {domains.map((d) => {
        const rec = d.records.find((r) => r.purpose === "ownership");
        const last = d.lastCheck?.find((c) => c.id === "ownership");
        return (
          <div key={d.id} className="rounded-[16px] border border-[var(--border)] p-3 grid gap-2" style={{ background: "var(--surface)" }}>
            <div className="flex items-center gap-2 flex-wrap"><b className="flex-1 break-all">{d.name}</b>
              {canCheck && <button className="btn btn-sm" onClick={() => check(d)} disabled={busy !== null} aria-label={`Check ${d.name} now`}><RefreshCw size={14} className={busy === d.id ? "animate-spin" : ""} /> {busy === d.id ? "Checking…" : "Check now"}</button>}</div>
            <span className="text-[14px]">{last ? last.message : "Ownership hasn't been checked yet."}</span>
            {rec && <div className="flex items-center gap-2 text-[13px]"><span className="flex-1 min-w-0"><span className="muted">{rec.type} record at </span><span className="mono break-all">{rec.host}</span><span className="muted"> with the value </span><span className="mono break-all">{rec.value}</span></span>
              <button className="icon-btn" aria-label={`Copy the ownership value for ${d.name}`} onClick={() => copy(rec.value)}><Copy size={14} /></button></div>}
            {err?.id === d.id && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
          </div>);
      })}
      {!canCheck && <span className="text-[13px] muted">Ask someone who manages domains in your organisation to check them.</span>}
    </section>
  );
}

/** Where Create New asks for the Aliases tab. */
export const ACCOUNTS_TAB_KEY = "sampmail.accountsTab";

/** Real mailboxes and aliases on the organisation's verified domains (live mode). `create`: open the new mailbox form. */
export function LiveAccounts({ create = false }: { create?: boolean }) {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const canManage = can(org, "mailboxes.manage");
  const [boxes, setBoxes] = useState<Mailbox[] | null>(null);
  const [aliases, setAliases] = useState<Alias[]>([]);
  const [allDomains, setAllDomains] = useState<Domain[]>([]);
  const domains = allDomains.filter((d) => d.verified), unproved = allDomains.filter((d) => !d.verified);
  const [meta, setMeta] = useState<ServerMeta | null>(null);
  const [tab, setTab] = useState<"boxes" | "aliases" | "connect">("boxes");
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(create);
  useEffect(() => {
    try { if (sessionStorage.getItem(ACCOUNTS_TAB_KEY) === "aliases") setTab("aliases"); sessionStorage.removeItem(ACCOUNTS_TAB_KEY); } catch { /* ignore */ }
  }, []);
  const [secret, setSecret] = useState<{ title: string; value: string; notice: string; box: { address: string; name: string } } | null>(null);
  const [setup, setSetup] = useState<{ address: string; name: string } | null>(null);
  const [recovery, setRecovery] = useState<Mailbox | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [b, a, d] = await Promise.all([
        api<Mailbox[]>("GET", `/orgs/${orgId}/mailboxes`), api<Alias[]>("GET", `/orgs/${orgId}/aliases`), api<Domain[]>("GET", `/orgs/${orgId}/domains`),
      ]);
      setBoxes(b); setAliases(a); setAllDomains(d); setLoadErr(null);
    } catch (e) { setLoadErr((e as ApiError).message); }
  }, [orgId]);
  useEffect(() => { void load(); serverMeta().then(setMeta).catch(() => setMeta(null)); }, [load]);

  const act = async (fn: () => Promise<unknown>, msg: string) => { try { await fn(); notify(msg); void load(); } catch (e) { notify((e as ApiError).message); } };
  const resetPw = async (m: Mailbox) => {
    try {
      const r = await api<{ password: string; notice: string }>("POST", `/orgs/${orgId}/mailboxes/${m.id}/password`, {});
      setSecret({ title: `New password for ${m.address}`, value: r.password, notice: r.notice, box: m }); void load();
    } catch (e) { notify((e as ApiError).message); }
  };
  const shown = boxes?.filter((b) => `${b.address} ${b.name}`.toLowerCase().includes(q.trim().toLowerCase())) ?? null;

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><h1 className="text-[32px] font-extrabold">Email Accounts</h1><InfoButton id="create-email" /><span className="chip tone-ok"><span className="dot" /> Live</span></div>
      <p className="muted mt-1">Mailboxes people sign in to, and aliases that forward to them, on your verified domains.</p>

      <div className="tabs mt-5" role="tablist" aria-label="Email account sections">
        {([["boxes", `Mailboxes${boxes ? ` (${boxes.length})` : ""}`], ["aliases", `Aliases (${aliases.length})`], ["connect", "Mail app settings"]] as const).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}</button>))}
      </div>

      {loadErr && <div role="alert" className="glass p-4 mt-4 tone-danger">{loadErr}</div>}
      {secret && <Secret {...secret} onSetup={() => setSetup(secret.box)} onClose={() => setSecret(null)} />}
      {setup && <MailAppSetup key={setup.address} box={setup} hosts={meta?.mailboxes ?? null} onClose={() => setSetup(null)} />}
      {recovery && <RecoveryEmail key={recovery.id} box={recovery} onClose={() => setRecovery(null)} onSaved={(m) => { setRecovery(m); void load(); }} />}
      {canManage && allDomains.length === 0 && boxes !== null && <div className="glass p-4 mt-4 text-[14px]">Add a domain under <a href="#domains" className="underline">Domains</a> first. Addresses can only be created on domains you've proved you own.</div>}
      {canManage && tab !== "connect" && unproved.length > 0 && <UnprovedDomains domains={unproved} canCheck={can(org, "domains.manage")} onChecked={(d) => setAllDomains((l) => l.map((x) => (x.id === d.id ? d : x)))} />}

      {tab === "boxes" && (
        <>
          <div className="flex gap-2 mt-4 flex-wrap">
            <div className="relative flex-1 min-w-[200px]"><label htmlFor="mb-q" className="sr-only">Search mailboxes</label>
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 muted" aria-hidden="true" />
              <input id="mb-q" className="input pl-9" placeholder="Search by name or address" value={q} onChange={(e) => setQ(e.target.value)} /></div>
            {canManage && domains.length > 0 && !adding && <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus size={16} /> New mailbox</button>}
          </div>
          {canManage && domains.length > 0 && adding && <NewMailbox domains={domains} unproved={unproved} canRecover={!!meta?.passwordResetByEmail} onDone={(r) => { setAdding(false); if (r) { if (r.recoveryProblem) notify(`${r.address} was created, but: ${r.recoveryProblem}`); if (r.password) setSecret({ title: `Password for ${r.address}`, value: r.password, notice: r.notice!, box: r }); else notify(`${r.address} created.`); void load(); } }} />}
          <div className="glass p-3 mt-3 scroll-x">
            {shown === null ? <span className="muted" role="status">Loading mailboxes…</span> : shown.length === 0 ? <span className="muted">{boxes?.length ? "No matches." : "No mailboxes yet."}</span> : (
              <table className="w-full text-[14px] border-collapse">
                <thead><tr className="text-left muted text-[13px]"><th className="py-1 pr-3">Mailbox</th><th className="pr-3">Storage</th><th className="pr-3">Status</th><th className="pr-3">Password changed</th><th /></tr></thead>
                <tbody>{shown.map((m) => (
                  <tr key={m.id} className="border-t border-[var(--border)]">
                    <td className="py-2 pr-3"><b>{m.name}</b><span className="block text-[13px] muted break-all">{m.address}</span></td>
                    <td className="pr-3">{canManage ? (
                      <><label htmlFor={`q-${m.id}`} className="sr-only">Storage for {m.address}</label>
                        <select id={`q-${m.id}`} className="input w-auto py-1" value={m.quota_mb} onChange={(e) => act(() => api("PATCH", `/orgs/${orgId}/mailboxes/${m.id}`, { quotaMb: Number(e.target.value) }), `Storage for ${m.address} changed.`)}>
                          {[...new Set([...QUOTAS, m.quota_mb])].sort((a, b) => a - b).map((x) => <option key={x} value={x}>{gb(x)}</option>)}
                        </select></>) : gb(m.quota_mb)}</td>
                    <td className="pr-3">{m.status === "active" ? <span className="chip tone-ok">Active</span> : <span className="chip tone-warn">Suspended</span>}</td>
                    <td className="pr-3 whitespace-nowrap">{new Date(m.password_changed_at).toLocaleDateString()}</td>
                    <td className="whitespace-nowrap">
                      <span className="flex gap-1 justify-end">
                        {m.status === "active" && <button className="btn btn-sm" onClick={() => setSetup(m)} aria-label={`Set up a mail app for ${m.address}`}><MonitorDown size={14} /> Mail apps</button>}
                        {canManage && <>
                        <button className="btn btn-sm" onClick={() => resetPw(m)} aria-label={`New password for ${m.address}`}><KeyRound size={14} /> New password</button>
                        {meta?.passwordResetByEmail && <button className="btn btn-sm" onClick={() => setRecovery(m)} aria-label={`Recovery email for ${m.address}`}><LifeBuoy size={14} /> Recovery</button>}
                        {m.status === "active"
                          ? <button className="btn btn-sm" onClick={() => act(() => api("PATCH", `/orgs/${orgId}/mailboxes/${m.id}`, { status: "suspended" }), `${m.address} suspended. It can't sign in or receive mail.`)} aria-label={`Suspend ${m.address}`}><Pause size={14} /> Suspend</button>
                          : <button className="btn btn-sm" onClick={() => act(() => api("PATCH", `/orgs/${orgId}/mailboxes/${m.id}`, { status: "active" }), `${m.address} is active again.`)} aria-label={`Reactivate ${m.address}`}><Play size={14} /> Reactivate</button>}
                        <DeleteButton label={m.address} onConfirm={() => act(() => api("DELETE", `/orgs/${orgId}/mailboxes/${m.id}`), `${m.address} deleted. Stored mail stays on the mail server until the hosting team removes it.`)} />
                        </>}
                      </span></td>
                  </tr>))}</tbody>
              </table>)}
          </div>
        </>
      )}

      {tab === "aliases" && <Aliases aliases={aliases} domains={domains} canManage={canManage} reload={load} />}

      {tab === "connect" && (
        <section className="glass p-4 mt-4 grid gap-3 text-[14px]" aria-label="Mail app settings">
          {meta?.mailboxes ? (
            <>
              <p className="m-0">Use these in Outlook, Apple Mail, Thunderbird or a phone. The username is the full email address.</p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 m-0">
                <dt className="muted">Incoming (IMAP)</dt><dd className="m-0 mono">{incoming(meta.mailboxes)}</dd>
                <dt className="muted">Outgoing (SMTP)</dt><dd className="m-0 mono">{outgoing(meta.mailboxes)}</dd>
                <dt className="muted">Username</dt><dd className="m-0">The full address, like <span className="mono">{boxes?.[0]?.address ?? "name@yourdomain.com"}</span></dd>
                <dt className="muted">Password</dt><dd className="m-0">The mailbox password (not the SampMail sign-in password)</dd>
              </dl>
              <p className="m-0 muted text-[13px]">Webmail inside SampMail is coming next. Until then, use a mail app.</p>
            </>
          ) : <p className="m-0 muted">{NO_MAIL_HOSTS}</p>}
        </section>
      )}
    </div>
  );
}

function DeleteButton({ label, onConfirm }: { label: string; onConfirm: () => void }) {
  const [sure, setSure] = useState(false);
  if (!sure) return <button className="btn btn-sm" onClick={() => setSure(true)} aria-label={`Delete ${label}`}><Trash2 size={14} /></button>;
  return (
    <span className="flex gap-1">
      <button className="btn btn-sm tone-danger" onClick={() => { setSure(false); onConfirm(); }}>Delete {label}?</button>
      <button className="icon-btn" aria-label="Keep it" onClick={() => setSure(false)}><X size={14} /></button>
    </span>
  );
}

/** The address a person's reset link goes to when they forget this mailbox's password. */
function RecoveryEmail({ box, onSaved, onClose }: { box: Mailbox; onSaved: (m: Mailbox) => void; onClose: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [email, setEmail] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const path = `/orgs/${orgId}/mailboxes/${box.id}/recovery-email`;
  const act = async (fn: () => Promise<Mailbox>, msg: string) => { setBusy(true); setErr(null); try { onSaved(await fn()); setEmail(""); notify(msg); } catch (e) { setErr(e as ApiError); } finally { setBusy(false); } };
  return (
    <form className="glass p-4 mt-3 grid gap-3" noValidate aria-label={`Recovery email for ${box.address}`} onSubmit={(e) => { e.preventDefault(); void act(() => api<Mailbox>("PUT", path, { email: email.trim() }), "Confirmation link sent."); }}>
      <div className="flex items-center"><b className="flex-1 break-all">Recovery email for {box.address}</b><button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
      <p className="m-0 text-[14px] muted">If {box.name} forgets this mailbox's password, the link to choose a new one goes here. It must be an address they can open without this mailbox.</p>
      {box.recovery_email && <div className="text-[14px]"><span className="chip tone-ok">In use</span> {box.recovery_email}</div>}
      {box.recovery_pending && <div className="text-[14px]"><span className="chip tone-warn">Waiting</span> {box.recovery_pending} <span className="muted">starts working once the link sent there is opened (within 48 hours).</span></div>}
      <div className="field max-w-[420px]"><label htmlFor="mb-rec">{box.recovery_email || box.recovery_pending ? "New recovery email" : "Recovery email"}</label>
        <input id="mb-rec" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="their.own@gmail.com" />
        {err && <span role="alert" className="text-[13px] tone-danger">{err.field("email") ?? err.message}</span>}</div>
      <div className="flex gap-2 flex-wrap">
        <button className="btn btn-primary" type="submit" disabled={busy || !email.trim()}>Send confirmation link</button>
        {(box.recovery_email || box.recovery_pending) && <button className="btn" type="button" disabled={busy} onClick={() => void act(() => api<Mailbox>("DELETE", path), "Recovery email removed.")}><Trash2 size={14} /> Remove</button>}
      </div>
    </form>
  );
}

type Created = Mailbox & { password?: string; notice?: string; recoveryProblem?: string };
function NewMailbox({ domains, unproved, canRecover, onDone }: { domains: Domain[]; unproved: Domain[]; canRecover: boolean; onDone: (r: Created | null) => void }) {
  const { orgId } = useSession();
  const [f, setF] = useState({ name: "", localPart: "", domainId: domains[0]?.id ?? "", quotaMb: 5120, own: false, password: "", recoveryEmail: "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<Created>("POST", `/orgs/${orgId}/mailboxes`, { name: f.name, localPart: f.localPart, domainId: f.domainId, quotaMb: f.quotaMb, ...(f.own ? { password: f.password } : {}), ...(canRecover && f.recoveryEmail.trim() ? { recoveryEmail: f.recoveryEmail.trim() } : {}) });
      onDone(r);
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const fe = (k: string) => err?.field(k);
  return (
    <form onSubmit={submit} data-tour="new-mailbox" className="glass p-4 mt-3 grid gap-3" noValidate aria-label="New mailbox">
      <div className="flex items-center"><b className="flex-1">New mailbox</b><button type="button" className="icon-btn" aria-label="Cancel" onClick={() => onDone(null)}><X size={16} /></button></div>
      <div className="grid sm:grid-cols-2 gap-3">
        <div className="field"><label htmlFor="mb-name">Person's name</label><input id="mb-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Anita Rao" />{fe("name") && <span className="text-[13px] tone-danger">{fe("name")}</span>}</div>
        <div className="field"><label htmlFor="mb-local">Address</label>
          <div className="flex items-center gap-1"><input id="mb-local" className="input flex-1 min-w-0" value={f.localPart} onChange={(e) => setF({ ...f, localPart: e.target.value })} placeholder="anita" aria-describedby="mb-at" />
            <span id="mb-at" className="muted">@</span>
            <label htmlFor="mb-domain" className="sr-only">Domain</label>
            <select id="mb-domain" className="input w-auto max-w-[60%] min-w-0" value={f.domainId} onChange={(e) => setF({ ...f, domainId: e.target.value })}>{domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}{unproved.map((d) => <option key={d.id} value={d.id} disabled>{d.name} (ownership not proved)</option>)}</select></div>
          {fe("localPart") && <span className="text-[13px] tone-danger">{fe("localPart")}</span>}</div>
        <div className="field"><label htmlFor="mb-quota">Storage</label><select id="mb-quota" className="input" value={f.quotaMb} onChange={(e) => setF({ ...f, quotaMb: Number(e.target.value) })}>{QUOTAS.map((x) => <option key={x} value={x}>{gb(x)}</option>)}</select>{fe("quotaMb") && <span role="alert" className="text-[13px] tone-danger">{fe("quotaMb")}</span>}</div>
        <div className="field"><span className="font-semibold text-[14px]">Password</span>
          <label className="flex items-center gap-2 text-[14px]"><input type="radio" name="pw" checked={!f.own} onChange={() => setF({ ...f, own: false })} /> Make a strong one for me (shown once)</label>
          <label className="flex items-center gap-2 text-[14px]"><input type="radio" name="pw" checked={f.own} onChange={() => setF({ ...f, own: true })} /> I'll type one</label>
          {f.own && <><label htmlFor="mb-pw" className="sr-only">Mailbox password</label><input id="mb-pw" className="input" type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />{fe("password") && <span className="text-[13px] tone-danger">{fe("password")}</span>}</>}
        </div>
        {canRecover && <div className="field"><label htmlFor="mb-recovery">Recovery email (optional)</label><input id="mb-recovery" className="input" type="email" value={f.recoveryEmail} onChange={(e) => setF({ ...f, recoveryEmail: e.target.value })} placeholder="their.own@gmail.com" aria-describedby="mb-recovery-help" />
          <span id="mb-recovery-help" className="text-[13px] muted">If they forget the password, the link to choose a new one goes here. We send a link there first to confirm it.</span>{fe("recoveryEmail") && <span className="text-[13px] tone-danger">{fe("recoveryEmail")}</span>}</div>}
      </div>
      {err && !err.fields.length && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
      <button className="btn btn-primary justify-self-start" type="submit" disabled={busy || !f.name.trim() || !f.localPart.trim()}>{busy ? "Creating…" : "Create mailbox"}</button>
    </form>
  );
}

function Aliases({ aliases, domains, canManage, reload }: { aliases: Alias[]; domains: Domain[]; canManage: boolean; reload: () => Promise<void> }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ localPart: "", domainId: domains[0]?.id ?? "", destinations: "" });
  const [err, setErr] = useState<ApiError | null>(null);
  useEffect(() => { if (!f.domainId && domains[0]) setF((x) => ({ ...x, domainId: domains[0].id })); }, [domains, f.domainId]);
  const add = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      const a = await api<Alias>("POST", `/orgs/${orgId}/aliases`, { localPart: f.localPart, domainId: f.domainId, destinations: f.destinations.split(/[\s,;]+/).filter(Boolean) });
      notify(`${a.address} now forwards to ${a.destinations.length} address${a.destinations.length === 1 ? "" : "es"}.`); setF({ ...f, localPart: "", destinations: "" }); void reload();
    } catch (x) { setErr(x as ApiError); }
  };
  const remove = async (a: Alias) => { try { await api("DELETE", `/orgs/${orgId}/aliases/${a.id}`); notify(`${a.address} removed.`); void reload(); } catch (x) { notify((x as ApiError).message); } };
  return (
    <>
      {canManage && domains.length > 0 && (
        <form onSubmit={add} className="glass p-4 mt-4 grid gap-3" noValidate aria-label="New alias">
          <p className="m-0 text-[14px] muted">An alias has no mailbox of its own: mail to it goes to the addresses you list. Good for sales@, support@ and postmaster@.</p>
          <div className="grid sm:grid-cols-[1fr_1.4fr_auto] gap-2 items-start">
            <div className="field"><label htmlFor="al-local">Alias</label>
              <div className="flex items-center gap-1"><input id="al-local" className="input flex-1" value={f.localPart} onChange={(e) => setF({ ...f, localPart: e.target.value })} placeholder="support" />
                <span className="muted">@</span><label htmlFor="al-domain" className="sr-only">Domain</label>
                <select id="al-domain" className="input w-auto" value={f.domainId} onChange={(e) => setF({ ...f, domainId: e.target.value })}>{domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
              {err?.field("localPart") && <span className="text-[13px] tone-danger">{err.field("localPart")}</span>}</div>
            <div className="field"><label htmlFor="al-dest">Delivers to</label><input id="al-dest" className="input" value={f.destinations} onChange={(e) => setF({ ...f, destinations: e.target.value })} placeholder="anita@…, ravi@…" />
              {(err?.fields.find((x) => x.field.startsWith("destinations"))?.problem) && <span className="text-[13px] tone-danger">{err.fields.find((x) => x.field.startsWith("destinations"))!.problem}</span>}</div>
            <button className="btn btn-primary sm:mt-[26px]" type="submit" disabled={!f.localPart.trim() || !f.destinations.trim()}><Plus size={14} /> Add alias</button>
          </div>
          {err && !err.fields.length && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
        </form>
      )}
      <div className="glass p-3 mt-3 scroll-x">
        {aliases.length === 0 ? <span className="muted">No aliases yet.</span> : (
          <table className="w-full text-[14px] border-collapse">
            <thead><tr className="text-left muted text-[13px]"><th className="py-1 pr-3">Alias</th><th className="pr-3">Delivers to</th><th /></tr></thead>
            <tbody>{aliases.map((a) => (
              <tr key={a.id} className="border-t border-[var(--border)]"><td className="py-2 pr-3 break-all"><b>{a.address}</b></td><td className="pr-3 text-[13px] break-all">{a.destinations.join(", ")}</td>
                <td>{canManage && <DeleteButton label={a.address} onConfirm={() => void remove(a)} />}</td></tr>))}</tbody>
          </table>)}
      </div>
    </>
  );
}
