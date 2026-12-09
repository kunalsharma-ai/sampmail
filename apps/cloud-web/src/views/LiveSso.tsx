"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Copy, ShieldCheck, Trash2 } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError } from "@/lib/api";

interface SsoState {
  available: boolean; callbackUrl: string | null; verifiedDomains: string[];
  connection: { issuer: string; clientId: string; domains: string[]; enabled: boolean; enforce: boolean; idpMfa: boolean; joinRole: "member" | "developer" | "billing" | null; lastTestedAt: string | null; updatedAt: string } | null;
}
const blank = { issuer: "", clientId: "", clientSecret: "", domains: [] as string[], enabled: true, enforce: false, idpMfa: false, joinRole: "member" as string };

/** Single sign-on for the organisation: its own identity provider (OpenID Connect) for its verified domains. */
export function LiveSso() {
  const { notify } = useStore();
  const { orgId, org } = useSession();
  const [s, setS] = useState<SsoState | null>(null);
  const [f, setF] = useState(blank);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const canManage = org?.role === "owner" || org?.role === "admin";

  const load = useCallback(async () => {
    if (!orgId || !canManage) return;
    try {
      const r = await api<SsoState>("GET", `/orgs/${orgId}/sso`);
      setS(r);
      const c = r.connection;
      setF(c ? { issuer: c.issuer, clientId: c.clientId, clientSecret: "", domains: c.domains, enabled: c.enabled, enforce: c.enforce, idpMfa: c.idpMfa, joinRole: c.joinRole ?? "" } : { ...blank, domains: r.verifiedDomains.slice(0, 1) });
    } catch (x) { setErr(x as ApiError); }
  }, [orgId, canManage]);
  useEffect(() => { void load(); }, [load]);
  if (!canManage || !s) return null;

  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      await api("PUT", `/orgs/${orgId}/sso`, { ...f, clientSecret: f.clientSecret || undefined, joinRole: f.joinRole || null, test: true });
      await load();
      notify(f.enabled ? "Single sign-on is on. SampMail reached your provider." : "Saved. Single sign-on is off until you turn it on.");
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!window.confirm("Remove single sign-on? People will sign in with passwords or passkeys again.")) return;
    try { await api("DELETE", `/orgs/${orgId}/sso`); await load(); notify("Single sign-on removed."); } catch (x) { setErr(x as ApiError); }
  };
  const toggleDomain = (d: string) => setF({ ...f, domains: f.domains.includes(d) ? f.domains.filter((x) => x !== d) : [...f.domains, d] });
  const field = (k: string) => err?.field(k);
  const c = s.connection;

  return (
    <section className="glass p-5 mt-7 grid gap-3" aria-labelledby="sso-h">
      <h2 id="sso-h" className="text-[20px] font-bold flex items-center gap-2"><ShieldCheck size={20} /> Single sign-on (SSO)</h2>
      <p className="m-0 text-[14px] muted">People with an email on your verified domains sign in through your own identity provider, such as Microsoft Entra ID, Google Workspace, Okta, Keycloak or Zoho. Anything that speaks OpenID Connect works.</p>
      {c && <p className="m-0 text-[14px]">{c.enabled ? <span className="chip tone-ok mr-2">On</span> : <span className="chip mr-2">Off</span>}
        {c.enabled ? `For ${c.domains.join(", ")}.` : "Saved but not in use."}{c.enforce && " SSO is the only way in (owners can still use their password)."}{c.lastTestedAt && <span className="muted"> Last reached the provider {new Date(c.lastTestedAt).toLocaleString()}.</span>}</p>}
      {!s.available ? (
        <p className="m-0 text-[14px] tone-warn">SampMail's API needs its public address (PUBLIC_API_URL) before single sign-on can be set up, so your provider can send people back. Ask whoever runs your SampMail servers.</p>
      ) : s.verifiedDomains.length === 0 ? (
        <p className="m-0 text-[14px]">Verify a domain in Domains first. Only your own verified domains can use your sign-in page.</p>
      ) : (
        <form className="grid gap-3 lg:grid-cols-2" onSubmit={save} noValidate>
          <div className="lg:col-span-2 p-3 rounded-[12px] text-[14px] grid gap-1" style={{ background: "var(--surface)" }}>
            <span className="font-semibold">1. In your identity provider, create a web application with this redirect URI:</span>
            <span className="flex items-center gap-2 flex-wrap"><code className="mono break-all" id="sso-callback">{s.callbackUrl}</code>
              <button type="button" className="btn btn-sm" onClick={() => { void navigator.clipboard?.writeText(s.callbackUrl!); notify("Redirect URI copied."); }}><Copy size={14} /> Copy</button></span>
            <span className="muted">Scopes: openid, email, profile. Then copy its issuer, client ID and client secret below.</span>
          </div>
          <div className="field"><label htmlFor="sso-issuer">Issuer URL</label>
            <input id="sso-issuer" className="input" placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0" value={f.issuer} onChange={(e) => setF({ ...f, issuer: e.target.value })} aria-invalid={!!field("issuer")} />
            {field("issuer") && <span className="text-[13px] tone-danger">{field("issuer")}</span>}</div>
          <div className="field"><label htmlFor="sso-client">Client (application) ID</label>
            <input id="sso-client" className="input" value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })} aria-invalid={!!field("clientId")} />
            {field("clientId") && <span className="text-[13px] tone-danger">{field("clientId")}</span>}</div>
          <div className="field"><label htmlFor="sso-secret">Client secret</label>
            <input id="sso-secret" className="input" type="password" autoComplete="off" placeholder={c ? "Saved. Leave empty to keep it." : ""} value={f.clientSecret} onChange={(e) => setF({ ...f, clientSecret: e.target.value })} aria-invalid={!!field("clientSecret")} />
            {field("clientSecret") && <span className="text-[13px] tone-danger">{field("clientSecret")}</span>}</div>
          <div className="field"><label htmlFor="sso-join">New people from these domains</label>
            <select id="sso-join" className="input" value={f.joinRole} onChange={(e) => setF({ ...f, joinRole: e.target.value })}>
              <option value="member">Join as Member on first sign-in</option>
              <option value="developer">Join as Developer on first sign-in</option>
              <option value="billing">Join as Billing on first sign-in</option>
              <option value="">Need an invitation first</option>
            </select></div>
          <fieldset className="grid gap-1 lg:col-span-2"><legend className="text-[13px] font-semibold mb-1">Domains that use it</legend>
            <div className="flex gap-3 flex-wrap">{s.verifiedDomains.map((d) => (
              <label key={d} className="flex items-center gap-2 text-[14px]"><input type="checkbox" checked={f.domains.includes(d)} onChange={() => toggleDomain(d)} /> {d}</label>))}</div>
            {field("domains") && <span className="text-[13px] tone-danger">{field("domains")}</span>}</fieldset>
          <div className="grid gap-2 lg:col-span-2 text-[14px]">
            <label className="flex items-start gap-2"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> <span>Turn on single sign-on</span></label>
            <label className="flex items-start gap-2"><input type="checkbox" checked={f.idpMfa} onChange={(e) => setF({ ...f, idpMfa: e.target.checked })} /> <span>Our provider asks for a second step (MFA). SSO sign-ins then count as two-step sign-in in {org?.name}.</span></label>
            <label className="flex items-start gap-2"><input type="checkbox" checked={f.enforce} disabled={org?.role !== "owner"} onChange={(e) => setF({ ...f, enforce: e.target.checked })} /> <span>Make SSO the only way in for these domains. Owners keep their password in case the provider is down.{org?.role !== "owner" && " (Owners only.)"}</span></label>
          </div>
          {err && !err.fields.length && <div role="alert" className="lg:col-span-2 p-3 rounded-[12px] text-[14px] tone-danger" style={{ background: "var(--surface)" }}>{err.message}</div>}
          <div className="flex gap-2 flex-wrap lg:col-span-2">
            <button className="btn btn-primary" type="submit" disabled={busy}><ShieldCheck size={15} /> {busy ? "Reaching your provider…" : "Save and test"}</button>
            {c && <button className="btn" type="button" onClick={() => void remove()}><Trash2 size={15} /> Remove SSO</button>}
          </div>
        </form>
      )}
    </section>
  );
}
