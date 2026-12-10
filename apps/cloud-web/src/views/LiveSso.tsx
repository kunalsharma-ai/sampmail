"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Copy, ShieldCheck, Trash2 } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError } from "@/lib/api";

type Protocol = "oidc" | "saml";
type SamlSource = "url" | "xml" | "manual";
interface Cert { subject: string; notAfter: string; fingerprint: string; expired: boolean; expiresSoon: boolean }
interface SsoState {
  available: boolean; callbackUrl: string | null; verifiedDomains: string[];
  saml: { entityId: string; acsUrl: string; metadataUrl: string } | null;
  connection: {
    protocol: Protocol; issuer: string | null; clientId: string | null; hasClientSecret: boolean;
    saml: { entityId: string; ssoUrl: string; metadataUrl: string | null; certificates: Cert[] } | null;
    domains: string[]; enabled: boolean; enforce: boolean; idpMfa: boolean; joinRole: "member" | "developer" | "billing" | null; lastTestedAt: string | null; updatedAt: string;
  } | null;
}
const blank = {
  protocol: "oidc" as Protocol, issuer: "", clientId: "", clientSecret: "",
  samlSource: "url" as SamlSource, metadataUrl: "", metadataXml: "", entityId: "", ssoUrl: "", certificate: "",
  domains: [] as string[], enabled: true, enforce: false, idpMfa: false, joinRole: "member" as string,
};

function CopyLine({ id, label, value }: { id: string; label: string; value: string }) {
  const { notify } = useStore();
  return (
    <span className="grid gap-0.5">
      <span className="text-[13px] muted">{label}</span>
      <span className="flex items-center gap-2 flex-wrap"><code className="mono break-all" id={id}>{value}</code>
        <button type="button" className="btn btn-sm" aria-label={`Copy ${label}`} onClick={() => { void navigator.clipboard?.writeText(value); notify(`${label} copied.`); }}><Copy size={14} /> Copy</button></span>
    </span>
  );
}

