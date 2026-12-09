"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Copy, KeyRound, Pause, Play, Plus, Search, Trash2, X } from "lucide-react";
import { api, ApiError, serverMeta, type Domain, type ServerMeta } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { InfoButton } from "@/components/InfoButton";

interface Mailbox { id: string; address: string; local_part: string; name: string; quota_mb: number; status: "active" | "suspended"; created_at: string; password_changed_at: string; domain_id: string; domain: string }
interface Alias { id: string; address: string; destinations: string[]; created_at: string; domain_id: string; domain: string }
const gb = (mb: number) => (mb >= 1024 ? `${+(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
const QUOTAS = [1024, 2048, 5120, 10240, 25600, 51200];

function Secret({ title, value, notice, onClose }: { title: string; value: string; notice: string; onClose: () => void }) {
  const { notify } = useStore();
  const copy = async () => { try { await navigator.clipboard.writeText(value); notify("Copied"); } catch { notify("Copy isn't available here. Select the text instead."); } };
  return (
    <div role="alert" className="glass p-4 mt-3 grid gap-2" style={{ borderColor: "var(--accent-2)" }}>
      <b>{title}</b>
      <div className="flex gap-2 items-center"><code className="mono text-[15px] break-all flex-1">{value}</code><button className="icon-btn" aria-label="Copy password" onClick={copy}><Copy size={14} /></button></div>
      <span className="text-[13px]" style={{ color: "var(--warn)" }}>{notice}</span>
      <button className="btn btn-sm justify-self-start" onClick={onClose}>I've passed it on safely</button>
    </div>
  );
}

/** Real mailboxes and aliases on the organisation's verified domains (live mode). */
export function LiveAccounts() {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const canManage = org?.role === "owner" || org?.role === "admin";
  const [boxes, setBoxes] = useState<Mailbox[] | null>(null);
  const [aliases, setAliases] = useState<Alias[]>([]);
  const [domains, setDomains] = useState<Domain[]>([]);
  const [meta, setMeta] = useState<ServerMeta | null>(null);
  const [tab, setTab] = useState<"boxes" | "aliases" | "connect">("boxes");
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ title: string; value: string; notice: string } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [b, a, d] = await Promise.all([
        api<Mailbox[]>("GET", `/orgs/${orgId}/mailboxes`), api<Alias[]>("GET", `/orgs/${orgId}/aliases`), api<Domain[]>("GET", `/orgs/${orgId}/domains`),
      ]);
      setBoxes(b); setAliases(a); setDomains(d.filter((x) => x.verified)); setLoadErr(null);
    } catch (e) { setLoadErr((e as ApiError).message); }
  }, [orgId]);
  useEffect(() => { void load(); serverMeta().then(setMeta).catch(() => setMeta(null)); }, [load]);

  const act = async (fn: () => Promise<unknown>, msg: string) => { try { await fn(); notify(msg); void load(); } catch (e) { notify((e as ApiError).message); } };
  const resetPw = async (m: Mailbox) => {
    try {
      const r = await api<{ password: string; notice: string }>("POST", `/orgs/${orgId}/mailboxes/${m.id}/password`, {});
      setSecret({ title: `New password for ${m.address}`, value: r.password, notice: r.notice }); void load();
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
      {secret && <Secret {...secret} onClose={() => setSecret(null)} />}
      {canManage && domains.length === 0 && boxes !== null && <div className="glass p-4 mt-4 text-[14px]">Prove you own a domain under <a href="#domains" className="underline">Domains</a> first. Addresses can only be created on verified domains.</div>}

      {tab === "boxes" && (
        <>
          <div className="flex gap-2 mt-4 flex-wrap">
            <div className="relative flex-1 min-w-[200px]"><label htmlFor="mb-q" className="sr-only">Search mailboxes</label>
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 muted" aria-hidden="true" />
              <input id="mb-q" className="input pl-9" placeholder="Search by name or address" value={q} onChange={(e) => setQ(e.target.value)} /></div>
            {canManage && domains.length > 0 && !adding && <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus size={16} /> New mailbox</button>}
          </div>
          {adding && <NewMailbox domains={domains} onDone={(r) => { setAdding(false); if (r) { if (r.password) setSecret({ title: `Password for ${r.address}`, value: r.password, notice: r.notice! }); else notify(`${r.address} created.`); void load(); } }} />}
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
                    <td className="whitespace-nowrap">{canManage && (
                      <span className="flex gap-1 justify-end">
                        <button className="btn btn-sm" onClick={() => resetPw(m)} aria-label={`New password for ${m.address}`}><KeyRound size={14} /> New password</button>
                        {m.status === "active"
                          ? <button className="btn btn-sm" onClick={() => act(() => api("PATCH", `/orgs/${orgId}/mailboxes/${m.id}`, { status: "suspended" }), `${m.address} suspended. It can't sign in or receive mail.`)} aria-label={`Suspend ${m.address}`}><Pause size={14} /> Suspend</button>
                          : <button className="btn btn-sm" onClick={() => act(() => api("PATCH", `/orgs/${orgId}/mailboxes/${m.id}`, { status: "active" }), `${m.address} is active again.`)} aria-label={`Reactivate ${m.address}`}><Play size={14} /> Reactivate</button>}
                        <DeleteButton label={m.address} onConfirm={() => act(() => api("DELETE", `/orgs/${orgId}/mailboxes/${m.id}`), `${m.address} deleted. Stored mail stays on the mail server until the hosting team removes it.`)} />
                      </span>)}</td>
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
                <dt className="muted">Incoming (IMAP)</dt><dd className="m-0 mono">{meta.mailboxes.imapHost}, port 993, SSL/TLS</dd>
                <dt className="muted">Outgoing (SMTP)</dt><dd className="m-0 mono">{meta.mailboxes.smtpHost}, port 587, STARTTLS</dd>
                <dt className="muted">Username</dt><dd className="m-0">The full address, like <span className="mono">{boxes?.[0]?.address ?? "name@yourdomain.com"}</span></dd>
                <dt className="muted">Password</dt><dd className="m-0">The mailbox password (not the SampMail sign-in password)</dd>
              </dl>
              <p className="m-0 muted text-[13px]">Webmail inside SampMail is coming next. Until then, use a mail app.</p>
            </>
          ) : <p className="m-0 muted">The mail server addresses haven't been set on this server yet (MAIL_IMAP_HOST and MAIL_SMTP_HOST). Your administrator can add them.</p>}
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

