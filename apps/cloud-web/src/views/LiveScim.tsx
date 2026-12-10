"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Copy, KeyRound, RefreshCw, Trash2, Users } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError } from "@/lib/api";

type GroupRole = "admin" | "developer" | "billing" | "member";
interface ScimState {
  baseUrl: string | null; defaultRole: "member" | "developer" | "billing";
  tokens: { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null }[];
  groups: { id: string; displayName: string; role: GroupRole | null; members: number }[];
  people: { active: number; inactive: number };
}
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : "Never");

/** Provisioning (SCIM 2.0): the identity provider adds, updates and switches off people and groups by itself. */
export function LiveScim() {
  const { notify } = useStore();
  const { orgId, org } = useSession();
  const [s, setS] = useState<ScimState | null>(null);
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<{ name: string; token: string } | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const canManage = org?.role === "owner" || org?.role === "admin";

  const load = useCallback(async () => {
    if (!orgId || !canManage) return;
    try { setS(await api<ScimState>("GET", `/orgs/${orgId}/scim`)); } catch (x) { setErr(x as ApiError); }
  }, [orgId, canManage]);
  useEffect(() => { void load(); }, [load]);
  if (!canManage || !s) return null;

  const create = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<{ name: string; token: string }>("POST", `/orgs/${orgId}/scim/tokens`, { name });
      setFresh({ name: r.name, token: r.token }); setName(""); await load();
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const revoke = async (t: ScimState["tokens"][number]) => {
    if (!window.confirm(`Revoke "${t.name}"? Your provider stops syncing until you give it a new token.`)) return;
    try { await api("DELETE", `/orgs/${orgId}/scim/tokens/${t.id}`); notify(`${t.name} revoked.`); await load(); } catch (x) { setErr(x as ApiError); }
  };
  const setDefault = async (defaultRole: string) => {
    try { setS(await api<ScimState>("PUT", `/orgs/${orgId}/scim`, { defaultRole })); notify("Saved. New people from your provider get this role."); } catch (x) { setErr(x as ApiError); }
  };
  const setGroupRole = async (g: ScimState["groups"][number], role: string) => {
    try {
      setS(await api<ScimState>("PUT", `/orgs/${orgId}/scim/groups/${g.id}`, { role: role || null }));
      notify(role ? `Members of ${g.displayName} are now ${role}s (owners stay owners).` : `${g.displayName} no longer sets a role.`);
    } catch (x) { setErr(x as ApiError); }
  };
  const copy = (v: string, what: string) => { void navigator.clipboard?.writeText(v); notify(`${what} copied.`); };

  return (
    <section className="glass p-5 mt-7 grid gap-3" aria-labelledby="scim-h">
      <h2 id="scim-h" className="text-[20px] font-bold flex items-center gap-2"><RefreshCw size={20} /> Provisioning (SCIM)</h2>
      <p className="m-0 text-[14px] muted">Let your identity provider (Microsoft Entra ID, Okta, OneLogin, JumpCloud…) add people to {org?.name}, keep their names and addresses up to date, and switch them off when they leave. Switched-off people are signed out everywhere, leave the organisation and have their mailbox here suspended. Owners are never changed by provisioning.</p>
      {!s.baseUrl ? (
        <p className="m-0 text-[14px] tone-warn">SampMail's API needs its public address (PUBLIC_API_URL) before provisioning can be set up. Ask whoever runs your SampMail servers.</p>
      ) : (<>
        <div className="p-3 rounded-[12px] text-[14px] grid gap-1" style={{ background: "var(--surface)" }}>
          <span className="font-semibold">In your provider's provisioning settings, use:</span>
          <span className="text-[13px] muted">Tenant URL (SCIM base URL)</span>
          <span className="flex items-center gap-2 flex-wrap"><code className="mono break-all" id="scim-base">{s.baseUrl}</code>
            <button type="button" className="btn btn-sm" onClick={() => copy(s.baseUrl!, "SCIM base URL")}><Copy size={14} /> Copy</button></span>
          <span className="text-[13px] muted">Secret token: make one below. Users must have an email on one of your verified domains.</span>
        </div>
        <p className="m-0 text-[14px]"><Users size={15} className="inline mr-1" />{s.people.active} {s.people.active === 1 ? "person" : "people"} provisioned{s.people.inactive ? `, ${s.people.inactive} switched off` : ""}.</p>

        {fresh && <div role="status" className="p-3 rounded-[12px] text-[14px] grid gap-1" style={{ background: "var(--surface)", border: "1px solid var(--accent-2)" }}>
          <span className="font-semibold">Copy the token for {fresh.name} now. SampMail won't show it again.</span>
          <span className="flex items-center gap-2 flex-wrap"><code className="mono break-all" id="scim-token">{fresh.token}</code>
            <button type="button" className="btn btn-sm" onClick={() => copy(fresh.token, "Token")}><Copy size={14} /> Copy</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setFresh(null)}>Done</button></span>
        </div>}

        <div className="grid gap-2">
          <h3 className="text-[15px] font-semibold m-0">Tokens</h3>
          {s.tokens.length === 0 ? <p className="m-0 text-[14px] muted">No tokens yet.</p> : (
            <ul className="grid gap-2 m-0 p-0 list-none">{s.tokens.map((t) => (
              <li key={t.id} className="flex items-center gap-3 flex-wrap text-[14px]">
                <KeyRound size={15} /><b>{t.name}</b><code className="mono text-[12px] muted">{t.prefix}…</code>
                <span className="muted">Made {when(t.createdAt)}. Last used: {when(t.lastUsedAt)}.</span>
                <button type="button" className="btn btn-sm" aria-label={`Revoke ${t.name}`} onClick={() => void revoke(t)}><Trash2 size={14} /> Revoke</button>
              </li>))}</ul>)}
          <form className="flex gap-2 flex-wrap items-end" onSubmit={create} noValidate>
            <div className="field"><label htmlFor="scim-token-name">Token name</label>
              <input id="scim-token-name" className="input" placeholder="Microsoft Entra ID" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!err?.field("name")} />
              {err?.field("name") && <span className="text-[13px] tone-danger">{err.field("name")}</span>}</div>
            <button className="btn btn-primary" type="submit" disabled={busy}><KeyRound size={15} /> Create token</button>
          </form>
        </div>

        <div className="field max-w-[420px]"><label htmlFor="scim-default-role">People your provider adds join as</label>
          <select id="scim-default-role" className="input" value={s.defaultRole} onChange={(e) => void setDefault(e.target.value)}>
            <option value="member">Member</option><option value="developer">Developer</option><option value="billing">Billing</option>
          </select><span className="text-[13px] muted">Unless one of their groups below gives them a role.</span></div>

        <div className="grid gap-2">
          <h3 className="text-[15px] font-semibold m-0">Groups from your provider</h3>
          {s.groups.length === 0 ? <p className="m-0 text-[14px] muted">None yet. Assign groups to SampMail in your provider and they appear here after its next sync.</p> : (
            <table className="w-full text-[14px]"><thead><tr className="text-left muted text-[13px]"><th className="py-1">Group</th><th>Members</th><th>Role in SampMail</th></tr></thead>
              <tbody>{s.groups.map((g) => (
                <tr key={g.id} className="border-t" style={{ borderColor: "var(--border)" }}>
                  <td className="py-2 font-semibold">{g.displayName}</td><td>{g.members}</td>
                  <td><select className="input" aria-label={`Role for ${g.displayName}`} value={g.role ?? ""} onChange={(e) => void setGroupRole(g, e.target.value)}>
                    <option value="">No role (doesn't change roles)</option><option value="member">Member</option><option value="billing">Billing</option><option value="developer">Developer</option><option value="admin">Admin</option>
                  </select></td>
                </tr>))}</tbody></table>)}
          <p className="m-0 text-[13px] muted">People in several groups get the strongest role (Admin, then Developer, Billing, Member). Leaving every group with a role puts them back on the default role.</p>
        </div>
        {err && !err.fields.length && <div role="alert" className="p-3 rounded-[12px] text-[14px] tone-danger" style={{ background: "var(--surface)" }}>{err.message}</div>}
      </>)}
    </section>
  );
}
