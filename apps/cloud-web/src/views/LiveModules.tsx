"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Copy, Pause, Play, Plus, RefreshCw, Search, Send, Trash2, X } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import {
  api, ApiError, API_URL, serverMeta, type ServerMeta,
  type ApiKey, type MailModule, type MailTemplate, type MessageDetail, type MessageRow, type MessageStatus, type Suppression, type WebhookDelivery, can } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";
import { LiveSampledge } from "./LiveSampledge";

/**
 * Live module mailer (SampMail Core): every Sampledge module that sends email through Core, with its keys,
 * templates, webhook, message log and test sends. Everything here talks to the real API.
 */

const TONE: Record<MessageStatus, string> = {
  queued: "tone-info", sending: "tone-info", deferred: "tone-warn", accepted: "tone-ok", failed: "tone-danger",
  expired: "tone-warn", suppressed: "tone-warn", bounced: "tone-danger", complained: "tone-danger", cancelled: "",
};
const PLAIN_STATUS: Record<MessageStatus, string> = {
  queued: "Waiting to send", sending: "Sending", deferred: "Retrying later", accepted: "Accepted by relay", failed: "Failed",
  expired: "Expired, not sent", suppressed: "Not sent (suppressed)", bounced: "Bounced", complained: "Marked as spam", cancelled: "Cancelled, not sent",
};
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : "never");
const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";

function useCopy() {
  const { notify } = useStore();
  return async (t: string) => { try { await navigator.clipboard.writeText(t); notify("Copied"); } catch { notify("Copy isn't available here. Select the text instead."); } };
}

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <div className="field grid gap-1">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && !error && <span className="text-[12px] faint">{hint}</span>}
      {error && <span id={`${id}-err`} className="text-[13px] tone-danger">{error}</span>}
    </div>
  );
}

/** Shown once after creating a key or a webhook: the secret can't be fetched again. */
function OnceSecret({ label, value, notice, onClose }: { label: string; value: string; notice: string; onClose: () => void }) {
  const copy = useCopy();
  return (
    <div role="alert" className="rounded-[16px] p-3 grid gap-2" style={{ background: "var(--surface)", border: "1px solid var(--accent-2)" }}>
      <b>{label}</b>
      <div className="flex gap-2 items-center"><code className="mono text-[13px] break-all flex-1">{value}</code>
        <button className="icon-btn" aria-label={`Copy ${label}`} onClick={() => copy(value)}><Copy size={14} /></button></div>
      <span className="text-[13px]" style={{ color: "var(--warn)" }}>{notice}</span>
      <button className="btn btn-sm justify-self-start" onClick={onClose}>I've stored it safely</button>
    </div>
  );
}