/** Single sign-on for the organisation: its own identity provider (OpenID Connect or SAML 2.0) for its verified domains. */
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
      setF(c ? {
        ...blank, protocol: c.protocol, issuer: c.issuer ?? "", clientId: c.clientId ?? "",
        samlSource: c.saml?.metadataUrl ? "url" : c.saml ? "manual" : "url", metadataUrl: c.saml?.metadataUrl ?? "", entityId: c.saml?.entityId ?? "", ssoUrl: c.saml?.ssoUrl ?? "",
        domains: c.domains, enabled: c.enabled, enforce: c.enforce, idpMfa: c.idpMfa, joinRole: c.joinRole ?? "",
      } : { ...blank, domains: r.verifiedDomains.slice(0, 1) });
    } catch (x) { setErr(x as ApiError); }
  }, [orgId, canManage]);
  useEffect(() => { void load(); }, [load]);
  if (!canManage || !s) return null;

  const c = s.connection;
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    const common = { protocol: f.protocol, domains: f.domains, enabled: f.enabled, enforce: f.enforce, idpMfa: f.idpMfa, joinRole: f.joinRole || null, test: true };
    let body: Record<string, unknown>;
    if (f.protocol === "oidc") body = { ...common, issuer: f.issuer, clientId: f.clientId, clientSecret: f.clientSecret || undefined };
    else if (f.samlSource === "url") body = { ...common, metadataUrl: f.metadataUrl };
    else if (f.samlSource === "xml") body = { ...common, metadataXml: f.metadataXml || undefined };
    // Typed in: the certificate can be left empty to keep the saved one.
    else body = { ...common, entityId: f.entityId, ssoUrl: f.ssoUrl, certificate: f.certificate || undefined };
    try {
      await api("PUT", `/orgs/${orgId}/sso`, body);
      await load();
      notify(!f.enabled ? "Saved. Single sign-on is off until you turn it on." : f.protocol === "saml" ? "SAML single sign-on is on." : "Single sign-on is on. SampMail reached your provider.");
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!window.confirm("Remove single sign-on? People will sign in with passwords or passkeys again.")) return;
    try { await api("DELETE", `/orgs/${orgId}/sso`); await load(); notify("Single sign-on removed."); } catch (x) { setErr(x as ApiError); }
  };
  const toggleDomain = (d: string) => setF({ ...f, domains: f.domains.includes(d) ? f.domains.filter((x) => x !== d) : [...f.domains, d] });
  const field = (k: string) => err?.field(k);
  const fieldNote = (k: string) => field(k) && <span className="text-[13px] tone-danger">{field(k)}</span>;
  const saml = f.protocol === "saml";

  return (
    <section className="glass p-5 mt-7 grid gap-3" aria-labelledby="sso-h">
      <h2 id="sso-h" className="text-[20px] font-bold flex items-center gap-2"><ShieldCheck size={20} /> Single sign-on (SSO)</h2>
      <p className="m-0 text-[14px] muted">People with an email on your verified domains sign in through your own identity provider, such as Microsoft Entra ID, Google Workspace, Okta, Keycloak, ADFS or Zoho, with OpenID Connect or SAML 2.0.</p>
      {c && <p className="m-0 text-[14px]">{c.enabled ? <span className="chip tone-ok mr-2">On</span> : <span className="chip mr-2">Off</span>}
        <span className="chip mr-2">{c.protocol === "saml" ? "SAML 2.0" : "OpenID Connect"}</span>
        {c.enabled ? `For ${c.domains.join(", ")}.` : "Saved but not in use."}{c.enforce && " SSO is the only way in (owners can still use their password)."}{c.lastTestedAt && <span className="muted"> Last reached the provider {new Date(c.lastTestedAt).toLocaleString()}.</span>}</p>}
      {!s.available ? (
        <p className="m-0 text-[14px] tone-warn">SampMail's API needs its public address (PUBLIC_API_URL) before single sign-on can be set up, so your provider can send people back. Ask whoever runs your SampMail servers.</p>
      ) : s.verifiedDomains.length === 0 ? (
        <p className="m-0 text-[14px]">Verify a domain in Domains first. Only your own verified domains can use your sign-in page.</p>
      ) : (
        <form className="grid gap-3 lg:grid-cols-2" onSubmit={save} noValidate>
          <div className="lg:col-span-2 flex gap-2 flex-wrap" role="radiogroup" aria-label="How your provider talks to SampMail">
            {([["oidc", "OpenID Connect"], ["saml", "SAML 2.0"]] as const).map(([p, label]) => (
              <button key={p} type="button" role="radio" aria-checked={f.protocol === p} className={`btn ${f.protocol === p ? "btn-primary" : ""}`} onClick={() => setF({ ...f, protocol: p })}>{label}</button>))}
          </div>

          {!saml ? (<>
            <div className="lg:col-span-2 p-3 rounded-[12px] text-[14px] grid gap-1" style={{ background: "var(--surface)" }}>
              <span className="font-semibold">1. In your identity provider, create a web application with this redirect URI:</span>
              <CopyLine id="sso-callback" label="Redirect URI" value={s.callbackUrl!} />
              <span className="muted">Scopes: openid, email, profile. Then copy its issuer, client ID and client secret below.</span>
            </div>
            <div className="field"><label htmlFor="sso-issuer">Issuer URL</label>
              <input id="sso-issuer" className="input" placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0" value={f.issuer} onChange={(e) => setF({ ...f, issuer: e.target.value })} aria-invalid={!!field("issuer")} />
              {fieldNote("issuer")}</div>
            <div className="field"><label htmlFor="sso-client">Client (application) ID</label>
              <input id="sso-client" className="input" value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })} aria-invalid={!!field("clientId")} />
              {fieldNote("clientId")}</div>
            <div className="field"><label htmlFor="sso-secret">Client secret</label>
              <input id="sso-secret" className="input" type="password" autoComplete="off" placeholder={c?.hasClientSecret ? "Saved. Leave empty to keep it." : ""} value={f.clientSecret} onChange={(e) => setF({ ...f, clientSecret: e.target.value })} aria-invalid={!!field("clientSecret")} />
              {fieldNote("clientSecret")}</div>
          </>) : (<>
            <div className="lg:col-span-2 p-3 rounded-[12px] text-[14px] grid gap-2" style={{ background: "var(--surface)" }}>
              <span className="font-semibold">1. In your identity provider, add a SAML application with these details (or give it SampMail's metadata address):</span>
              <CopyLine id="saml-acs" label="Reply URL (Assertion Consumer Service)" value={s.saml!.acsUrl} />
              <CopyLine id="saml-entity" label="Identifier (Entity ID / Audience)" value={s.saml!.entityId} />
              <CopyLine id="saml-metadata" label="SampMail metadata" value={s.saml!.metadataUrl} />
              <span className="muted">Send the person's email as the NameID or an "email" attribute, and a display name if you can. Sign the assertion or the response with SHA-256. Assign the people or groups who should use SampMail.</span>
            </div>
            <fieldset className="lg:col-span-2 grid gap-2"><legend className="text-[13px] font-semibold mb-1">2. Your provider's details</legend>
              <div className="flex gap-3 flex-wrap text-[14px]" role="radiogroup" aria-label="Where the provider's details come from">
                {([["url", "Metadata URL"], ["xml", "Paste metadata XML"], ["manual", "Enter by hand"]] as const).map(([v, label]) => (
                  <label key={v} className="flex items-center gap-2"><input type="radio" name="saml-source" checked={f.samlSource === v} onChange={() => setF({ ...f, samlSource: v })} /> {label}</label>))}
              </div>
            </fieldset>
            {f.samlSource === "url" && <div className="field lg:col-span-2"><label htmlFor="saml-md-url">Federation metadata URL</label>
              <input id="saml-md-url" className="input" placeholder="https://login.microsoftonline.com/<tenant-id>/federationmetadata/2007-06/federationmetadata.xml?appid=…" value={f.metadataUrl} onChange={(e) => setF({ ...f, metadataUrl: e.target.value })} aria-invalid={!!field("metadataUrl")} />
              {fieldNote("metadataUrl")}<span className="text-[13px] muted">SampMail reads it when you save. Save again after your provider changes its signing certificate.</span></div>}
            {f.samlSource === "xml" && <div className="field lg:col-span-2"><label htmlFor="saml-md-xml">Metadata XML</label>
              <textarea id="saml-md-xml" className="input mono min-h-[120px] text-[12px]" placeholder={c?.saml ? "Saved. Paste new metadata to replace it." : "<EntityDescriptor …>"} value={f.metadataXml} onChange={(e) => setF({ ...f, metadataXml: e.target.value })} aria-invalid={!!field("metadataXml")} />
              {fieldNote("metadataXml")}</div>}
            {f.samlSource === "manual" && <>
              <div className="field"><label htmlFor="saml-entity-id">Provider entity ID (issuer)</label>
                <input id="saml-entity-id" className="input" placeholder="https://sts.windows.net/<tenant-id>/" value={f.entityId} onChange={(e) => setF({ ...f, entityId: e.target.value })} aria-invalid={!!field("entityId")} />{fieldNote("entityId")}</div>
              <div className="field"><label htmlFor="saml-sso-url">Sign-in URL (HTTP-Redirect)</label>
                <input id="saml-sso-url" className="input" placeholder="https://login.microsoftonline.com/<tenant-id>/saml2" value={f.ssoUrl} onChange={(e) => setF({ ...f, ssoUrl: e.target.value })} aria-invalid={!!field("ssoUrl")} />{fieldNote("ssoUrl")}</div>
              <div className="field lg:col-span-2"><label htmlFor="saml-cert">Signing certificate (PEM or base64)</label>
                <textarea id="saml-cert" className="input mono min-h-[90px] text-[12px]" placeholder={c?.saml ? "Saved. Paste a new one to replace it." : "-----BEGIN CERTIFICATE-----"} value={f.certificate} onChange={(e) => setF({ ...f, certificate: e.target.value })} aria-invalid={!!field("certificate")} />{fieldNote("certificate")}</div>
            </>}
            {c?.saml && <div className="lg:col-span-2 text-[14px] grid gap-1" aria-label="Saved signing certificates">
              <span className="text-[13px] font-semibold">Signing certificates SampMail trusts</span>
              {c.saml.certificates.map((x) => (
                <span key={x.fingerprint} className="flex items-center gap-2 flex-wrap">
                  <span className={`chip ${x.expired ? "tone-danger" : x.expiresSoon ? "tone-warn" : "tone-ok"}`}>{x.expired ? "Expired" : x.expiresSoon ? "Expires soon" : "Valid"}</span>
                  <span>{x.subject}, until {new Date(x.notAfter).toLocaleDateString()}</span>
                  <code className="mono text-[12px] muted break-all">{x.fingerprint.slice(0, 23)}…</code>
                </span>))}
            </div>}
          </>)}

          <div className="field"><label htmlFor="sso-join">New people from these domains</label>
            <select id="sso-join" className="input" value={f.joinRole} onChange={(e) => setF({ ...f, joinRole: e.target.value })}>
              <option value="member">Join as Member on first sign-in</option>
              <option value="developer">Join as Developer on first sign-in</option>
              <option value="billing">Join as Billing on first sign-in</option>
              <option value="">Need an invitation (or provisioning) first</option>
            </select></div>
          <fieldset className="grid gap-1 lg:col-span-2"><legend className="text-[13px] font-semibold mb-1">Domains that use it</legend>
            <div className="flex gap-3 flex-wrap">{s.verifiedDomains.map((d) => (
              <label key={d} className="flex items-center gap-2 text-[14px]"><input type="checkbox" checked={f.domains.includes(d)} onChange={() => toggleDomain(d)} /> {d}</label>))}</div>
            {fieldNote("domains")}</fieldset>
          <div className="grid gap-2 lg:col-span-2 text-[14px]">
            <label className="flex items-start gap-2"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> <span>Turn on single sign-on</span></label>
            <label className="flex items-start gap-2"><input type="checkbox" checked={f.idpMfa} onChange={(e) => setF({ ...f, idpMfa: e.target.checked })} /> <span>Our provider asks for a second step (MFA). SSO sign-ins then count as two-step sign-in in {org?.name}.</span></label>
            <label className="flex items-start gap-2"><input type="checkbox" checked={f.enforce} disabled={org?.role !== "owner"} onChange={(e) => setF({ ...f, enforce: e.target.checked })} /> <span>Make SSO the only way in for these domains. Owners keep their password in case the provider is down.{org?.role !== "owner" && " (Owners only.)"}</span></label>
          </div>
          {err && !err.fields.length && <div role="alert" className="lg:col-span-2 p-3 rounded-[12px] text-[14px] tone-danger" style={{ background: "var(--surface)" }}>{err.message}</div>}
          <div className="flex gap-2 flex-wrap lg:col-span-2">
            <button className="btn btn-primary" type="submit" disabled={busy}><ShieldCheck size={15} /> {busy ? (saml ? "Checking your provider's details…" : "Reaching your provider…") : "Save and test"}</button>
            {c && <button className="btn" type="button" onClick={() => void remove()}><Trash2 size={15} /> Remove SSO</button>}
          </div>
        </form>
      )}
    </section>
  );
}
