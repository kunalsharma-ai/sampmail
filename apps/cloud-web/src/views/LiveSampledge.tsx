"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Copy, Eye, Link2, RefreshCw, RotateCcw, ShieldCheck, X } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, type MailModule, type SampledgeConnectResult, type SampledgeProduct } from "@/lib/api";

/**
 * Sampledge products (SampMail Core only): connect each product as a module in one step, with its starter
 * templates, a key and a webhook; see which templates were edited and restore them.
 */

const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const STATE_LABEL = { current: "As supplied", customised: "Edited", missing: "Missing" } as const;
const STATE_TONE = { current: "tone-ok", customised: "tone-info", missing: "tone-warn" } as const;

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <div className="field grid gap-1">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && !error && <span className="text-[12px] faint">{hint}</span>}
      {error && <span className="text-[13px] tone-danger">{error}</span>}
    </div>
  );
}

export function LiveSampledge({ canManage, onOpenModule }: { canManage: boolean; onOpenModule: (moduleId: string) => void }) {
  const { orgId } = useSession();
  const [list, setList] = useState<SampledgeProduct[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { const l = await api<SampledgeProduct[]>("GET", `/orgs/${orgId}/sampledge`); setList(l); setSel((s) => s ?? l[0]?.id ?? null); setErr(null); }
    catch (e) { setErr(errText(e)); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  if (err) return <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>;
  if (!list) return <div className="glass p-6 mt-4 muted" role="status">Loading Sampledge products…</div>;
  const connected = list.filter((p) => p.module).length;
  const p = list.find((x) => x.id === sel) ?? null;

  return (
    <div className="grid gap-4 mt-4">
      <div className="glass p-4 flex items-center gap-3 flex-wrap">
        <Link2 size={18} aria-hidden />
        <span className="flex-1 min-w-[240px]"><b>{connected} of {list.length} products connected.</b> <span className="muted">Each product gets its own module, sender, limits, key and starter templates. Guides for developers are in docs/sampledge in the repository.</span></span>
        <button className="btn btn-sm" onClick={() => void load()}><RefreshCw size={14} /> Refresh</button>
      </div>
      <div className="grid lg:grid-cols-[300px_1fr] gap-4">
        <div className="grid gap-2 content-start">
          {list.map((x) => (
            <button key={x.id} onClick={() => setSel(x.id)} aria-pressed={sel === x.id} className="glass lum-border p-3 text-left cursor-pointer grid gap-1" style={{ borderColor: sel === x.id ? "var(--accent-2)" : undefined }}>
              <span className="flex items-center gap-2"><b className="flex-1">{x.name}</b>
                {x.module ? (x.module.paused_at ? <span className="chip tone-warn">Paused</span> : <span className="chip tone-ok">Connected</span>) : <span className="chip">Not connected</span>}
              </span>
              <span className="text-[13px] muted">{x.sends}</span>
              {x.module && <span className="text-[12px] faint">{x.module.sent_24h} sent in 24 h · {x.module.active_keys} key{x.module.active_keys === 1 ? "" : "s"}</span>}
            </button>
          ))}
        </div>
        {p && <ProductDetail key={p.id} p={p} canManage={canManage} onChanged={load} onOpenModule={onOpenModule} />}
      </div>
    </div>
  );
}

function ProductDetail({ p, canManage, onChanged, onOpenModule }: { p: SampledgeProduct; canManage: boolean; onChanged: () => Promise<void>; onOpenModule: (id: string) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [preview, setPreview] = useState<{ slug: string; subject: string; html: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<SampledgeConnectResult | null>(null);
  const missing = p.templates.filter((t) => t.state === "missing").length;

  const showStarter = async (slug: string) => {
    try { const s = await api<{ subject: string; html: string }>("GET", `/orgs/${orgId}/sampledge/${p.id}/starters/${slug}`); setPreview({ slug, ...s }); }
    catch (e) { notify(errText(e)); }
  };
  const sync = async (restore: string[]) => {
    setBusy(restore[0] ?? "missing");
    try {
      const r = await api<{ changed: string[] }>("POST", `/orgs/${orgId}/sampledge/${p.id}/templates/sync`, { restore });
      notify(r.changed.length ? `Updated: ${r.changed.join(", ")}` : "Nothing to change.");
      await onChanged();
    } catch (e) { notify(errText(e)); } finally { setBusy(null); }
  };

  return (
    <section className="glass p-4 sm:p-5 grid gap-4 content-start min-w-0" aria-label={p.name}>
      <div className="flex items-start gap-3 flex-wrap">
        <div className="flex-1 min-w-[220px]">
          <h2 className="text-[20px] font-bold">{p.name}</h2>
          <span className="text-[13px] muted">{p.sends}</span>
          <div className="text-[12px] faint mono mt-1">{p.repository} · guide: docs/sampledge/{p.id}.md</div>
        </div>
        {p.enhancedPrivacy && <span className="chip tone-ok" title="Message bodies are erased once each message is finished"><ShieldCheck size={13} /> Enhanced privacy</span>}
      </div>

      {p.enhancedPrivacy && <p className="text-[13px] muted">Health panel mail: message bodies are erased as soon as each message is finished, and templates never name a condition or study topic. Keep it that way when editing them.</p>}

      {result && <ConnectedSecrets r={result} onClose={() => setResult(null)} />}

      {p.module ? (
        <div className="grid gap-2">
          <div className="text-[14px]">Connected as <b className="mono">{p.module.slug}</b>, sending from <b>{p.module.from_name} &lt;{p.module.from_email}&gt;</b>.</div>
          <div className="text-[13px] muted">{p.module.active_keys} active key{p.module.active_keys === 1 ? "" : "s"} · last used {p.module.last_used_at ? new Date(p.module.last_used_at).toLocaleString() : "never"} · webhook {p.module.webhook_url ? "on" : "off"}</div>
          <div className="flex gap-2 flex-wrap">
            <button className="btn btn-sm btn-primary" onClick={() => onOpenModule(p.module!.id)}>Open module: keys, log, webhook</button>
            {canManage && missing > 0 && <button className="btn btn-sm" disabled={!!busy} onClick={() => void sync([])}>Add {missing} missing template{missing === 1 ? "" : "s"}</button>}
          </div>
        </div>
      ) : canManage ? <ConnectForm p={p} onDone={async (r) => { setResult(r); await onChanged(); }} /> : <p className="muted text-[14px]">Not connected yet. An owner, admin or developer can connect it.</p>}

      <div className="grid gap-2">
        <b className="text-[15px]">Templates</b>
        <div className="scroll-x">
          <table className="w-full text-[13px]">
            <thead><tr className="text-left faint"><th className="py-1 pr-3">Template</th><th className="pr-3">For</th><th className="pr-3">Variables</th><th className="pr-3">State</th><th /></tr></thead>
            <tbody>
              {p.templates.map((t) => (
                <tr key={t.slug} className="border-t border-[var(--border)] align-top">
                  <td className="py-2 pr-3 mono whitespace-nowrap">{t.slug}{t.kind === "otp" && <span className="chip ml-1">Code</span>}</td>
                  <td className="py-2 pr-3">{t.purpose}</td>
                  <td className="py-2 pr-3 mono faint">{t.variables.join(", ")}</td>
                  <td className="py-2 pr-3">{p.module ? <span className={`chip ${STATE_TONE[t.state]}`}>{STATE_LABEL[t.state]}</span> : <span className="faint">–</span>}</td>
                  <td className="py-2 whitespace-nowrap">
                    <button className="icon-btn" aria-label={`Preview ${t.slug}`} onClick={() => void showStarter(t.slug)}><Eye size={14} /></button>
                    {canManage && p.module && t.state === "customised" && <button className="icon-btn" aria-label={`Restore ${t.slug} to the supplied version`} title="Restore the supplied version" disabled={!!busy} onClick={() => { if (confirmRestore(t.slug)) void sync([t.slug]); else notify("Click restore again to replace your edited version."); }}><RotateCcw size={14} /></button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {preview && (
        <div className="grid gap-2 rounded-[16px] p-3 border border-[var(--border)]">
          <div className="flex items-center"><b className="flex-1 text-[14px]">Supplied version of {preview.slug}</b><button className="icon-btn" aria-label="Close preview" onClick={() => setPreview(null)}><X size={14} /></button></div>
          <span className="text-[14px]"><b>Subject:</b> {preview.subject}</span>
          <iframe title={`Preview of ${preview.slug}`} sandbox="" srcDoc={preview.html} className="w-full rounded-[12px] bg-white" style={{ height: 380, border: "1px solid var(--border)" }} />
          <span className="text-[12px] faint">Placeholders like {"{{name}}"} are filled in by {p.name} when it sends.</span>
        </div>
      )}
    </section>
  );
}

// Restoring replaces an edit, so it takes a second click within 4 seconds.
const armed = new Map<string, number>();
function confirmRestore(slug: string) {
  const now = Date.now();
  if ((armed.get(slug) ?? 0) > now - 4000) { armed.delete(slug); return true; }
  armed.set(slug, now);
  return false;
}

function ConnectForm({ p, onDone }: { p: SampledgeProduct; onDone: (r: SampledgeConnectResult) => Promise<void> }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [modules, setModules] = useState<MailModule[]>([]);
  const [f, setF] = useState({ fromEmail: "", fromName: p.suggested.fromName, hourlyLimit: String(p.suggested.hourlyLimit), dailyLimit: String(p.suggested.dailyLimit), allowedIps: "", webhookUrl: "", existingModuleId: "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<MailModule[]>("GET", `/orgs/${orgId}/modules`).then((l) => setModules(l.filter((m) => !m.product))).catch(() => setModules([])); }, [orgId]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const adopt = modules.find((m) => m.id === f.existingModuleId) ?? null;

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<SampledgeConnectResult>("POST", `/orgs/${orgId}/sampledge/${p.id}/connect`, {
        fromEmail: adopt ? adopt.from_email : f.fromEmail, fromName: f.fromName || undefined,
        hourlyLimit: Number(f.hourlyLimit), dailyLimit: Number(f.dailyLimit),
        ...(adopt ? { existingModuleId: adopt.id } : {}),
        key: { allowedIps: f.allowedIps.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean) },
        ...(f.webhookUrl.trim() ? { webhookUrl: f.webhookUrl.trim() } : {}),
      });
      notify(`${p.name} connected. Copy the key now.`);
      await onDone(r);
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const fe = (k: string) => err?.field?.(k);

  return (
    <form onSubmit={submit} className="grid gap-3 rounded-[16px] p-3 border border-[var(--border)]" noValidate aria-label={`Connect ${p.name}`}>
      <b className="text-[15px]">Connect {p.name}</b>
      {modules.length > 0 && (
        <Field id="sd-adopt" label="Use an existing module" hint="For a module created before, such as the MyFrequentRewards OTP pilot. Its templates are kept.">
          <select id="sd-adopt" className="input" value={f.existingModuleId} onChange={set("existingModuleId")}>
            <option value="">No, create a new module “{p.suggested.slug}”</option>
            {modules.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.from_email})</option>)}
          </select>
        </Field>
      )}
      {!adopt && <>
        <Field id="sd-from" label="Send from" hint={`For example ${p.suggested.sender}@ on ${p.name}'s domain. The domain must be verified under Domains.`} error={fe("fromEmail")}>
          <input id="sd-from" className="input" type="email" value={f.fromEmail} onChange={set("fromEmail")} placeholder={`${p.suggested.sender}@yourdomain.com`} />
        </Field>
        <Field id="sd-name" label="Sender name" error={fe("fromName")}><input id="sd-name" className="input" value={f.fromName} onChange={set("fromName")} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field id="sd-h" label="Per hour" error={fe("hourlyLimit")}><input id="sd-h" className="input" inputMode="numeric" value={f.hourlyLimit} onChange={set("hourlyLimit")} /></Field>
          <Field id="sd-d" label="Per day" error={fe("dailyLimit")}><input id="sd-d" className="input" inputMode="numeric" value={f.dailyLimit} onChange={set("dailyLimit")} /></Field>
        </div>
      </>}
      <Field id="sd-ips" label="Key may be used from" hint={`${p.name}'s server addresses, separated by commas. Empty means anywhere.`} error={fe("key.allowedIps.0")}>
        <input id="sd-ips" className="input mono" value={f.allowedIps} onChange={set("allowedIps")} placeholder="203.0.113.10/32" />
      </Field>
      <Field id="sd-hook" label="Webhook URL (optional)" hint="Delivery events are POSTed here, signed." error={fe("webhookUrl")}>
        <input id="sd-hook" className="input" value={f.webhookUrl} onChange={set("webhookUrl")} placeholder={`https://${p.id}.yourdomain.com/sampmail/events`} />
      </Field>
      {err && <span role="alert" className="text-[13px] tone-danger">{err.fields.length ? "Some fields need fixing." : err.message}</span>}
      <button className="btn btn-primary justify-self-start" type="submit" disabled={busy || (!adopt && !f.fromEmail.trim())}>{busy ? "Connecting…" : `Connect ${p.name}`}</button>
      <span className="text-[12px] faint">Adds {p.templates.length} starter templates and one API key.</span>
    </form>
  );
}

function ConnectedSecrets({ r, onClose }: { r: SampledgeConnectResult; onClose: () => void }) {
  const { notify } = useStore();
  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); notify("Copied"); } catch { notify("Copy isn't available here. Select the text instead."); } };
  const lines = [r.key && `SAMPMAIL_API_KEY=${r.key.key}`, r.webhookSecret && `SAMPMAIL_WEBHOOK_SECRET=${r.webhookSecret}`].filter(Boolean) as string[];
  return (
    <div role="alert" className="rounded-[16px] p-3 grid gap-2" style={{ background: "var(--surface)", border: "1px solid var(--accent-2)" }}>
      <b>Connected. Add these to the product's secrets</b>
      <span className="text-[13px] muted">Templates added: {r.installedTemplates.join(", ") || "none"}.</span>
      {lines.map((l) => (
        <div key={l} className="flex gap-2 items-center"><code className="mono text-[13px] break-all flex-1">{l}</code>
          <button className="icon-btn" aria-label="Copy" onClick={() => void copy(l)}><Copy size={14} /></button></div>
      ))}
      <span className="text-[13px]" style={{ color: "var(--warn)" }}>Shown once. SampMail stores only fingerprints.</span>
      <button className="btn btn-sm justify-self-start" onClick={onClose}>I've stored them safely</button>
    </div>
  );
}