function NewMailbox({ domains, onDone }: { domains: Domain[]; onDone: (r: (Mailbox & { password?: string; notice?: string }) | null) => void }) {
  const { orgId } = useSession();
  const [f, setF] = useState({ name: "", localPart: "", domainId: domains[0]?.id ?? "", quotaMb: 5120, own: false, password: "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<Mailbox & { password?: string; notice?: string }>("POST", `/orgs/${orgId}/mailboxes`, { name: f.name, localPart: f.localPart, domainId: f.domainId, quotaMb: f.quotaMb, ...(f.own ? { password: f.password } : {}) });
      onDone(r);
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const fe = (k: string) => err?.field(k);
  return (
    <form onSubmit={submit} className="glass p-4 mt-3 grid gap-3" noValidate aria-label="New mailbox">
      <div className="flex items-center"><b className="flex-1">New mailbox</b><button type="button" className="icon-btn" aria-label="Cancel" onClick={() => onDone(null)}><X size={16} /></button></div>
      <div className="grid sm:grid-cols-2 gap-3">
        <div className="field"><label htmlFor="mb-name">Person's name</label><input id="mb-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Anita Rao" />{fe("name") && <span className="text-[13px] tone-danger">{fe("name")}</span>}</div>
        <div className="field"><label htmlFor="mb-local">Address</label>
          <div className="flex items-center gap-1"><input id="mb-local" className="input flex-1" value={f.localPart} onChange={(e) => setF({ ...f, localPart: e.target.value })} placeholder="anita" aria-describedby="mb-at" />
            <span id="mb-at" className="muted">@</span>
            <label htmlFor="mb-domain" className="sr-only">Domain</label>
            <select id="mb-domain" className="input w-auto" value={f.domainId} onChange={(e) => setF({ ...f, domainId: e.target.value })}>{domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
          {fe("localPart") && <span className="text-[13px] tone-danger">{fe("localPart")}</span>}</div>
        <div className="field"><label htmlFor="mb-quota">Storage</label><select id="mb-quota" className="input" value={f.quotaMb} onChange={(e) => setF({ ...f, quotaMb: Number(e.target.value) })}>{QUOTAS.map((x) => <option key={x} value={x}>{gb(x)}</option>)}</select></div>
        <div className="field"><span className="font-semibold text-[14px]">Password</span>
          <label className="flex items-center gap-2 text-[14px]"><input type="radio" name="pw" checked={!f.own} onChange={() => setF({ ...f, own: false })} /> Make a strong one for me (shown once)</label>
          <label className="flex items-center gap-2 text-[14px]"><input type="radio" name="pw" checked={f.own} onChange={() => setF({ ...f, own: true })} /> I'll type one</label>
          {f.own && <><label htmlFor="mb-pw" className="sr-only">Mailbox password</label><input id="mb-pw" className="input" type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />{fe("password") && <span className="text-[13px] tone-danger">{fe("password")}</span>}</>}
        </div>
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