export function LiveModules() {
  const { orgId, org } = useSession();
  const canManage = can(org, "modules.manage");
  const [mods, setMods] = useState<MailModule[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState<"modules" | "sampledge" | "suppressions">("modules");
  const [isCore, setIsCore] = useState(false);
  useEffect(() => { serverMeta().then((m) => setIsCore(m.product === "core")).catch(() => setIsCore(false)); }, []);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      const list = await api<MailModule[]>("GET", `/orgs/${orgId}/modules`);
      setMods(list);
      setSel((s) => (s && list.some((m) => m.id === s) ? s : list[0]?.id ?? null));
      setLoadErr(null);
    } catch (e) { setLoadErr(errText(e)); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  const m = mods?.find((x) => x.id === sel) ?? null;
  const replace = (u: MailModule) => setMods((l) => (l ?? []).map((x) => (x.id === u.id ? { ...x, ...u } : x)));

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Transactional Emails</h1><InfoButton id="transactional" />
        <span className="chip tone-ok"><span className="dot" /> Live</span>
      </div>
      <p className="muted mt-1">Each application that sends through SampMail is a module: its own sender, limits, keys, templates and webhook. "Accepted" means the relay took the message, not that it reached the inbox.</p>

      <div className="tabs mt-5" role="tablist" aria-label="Transactional sections">
        <button role="tab" aria-selected={view === "modules"} className="tab" onClick={() => setView("modules")}>Modules</button>
        {isCore && <button role="tab" aria-selected={view === "sampledge"} className="tab" onClick={() => setView("sampledge")}>Sampledge products</button>}
        <button role="tab" aria-selected={view === "suppressions"} className="tab" onClick={() => setView("suppressions")}>Suppression list</button>
      </div>

      {view === "sampledge" ? <LiveSampledge canManage={canManage} onOpenModule={(id) => { setView("modules"); setCreating(false); setSel(id); void load(); }} /> : view === "suppressions" ? <Suppressions canManage={canManage} /> : (
        <>
          {loadErr && <div role="alert" className="glass p-4 mt-4 tone-danger">{loadErr}</div>}
          {mods === null && !loadErr && <div className="glass p-6 mt-4 muted" role="status">Loading modules…</div>}
          {mods && (
            <div className="grid lg:grid-cols-[300px_1fr] gap-4 mt-4">
              <div className="grid gap-3 content-start">
                {canManage && !creating && <button className="btn btn-primary" onClick={() => setCreating(true)}><Plus size={16} /> New module</button>}
                {creating && <NewModule onDone={(nm) => { setCreating(false); if (nm) { setMods((l) => [...(l ?? []), nm]); setSel(nm.id); } }} />}
                {mods.length === 0 && !creating && <div className="glass p-6 text-center"><b>No modules yet</b><p className="muted text-[14px] mt-1">{canManage ? "Create one for each application that sends email, such as MyFrequentRewards OTP." : "An owner, admin or developer can create one."}</p></div>}
                {mods.map((x) => (
                  <button key={x.id} onClick={() => { setSel(x.id); setCreating(false); }} className="glass lum-border p-4 text-left cursor-pointer grid gap-1" style={{ borderColor: sel === x.id ? "var(--accent-2)" : undefined }} aria-pressed={sel === x.id}>
                    <span className="flex items-center gap-2"><b className="flex-1 break-all">{x.name}</b>{x.paused_at ? <span className="chip tone-warn">Paused</span> : <span className="chip tone-ok">Sending</span>}</span>
                    <span className="text-[13px] muted break-all">{x.from_email}</span>
                    <span className="text-[12px] faint">{x.sent_24h ?? 0} in the last 24 h · {x.waiting ?? 0} waiting</span>
                  </button>
                ))}
              </div>
              {m && <ModuleDetail key={m.id} m={m} canManage={canManage} onChange={replace} />}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function NewModule({ onDone }: { onDone: (m: MailModule | null) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ name: "", slug: "", fromEmail: "", fromName: "", hourlyLimit: "1000", dailyLimit: "10000" });
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((p) => ({ ...p, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const nm = await api<MailModule>("POST", `/orgs/${orgId}/modules`, { ...f, slug: f.slug || f.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), hourlyLimit: Number(f.hourlyLimit), dailyLimit: Number(f.dailyLimit) });
      notify(`${nm.name} created. Add an API key next.`);
      onDone({ ...nm, sent_24h: 0, waiting: 0 });
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const fe = (k: string) => err?.field?.(k);
  return (
    <form onSubmit={submit} className="glass p-4 grid gap-3" noValidate aria-label="New module">
      <div className="flex items-center"><b className="flex-1">New module</b><button type="button" className="icon-btn" aria-label="Cancel" onClick={() => onDone(null)}><X size={16} /></button></div>
      <Field id="nm-name" label="Name" error={fe("name")}><input id="nm-name" className="input" value={f.name} onChange={set("name")} placeholder="MyFrequentRewards OTP" /></Field>
      <Field id="nm-slug" label="Short name" hint="Lowercase, used in logs. Left empty, it's made from the name." error={fe("slug")}><input id="nm-slug" className="input" value={f.slug} onChange={set("slug")} placeholder="mfr-otp" /></Field>
      <Field id="nm-from" label="Send from" hint="Must be on a domain whose ownership is proved under Domains." error={fe("fromEmail")}><input id="nm-from" className="input" type="email" value={f.fromEmail} onChange={set("fromEmail")} placeholder="verify@yourdomain.com" /></Field>
      <Field id="nm-fromname" label="Sender name" error={fe("fromName")}><input id="nm-fromname" className="input" value={f.fromName} onChange={set("fromName")} placeholder="My Frequent Rewards" /></Field>
      <div className="grid grid-cols-2 gap-2">
        <Field id="nm-h" label="Per hour" error={fe("hourlyLimit")}><input id="nm-h" className="input" inputMode="numeric" value={f.hourlyLimit} onChange={set("hourlyLimit")} /></Field>
        <Field id="nm-d" label="Per day" error={fe("dailyLimit")}><input id="nm-d" className="input" inputMode="numeric" value={f.dailyLimit} onChange={set("dailyLimit")} /></Field>
      </div>
      {err && !err.fields.length && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
      {err && err.fields.length > 0 && <span role="alert" className="sr-only">{err.message}</span>}
      <button className="btn btn-primary" type="submit" disabled={busy || !f.name.trim() || !f.fromEmail.trim() || !f.fromName.trim()}>{busy ? "Creating…" : "Create module"}</button>
    </form>
  );
}

type Tab = "overview" | "keys" | "templates" | "messages" | "webhook" | "test";
const TABS: [Tab, string][] = [["overview", "Overview"], ["keys", "API keys"], ["templates", "Templates"], ["messages", "Message log"], ["webhook", "Webhook"], ["test", "Send a test"]];

function ModuleDetail({ m, canManage, onChange }: { m: MailModule; canManage: boolean; onChange: (m: MailModule) => void }) {
  const [tab, setTab] = useState<Tab>("overview");
  return (
    <section className="glass p-4 sm:p-5 grid gap-4 content-start min-w-0" aria-label={m.name}>
      <div><h2 className="text-[20px] font-bold break-all">{m.name}</h2><span className="text-[13px] muted mono">{m.slug} · {m.from_name} &lt;{m.from_email}&gt;</span></div>
      <div className="tabs scroll-x" role="tablist" aria-label="Module sections">
        {TABS.filter(([k]) => canManage || (k !== "test")).map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === "overview" && <Overview m={m} canManage={canManage} onChange={onChange} />}
      {tab === "keys" && <Keys m={m} canManage={canManage} />}
      {tab === "templates" && <Templates m={m} canManage={canManage} />}
      {tab === "messages" && <Messages m={m} />}
      {tab === "webhook" && <Webhook m={m} canManage={canManage} onChange={onChange} />}
      {tab === "test" && <TestSend m={m} />}
    </section>
  );
}

function Overview({ m, canManage, onChange }: { m: MailModule; canManage: boolean; onChange: (m: MailModule) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const copy = useCopy();
  const [h, setH] = useState(String(m.hourly_limit));
  const [d, setD] = useState(String(m.daily_limit));
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const patch = async (body: object, msg: string) => {
    setBusy(true); setErr(null);
    try { onChange(await api<MailModule>("PATCH", `/orgs/${orgId}/modules/${m.id}`, body)); notify(msg); }
    catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const [meta, setMeta] = useState<ServerMeta | null>(null);
  useEffect(() => { serverMeta().then(setMeta).catch(() => setMeta(null)); }, []);
  const sample = `curl -X POST ${API_URL || "https://core-api.yourdomain"}/v1/send \\\n  -H "Authorization: Bearer smk_…" -H "content-type: application/json" \\\n  -d '{"to":"user@example.com","template":"otp","vars":{"code":"482913"},"idempotency_key":"otp-<user>-<time>"}'`;
  return (
    <div className="grid gap-4">
      <div className="grid sm:grid-cols-3 gap-3">
        <Stat label="Sent in the last 24 h" value={m.sent_24h ?? 0} />
        <Stat label="Waiting or retrying" value={m.waiting ?? 0} />
        <Stat label="Status" value={m.paused_at ? `Paused ${when(m.paused_at)}` : "Sending"} />
      </div>
      {canManage && (
        <div className="flex gap-2 flex-wrap items-center">
          {m.paused_at
            ? <button className="btn btn-sm" disabled={busy} onClick={() => patch({ paused: false }, "Sending resumed. Held messages go out now.")}><Play size={14} /> Resume sending</button>
            : <button className="btn btn-sm" disabled={busy} onClick={() => patch({ paused: true }, "Paused. New sends are refused and the queue is held.")}><Pause size={14} /> Pause sending</button>}
          <span className="text-[13px] muted">Pausing refuses new sends and holds queued mail until you resume.</span>
        </div>
      )}
      <form className="grid sm:grid-cols-[1fr_1fr_auto] gap-2 items-end" onSubmit={(e) => { e.preventDefault(); void patch({ hourlyLimit: Number(h), dailyLimit: Number(d) }, "Limits saved."); }} noValidate>
        <Field id="lim-h" label="Hourly limit" error={err?.field("hourlyLimit")}><input id="lim-h" className="input" inputMode="numeric" value={h} onChange={(e) => setH(e.target.value)} disabled={!canManage} /></Field>
        <Field id="lim-d" label="Daily limit" error={err?.field("dailyLimit")}><input id="lim-d" className="input" inputMode="numeric" value={d} onChange={(e) => setD(e.target.value)} disabled={!canManage} /></Field>
        {canManage && <button className="btn" type="submit" disabled={busy || (h === String(m.hourly_limit) && d === String(m.daily_limit))}>Save limits</button>}
      </form>
      {err && !err.fields.length && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
      <div className="grid gap-1">
        <b className="text-[14px]">Sending from code</b>
        <div className="flex gap-2 items-start"><pre className="mono text-[12px] p-3 rounded-[12px] scroll-x flex-1 m-0" style={{ background: "var(--surface)" }}>{sample}</pre>
          <button className="icon-btn" aria-label="Copy example" onClick={() => copy(sample)}><Copy size={14} /></button></div>
      </div>
      <div className="grid gap-1">
        <b className="text-[14px]">Sending by SMTP</b>
        {meta?.smtpSubmission ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px] m-0">
            <dt className="muted">Server</dt><dd className="m-0 mono">{meta.smtpSubmission.host ?? "(ask your administrator)"}</dd>
            <dt className="muted">Port</dt><dd className="m-0 mono">{meta.smtpSubmission.port}</dd>
            <dt className="muted">Security</dt><dd className="m-0">{meta.smtpSubmission.starttls ? "STARTTLS (required before signing in)" : "None: this server is set up for local testing only"}</dd>
            <dt className="muted">Username</dt><dd className="m-0">Anything, such as <span className="mono">{m.slug}</span></dd>
            <dt className="muted">Password</dt><dd className="m-0">An API key of this module</dd>
          </dl>
        ) : <span className="text-[13px] muted">SMTP sending isn't switched on for this server. Use the HTTP API above.</span>}
        <span className="text-[12px] faint">Mail always goes out from {m.from_email}. Attachments aren't supported yet; up to 50 recipients per message, each logged separately.</span>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return <div className="rounded-[16px] p-3 border border-[var(--border)]" style={{ background: "var(--surface)" }}><span className="text-[12px] muted block">{label}</span><b className="text-[18px]">{value}</b></div>;
}

function Keys({ m, canManage }: { m: MailModule; canManage: boolean }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [name, setName] = useState("");
  const [ips, setIps] = useState("");
  const [sandbox, setSandbox] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const [fresh, setFresh] = useState<{ key: string; notice: string } | null>(null);
  const load = useCallback(async () => { try { setKeys(await api<ApiKey[]>("GET", `/orgs/${orgId}/modules/${m.id}/keys`)); } catch (e) { notify(errText(e)); } }, [orgId, m.id, notify]);
  useEffect(() => { void load(); }, [load]);
  const create = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      const r = await api<ApiKey & { key: string; notice: string }>("POST", `/orgs/${orgId}/modules/${m.id}/keys`, { name, allowedIps: ips.split(/[\s,]+/).filter(Boolean), sandbox });
      setFresh({ key: r.key, notice: r.notice }); setName(""); setIps(""); setSandbox(false); void load();
    } catch (x) { setErr(x as ApiError); }
  };
  const revoke = async (k: ApiKey) => {
    try { await api("DELETE", `/orgs/${orgId}/modules/${m.id}/keys/${k.id}`); notify(`Key “${k.name}” revoked. It stops working now.`); void load(); }
    catch (e) { notify(errText(e)); }
  };
  return (
    <div className="grid gap-3">
      {fresh && <OnceSecret label="New API key" value={fresh.key} notice={fresh.notice} onClose={() => setFresh(null)} />}
      {canManage && (
        <form onSubmit={create} className="grid sm:grid-cols-[1fr_1fr_auto] gap-2 items-end" noValidate aria-label="Create API key">
          <Field id="key-name" label="Key name" error={err?.field("name")}><input id="key-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Production server" /></Field>
          <Field id="key-ips" label="Allowed IPs (optional)" error={err?.fields.find((f) => f.field.startsWith("allowedIps"))?.problem}><input id="key-ips" className="input" value={ips} onChange={(e) => setIps(e.target.value)} placeholder="Any, or 203.0.113.10/32, …" /></Field>
          <button className="btn btn-primary" type="submit" disabled={!name.trim()}><Plus size={14} /> Create {sandbox ? "sandbox " : ""}key</button>
          <label className="flex items-center gap-2 text-[13px] sm:col-span-3"><input id="key-sandbox" type="checkbox" checked={sandbox} onChange={(e) => setSandbox(e.target.checked)} />
            Sandbox key (smk_test_…): same checks as a live key, but messages are only simulated and never delivered. Use it in development and automated tests.</label>
        </form>
      )}
      {err && !err.fields.length && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
      {keys === null ? <span className="muted" role="status">Loading keys…</span> : keys.length === 0 ? <span className="muted">No keys yet. The module can't send until it has one.</span> : (
        <div className="scroll-x"><table className="w-full text-[13px] border-collapse">
          <thead><tr className="text-left muted"><th className="py-1 pr-3">Name</th><th className="pr-3">Key</th><th className="pr-3">Allowed IPs</th><th className="pr-3">Last used</th><th className="pr-3">State</th><th /></tr></thead>
          <tbody>{keys.map((k) => (
            <tr key={k.id} className="border-t border-[var(--border)]">
              <td className="py-2 pr-3">{k.name}{k.sandbox && <span className="chip tone-info ml-2">Sandbox</span>}</td><td className="pr-3 mono">{k.sandbox ? "smk_test_" : "smk_"}…{k.last4}</td>
              <td className="pr-3 mono">{k.allowed_ips.length ? k.allowed_ips.join(", ") : "any"}</td>
              <td className="pr-3">{when(k.last_used_at)}</td>
              <td className="pr-3">{k.revoked_at ? <span className="chip tone-danger">Revoked</span> : <span className="chip tone-ok">Active</span>}</td>
              <td>{canManage && !k.revoked_at && <button className="btn btn-sm" onClick={() => revoke(k)} aria-label={`Revoke ${k.name}`}><Trash2 size={14} /> Revoke</button>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

const BLANK = { slug: "", kind: "otp" as MailTemplate["kind"], subject: "Your code is {{code}}", html: "<p>Hello {{name}},</p>\n<p>Your code is <b>{{code}}</b>. It expires in 5 minutes.</p>", text: "Hello {{name}},\n\nYour code is {{code}}. It expires in 5 minutes." };

function Templates({ m, canManage }: { m: MailModule; canManage: boolean }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [list, setList] = useState<MailTemplate[] | null>(null);
  const [edit, setEdit] = useState<typeof BLANK | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const [vars, setVars] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ subject: string; html: string; text: string; missing: string[] } | null>(null);
  const load = useCallback(async () => { try { setList(await api<MailTemplate[]>("GET", `/orgs/${orgId}/modules/${m.id}/templates`)); } catch (e) { notify(errText(e)); } }, [orgId, m.id, notify]);
  useEffect(() => { void load(); }, [load]);

  const open = (t: MailTemplate | null) => {
    setErr(null); setPreview(null); setVars({});
    setIsNew(!t); setEdit(t ? { slug: t.slug, kind: t.kind, subject: t.subject, html: t.html, text: t.text } : { ...BLANK });
  };
  const save = async (e: FormEvent) => {
    e.preventDefault(); if (!edit) return; setErr(null);
    try {
      await api("PUT", `/orgs/${orgId}/modules/${m.id}/templates/${encodeURIComponent(edit.slug.trim().toLowerCase())}`, { kind: edit.kind, subject: edit.subject, html: edit.html, text: edit.text });
      notify(`Template “${edit.slug}” saved.`); setIsNew(false); void load();
    } catch (x) { setErr(x as ApiError); }
  };
  const runPreview = async () => {
    if (!edit) return;
    try { setPreview(await api("POST", `/orgs/${orgId}/modules/${m.id}/templates/${encodeURIComponent(edit.slug)}/preview`, { vars })); }
    catch (x) { notify(errText(x)); }
  };
  const varNames = Array.from(new Set(`${edit?.subject ?? ""} ${edit?.html ?? ""} ${edit?.text ?? ""}`.match(/{{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*}}/g)?.map((v) => v.replace(/[{}\s]/g, "")) ?? []));
  const saved = !!edit && !isNew && list?.some((t) => t.slug === edit.slug);

  return (
    <div className="grid gap-3">
      <div className="flex gap-2 flex-wrap items-center">
        {list?.map((t) => <button key={t.slug} className="chip cursor-pointer" aria-pressed={edit?.slug === t.slug && !isNew} onClick={() => open(t)} style={{ borderColor: edit?.slug === t.slug && !isNew ? "var(--accent-2)" : undefined }}>{t.slug} · {t.kind === "otp" ? "Code" : "Transactional"}</button>)}
        {canManage && <button className="btn btn-sm" onClick={() => open(null)}><Plus size={14} /> New template</button>}
        {list?.length === 0 && <span className="muted text-[14px]">No templates. Modules can also send ready-made HTML through the API without one.</span>}
      </div>
      {edit && (
        <form onSubmit={save} className="grid gap-3" noValidate aria-label="Template editor">
          <div className="grid sm:grid-cols-[1fr_auto] gap-2 items-end">
            <Field id="tp-slug" label="Template name" hint="Used as `template` in API calls." error={err?.field("slug")}><input id="tp-slug" className="input" value={edit.slug} onChange={(e) => setEdit({ ...edit, slug: e.target.value })} disabled={!isNew} placeholder="otp" /></Field>
            <div className="tabs" role="radiogroup" aria-label="Template kind">{(["otp", "transactional"] as const).map((k) => <button type="button" key={k} role="radio" aria-checked={edit.kind === k} aria-selected={edit.kind === k} className="tab" onClick={() => setEdit({ ...edit, kind: k })} disabled={!canManage}>{k === "otp" ? "One-time code" : "Transactional"}</button>)}</div>
          </div>
          <Field id="tp-subj" label="Subject" error={err?.field("subject")}><input id="tp-subj" className="input" value={edit.subject} onChange={(e) => setEdit({ ...edit, subject: e.target.value })} disabled={!canManage} /></Field>
          <Field id="tp-html" label="HTML" hint="Variables like {{name}} are filled in and HTML-escaped. Code templates must contain {{code}}." error={err?.field("html")}><textarea id="tp-html" className="input mono min-h-[140px] text-[13px]" value={edit.html} onChange={(e) => setEdit({ ...edit, html: e.target.value })} disabled={!canManage} /></Field>
          <Field id="tp-text" label="Plain text" error={err?.field("text")}><textarea id="tp-text" className="input mono min-h-[90px] text-[13px]" value={edit.text} onChange={(e) => setEdit({ ...edit, text: e.target.value })} disabled={!canManage} /></Field>
          {err && <span role="alert" className="text-[13px] tone-danger">{err.fields.length ? "Some fields need fixing." : err.message}</span>}
          {canManage && <button className="btn btn-primary justify-self-start" type="submit" disabled={!edit.slug.trim()}>Save template</button>}

          {saved && (
            <div className="grid gap-2 rounded-[16px] p-3 border border-[var(--border)]">
              <b className="text-[14px]">Preview with sample values</b>
              <div className="grid sm:grid-cols-3 gap-2">{varNames.map((v) => (
                <Field key={v} id={`pv-${v}`} label={v}><input id={`pv-${v}`} className="input" value={vars[v] ?? ""} onChange={(e) => setVars({ ...vars, [v]: e.target.value })} /></Field>
              ))}</div>
              <button type="button" className="btn btn-sm justify-self-start" onClick={runPreview}>Preview saved template</button>
              {preview && (
                <div className="grid gap-2">
                  {preview.missing.length > 0 && <span className="text-[13px]" style={{ color: "var(--warn)" }}>Missing values: {preview.missing.join(", ")}. A real send would be refused.</span>}
                  <span className="text-[14px]"><b>Subject:</b> {preview.subject}</span>
                  <iframe title="Email preview" sandbox="" srcDoc={preview.html} className="w-full rounded-[12px] bg-white" style={{ height: 260, border: "1px solid var(--border)" }} />
                </div>
              )}
            </div>
          )}
        </form>
      )}
    </div>
  );
}

const FILTERS: (MessageStatus | "")[] = ["", "accepted", "queued", "deferred", "failed", "bounced", "complained", "suppressed", "expired"];

function Messages({ m }: { m: MailModule }) {
  const { orgId } = useSession();
  const [status, setStatus] = useState<MessageStatus | "">("");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<MessageRow[] | null>(null);
  const [more, setMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<MessageDetail | null>(null);
  const fetchPage = useCallback(async (before?: string) => {
    const p = new URLSearchParams();
    if (status) p.set("status", status);
    if (q.trim()) p.set("q", q.trim());
    if (before) p.set("before", before);
    return api<MessageRow[]>("GET", `/orgs/${orgId}/modules/${m.id}/messages${p.size ? `?${p}` : ""}`);
  }, [orgId, m.id, status, q]);
  const load = useCallback(async () => {
    try { const r = await fetchPage(); setRows(r); setMore(r.length === 100); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [fetchPage]);
  useEffect(() => { void load(); }, [status]);
  const next = async () => { if (!rows?.length) return; const r = await fetchPage(rows[rows.length - 1].created_at); setRows([...rows, ...r]); setMore(r.length === 100); };
  const show = async (id: string) => { try { setOpen(await api<MessageDetail>("GET", `/orgs/${orgId}/modules/${m.id}/messages/${id}`)); } catch (e) { setErr(errText(e)); } };

  return (
    <div className="grid gap-3">
      <form className="flex gap-2 flex-wrap" onSubmit={(e) => { e.preventDefault(); void load(); }} role="search">
        <label htmlFor="msg-q" className="sr-only">Search by recipient</label>
        <input id="msg-q" className="input flex-1 min-w-[180px]" placeholder="Search by recipient" value={q} onChange={(e) => setQ(e.target.value)} />
        <label htmlFor="msg-status" className="sr-only">Status</label>
        <select id="msg-status" className="input w-auto" value={status} onChange={(e) => setStatus(e.target.value as MessageStatus | "")}>
          {FILTERS.map((s) => <option key={s} value={s}>{s ? PLAIN_STATUS[s] : "All statuses"}</option>)}
        </select>
        <button className="btn btn-sm" type="submit"><Search size={14} /> Search</button>
        <button className="btn btn-sm" type="button" onClick={() => void load()} aria-label="Refresh"><RefreshCw size={14} /></button>
      </form>
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      {rows === null ? <span className="muted" role="status">Loading messages…</span> : rows.length === 0 ? <span className="muted">No messages{status || q ? " match" : " yet"}.</span> : (
        <div className="scroll-x"><table className="w-full text-[13px] border-collapse">
          <thead><tr className="text-left muted"><th className="py-1 pr-3">When</th><th className="pr-3">To</th><th className="pr-3">Template</th><th className="pr-3">Status</th><th className="pr-3">Tries</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} className="border-t border-[var(--border)] cursor-pointer hover:bg-[var(--surface)]" onClick={() => show(r.id)} tabIndex={0} onKeyDown={(e) => { if (e.key === "Enter") void show(r.id); }} aria-label={`Message to ${r.to_email}, ${PLAIN_STATUS[r.status]}`}>
              <td className="py-2 pr-3 whitespace-nowrap">{when(r.created_at)}</td><td className="pr-3 break-all">{r.to_email}</td>
              <td className="pr-3 mono">{r.template_slug}</td><td className="pr-3"><span className={`chip ${TONE[r.status]}`}>{PLAIN_STATUS[r.status]}</span></td><td className="pr-3">{r.attempts}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {more && <button className="btn btn-sm justify-self-start" onClick={next}>Show older</button>}
      {open && (
        <div className="rounded-[16px] p-3 border border-[var(--accent-2)] grid gap-2" role="region" aria-label="Message details">
          <div className="flex items-center gap-2"><b className="flex-1 break-all">{open.subject}</b><button className="icon-btn" aria-label="Close details" onClick={() => setOpen(null)}><X size={16} /></button></div>
          <span className="text-[13px] muted">To {open.to_email} · <span className="mono">{open.id}</span>{open.expires_at ? ` · expires ${when(open.expires_at)}` : ""}</span>
          {open.relay_response && <span className="text-[13px] mono break-all">Relay: {open.relay_response}</span>}
          <ol className="m-0 pl-5 grid gap-1 text-[13px]">{open.events.map((ev, i) => <li key={i}><b>{ev.type}</b> · {when(ev.at)}{ev.detail ? ` · ${ev.detail}` : ""}</li>)}</ol>
          <span className="text-[12px] faint">The message body isn't shown, because it can contain one-time codes.</span>
        </div>
      )}
    </div>
  );
}

function Webhook({ m, canManage, onChange }: { m: MailModule; canManage: boolean; onChange: (m: MailModule) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [url, setUrl] = useState(m.webhook_url ?? "");
  const [err, setErr] = useState<ApiError | null>(null);
  const [fresh, setFresh] = useState<{ secret: string; notice: string } | null>(null);
  const [rows, setRows] = useState<WebhookDelivery[] | null>(null);
  const load = useCallback(async () => { try { setRows(await api<WebhookDelivery[]>("GET", `/orgs/${orgId}/modules/${m.id}/webhook-deliveries`)); } catch (e) { notify(errText(e)); } }, [orgId, m.id, notify]);
  useEffect(() => { void load(); }, [load]);
  const save = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { const r = await api<{ url: string; secret: string; notice: string }>("PUT", `/orgs/${orgId}/modules/${m.id}/webhook`, { url }); setFresh({ secret: r.secret, notice: r.notice }); onChange({ ...m, webhook_url: r.url }); }
    catch (x) { setErr(x as ApiError); }
  };
  const remove = async () => {
    try { await api("DELETE", `/orgs/${orgId}/modules/${m.id}/webhook`); onChange({ ...m, webhook_url: null }); setUrl(""); notify("Webhook removed. No more events will be sent."); }
    catch (x) { notify(errText(x)); }
  };
  return (
    <div className="grid gap-3">
      <p className="text-[14px] muted m-0">SampMail calls this URL for every message event (accepted, deferred, failed, bounced, complained…). Each call is signed with <span className="mono">SampMail-Signature: t=…,v1=…</span> (HMAC-SHA256 of "t.body"). Only public https addresses are allowed.</p>
      {fresh && <OnceSecret label="Signing secret" value={fresh.secret} notice={fresh.notice} onClose={() => setFresh(null)} />}
      <form onSubmit={save} className="grid sm:grid-cols-[1fr_auto_auto] gap-2 items-end" noValidate>
        <Field id="wh-url" label="Webhook URL" error={err?.field("url") ?? (err && !err.fields.length ? err.message : undefined)}><input id="wh-url" className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://app.example.com/hooks/sampmail" disabled={!canManage} /></Field>
        {canManage && <button className="btn btn-primary" type="submit" disabled={!url.trim()}>{m.webhook_url ? "Replace (new secret)" : "Save"}</button>}
        {canManage && m.webhook_url && <button className="btn" type="button" onClick={remove}>Remove</button>}
      </form>
      <div className="flex items-center gap-2"><b className="text-[14px] flex-1">Recent deliveries</b><button className="btn btn-sm" onClick={() => void load()} aria-label="Refresh deliveries"><RefreshCw size={14} /></button></div>
      {rows === null ? <span className="muted" role="status">Loading…</span> : rows.length === 0 ? <span className="muted text-[14px]">None yet.</span> : (
        <div className="scroll-x"><table className="w-full text-[13px] border-collapse">
          <thead><tr className="text-left muted"><th className="py-1 pr-3">When</th><th className="pr-3">Event</th><th className="pr-3">State</th><th className="pr-3">Tries</th><th className="pr-3">Last answer</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} className="border-t border-[var(--border)]"><td className="py-2 pr-3 whitespace-nowrap">{when(r.created_at)}</td><td className="pr-3 mono">{r.event}</td>
              <td className="pr-3"><span className={`chip ${r.status === "delivered" ? "tone-ok" : r.status === "failed" ? "tone-danger" : "tone-info"}`}>{r.status}</span></td><td className="pr-3">{r.attempts}</td><td className="pr-3 mono break-all">{r.last_response ?? ""}</td></tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

function TestSend({ m }: { m: MailModule }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [templates, setTemplates] = useState<MailTemplate[] | null>(null);
  const [to, setTo] = useState("");
  const [tpl, setTpl] = useState("");
  const [vars, setVars] = useState<Record<string, string>>({});
  const [err, setErr] = useState<ApiError | null>(null);
  const [res, setRes] = useState<{ id: string; status: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<MailTemplate[]>("GET", `/orgs/${orgId}/modules/${m.id}/templates`).then((l) => { setTemplates(l); setTpl(l[0]?.slug ?? ""); }).catch((e) => notify(errText(e))); }, [orgId, m.id, notify]);
  const t = templates?.find((x) => x.slug === tpl);
  const send = async (e: FormEvent) => {
    e.preventDefault(); setErr(null); setRes(null); setBusy(true);
    try { const r = await api<{ id: string; status: string }>("POST", `/orgs/${orgId}/modules/${m.id}/test-send`, { to, template: tpl, vars }); setRes(r); notify(r.status === "suppressed" ? "Not sent: that address is suppressed." : "Queued. Check the message log for the result."); }
    catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  if (templates && templates.length === 0) return <span className="muted text-[14px]">Add a template first, then send yourself a test here.</span>;
  return (
    <form onSubmit={send} className="grid gap-3" noValidate aria-label="Send a test">
      <p className="text-[14px] muted m-0">This sends a real email through the relay, with the module's limits, suppression list and pause applying as for the API.</p>
      <div className="grid sm:grid-cols-2 gap-2">
        <Field id="ts-to" label="Send to" error={err?.field("to")}><input id="ts-to" className="input" type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@yourcompany.com" /></Field>
        <Field id="ts-tpl" label="Template"><select id="ts-tpl" className="input" value={tpl} onChange={(e) => { setTpl(e.target.value); setVars({}); }}>{templates?.map((x) => <option key={x.slug} value={x.slug}>{x.slug}</option>)}</select></Field>
      </div>
      {t && t.variables.length > 0 && <div className="grid sm:grid-cols-3 gap-2">{t.variables.map((v) => (
        <Field key={v} id={`ts-${v}`} label={v} error={err?.field(`vars.${v}`)}><input id={`ts-${v}`} className="input" value={vars[v] ?? ""} onChange={(e) => setVars({ ...vars, [v]: e.target.value })} /></Field>
      ))}</div>}
      {err && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
      {res && <span role="status" className="text-[14px]">Message <span className="mono">{res.id}</span>: <b>{res.status}</b>. The message log shows what the relay answered.</span>}
      <button className="btn btn-primary justify-self-start" type="submit" disabled={busy || !to.trim() || !tpl}><Send size={14} /> {busy ? "Sending…" : "Send test"}</button>
    </form>
  );
}

function Suppressions({ canManage }: { canManage: boolean }) {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const [rows, setRows] = useState<Suppression[] | null>(null);
  const [email, setEmail] = useState("");
  const [filter, setFilter] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const canRemove = can(org, "suppressions.remove");
  const load = useCallback(async () => { try { setRows(await api<Suppression[]>("GET", `/orgs/${orgId}/suppressions`)); } catch (e) { notify(errText(e)); } }, [orgId, notify]);
  useEffect(() => { void load(); }, [load]);
  const add = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { await api("POST", `/orgs/${orgId}/suppressions`, { email }); notify(`${email} won't be sent to.`); setEmail(""); void load(); } catch (x) { setErr(x as ApiError); }
  };
  const remove = async (s: Suppression) => {
    try { await api("DELETE", `/orgs/${orgId}/suppressions/${encodeURIComponent(s.email)}`); notify(`${s.email} can receive mail again.`); void load(); } catch (x) { notify(errText(x)); }
  };
  const shown = rows?.filter((r) => r.email.includes(filter.trim().toLowerCase())) ?? null;
  return (
    <section className="glass p-4 sm:p-5 mt-4 grid gap-3" aria-label="Suppression list">
      <p className="text-[14px] muted m-0">Addresses here are never sent to by any module: hard bounces and spam complaints are added automatically. Removing one should only follow a confirmed fix, such as the person re-creating their mailbox.</p>
      {canManage && (
        <form onSubmit={add} className="flex gap-2 flex-wrap items-start" noValidate>
          <div className="flex-1 min-w-[200px]"><Field id="sp-add" label="Add an address" error={err?.field("email") ?? (err && !err.fields.length ? err.message : undefined)}><input id="sp-add" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="someone@example.com" /></Field></div>
          <button className="btn mt-6" type="submit" disabled={!email.trim()}><Plus size={14} /> Suppress</button>
        </form>
      )}
      <label htmlFor="sp-filter" className="sr-only">Filter</label>
      <input id="sp-filter" className="input" placeholder="Filter addresses" value={filter} onChange={(e) => setFilter(e.target.value)} />
      {shown === null ? <span className="muted" role="status">Loading…</span> : shown.length === 0 ? <span className="muted text-[14px]">{rows?.length ? "No matches." : "Nothing suppressed."}</span> : (
        <div className="scroll-x"><table className="w-full text-[13px] border-collapse">
          <thead><tr className="text-left muted"><th className="py-1 pr-3">Address</th><th className="pr-3">Why</th><th className="pr-3">Since</th><th /></tr></thead>
          <tbody>{shown.map((s) => (
            <tr key={s.email} className="border-t border-[var(--border)]"><td className="py-2 pr-3 break-all">{s.email}</td><td className="pr-3">{s.reason}</td><td className="pr-3 whitespace-nowrap">{when(s.created_at)}</td>
              <td>{canRemove && <button className="btn btn-sm" onClick={() => remove(s)} aria-label={`Remove ${s.email}`}>Remove</button>}</td></tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}
