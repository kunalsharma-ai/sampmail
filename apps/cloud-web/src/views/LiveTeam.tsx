"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Copy, Filter, Pencil, Plus, ShieldCheck, Trash2, UserPlus, X } from "lucide-react";
import { api, ApiError, can } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { Toggle } from "./LiveAdmin";

interface BuiltIn { id: string; label: string; description: string; permissions: string[] }
interface Custom { id: string; name: string; description: string; permissions: string[]; members: number }
interface Catalogue { permissions: { id: string; description: string }[]; builtIn: BuiltIn[]; custom: Custom[]; scopeTypes: string[] }
interface Member { id: string; email: string; name: string; role: string; custom_role_id: string | null; role_label: string; mfa_enabled: boolean; created_at: string; scopes: number }
interface Invitation { id: string; email: string; role: string; custom_role_id: string | null; custom_role_name: string | null; created_at: string; expires_at: string; expired: boolean; invited_by: string | null; email_status: string | null }
interface Scope { type: string; id: string; name: string }
const EMAIL_STATUS: Record<string, string> = { queued: "Email waiting to send", sending: "Email sending", deferred: "Email delayed, retrying", accepted: "Email sent", failed: "Email failed", bounced: "Email bounced", suppressed: "Address suppressed", expired: "Email expired" };

/** Groups of permissions, so the custom role editor reads like the product rather than a list of codes. */
const GROUPS: { title: string; tone: string; ids: string[] }[] = [
  { title: "Organisation", tone: "var(--accent)", ids: ["org.settings", "members.manage", "security.manage", "audit.read"] },
  { title: "Mail and domains", tone: "var(--accent-2)", ids: ["domains.manage", "domains.delete", "mailboxes.manage", "inboxes.manage", "inbox.work", "servers.manage"] },
  { title: "Sending", tone: "#875CFF", ids: ["modules.manage", "suppressions.remove", "templates.manage", "campaigns.manage", "automation.manage"] },
  { title: "AI", tone: "#00CFA6", ids: ["ai.use", "ai.manage", "knowledge.manage"] },
  { title: "Money", tone: "#E7C58B", ids: ["billing.manage", "reseller.manage"] },
];
const SCOPE_SOURCES: Record<string, { path: string; label: (x: any) => string; title: string }> = {
  module: { path: "modules", label: (x) => x.name, title: "Sending modules" },
  domain: { path: "domains", label: (x) => x.name, title: "Domains" },
  mailbox: { path: "mailboxes", label: (x) => x.address, title: "Mailboxes" },
  campaign: { path: "campaigns", label: (x) => x.name, title: "Campaigns" },
  workflow: { path: "automations", label: (x) => x.name, title: "Automations" },
  server: { path: "servers", label: (x) => x.name, title: "Mail servers" },
};
const roleKey = (role: string, customId: string | null) => (role === "custom" ? `custom:${customId}` : role);
const parseKey = (k: string) => (k.startsWith("custom:") ? { role: "custom", customRoleId: k.slice(7) } : { role: k, customRoleId: null });

/** Team members, invitations, custom roles and limits for the current organisation (live mode). */
export function LiveTeam() {
  const { orgId, org, me, refresh } = useSession();
  const { notify } = useStore();
  const canManage = can(org, "members.manage");
  const isOwner = org?.role === "owner";
  const [cat, setCat] = useState<Catalogue | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [invites, setInvites] = useState<Invitation[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  const [err, setErr] = useState<ApiError | null>(null);
  const [manual, setManual] = useState<{ email: string; link: string; problem: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Custom | "new" | null>(null);
  const [limiting, setLimiting] = useState<Member | null>(null);

  const load = useCallback(async () => {
    try {
      setMembers(await api<Member[]>("GET", `/orgs/${orgId}/members`));
      setCat(await api<Catalogue>("GET", `/orgs/${orgId}/roles`));
      if (canManage) setInvites(await api<Invitation[]>("GET", `/orgs/${orgId}/invitations`));
    } catch (e) { notify((e as ApiError).message); }
  }, [orgId, canManage, notify]);
  useEffect(() => { void load(); }, [load]);

  const mine = useMemo(() => new Set(org?.permissions ?? []), [org]);
  // Choices: built-in roles (owner only for owners) and custom roles; only roles within your own permissions unless you're an owner.
  const choices = useMemo(() => {
    if (!cat) return [];
    const within = (p: string[]) => isOwner || p.every((x) => mine.has(x));
    return [
      ...cat.builtIn.filter((r) => (r.id !== "owner" || isOwner) && within(r.permissions)).map((r) => ({ key: r.id, label: r.label, desc: r.description })),
      ...cat.custom.filter((r) => within(r.permissions)).map((r) => ({ key: `custom:${r.id}`, label: r.name, desc: r.description || "Custom role" })),
    ];
  }, [cat, isOwner, mine]);

  const invite = async (e: FormEvent) => {
    e.preventDefault(); setErr(null); setManual(null); setBusy(true);
    try {
      const r = await api<{ email: string; emailed: boolean; emailProblem: string | null; link: string | null }>("POST", `/orgs/${orgId}/invitations`, { email, ...parseKey(role) });
      if (r.emailed) notify(`Invitation emailed to ${r.email}.`);
      else if (r.link) setManual({ email: r.email, link: r.link.startsWith("#") ? window.location.origin + window.location.pathname + r.link : r.link, problem: r.emailProblem ?? "" });
      setEmail(""); void load();
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const changeRole = async (m: Member, key: string) => {
    try { await api("PATCH", `/orgs/${orgId}/members/${m.id}`, parseKey(key)); notify(`${m.name} is now ${choices.find((c) => c.key === key)?.label ?? key}.`); void load(); if (m.id === me?.id) void refresh(); }
    catch (e) { notify((e as ApiError).message); void load(); }
  };
  const resetMfa = async (m: Member) => {
    if (!window.confirm(`Turn off two-step sign-in for ${m.name}? Do this only after checking it's really them (for example by phone). They're signed out everywhere, sign in with their password, and should set it up again.`)) return;
    try { await api("POST", `/orgs/${orgId}/members/${m.id}/mfa-reset`); notify(`Two-step sign-in turned off for ${m.name}. They've been emailed.`); void load(); }
    catch (e) { notify((e as ApiError).message); }
  };
  const remove = async (m: Member) => {
    try { await api("DELETE", `/orgs/${orgId}/members/${m.id}`); notify(`${m.name} removed from ${org?.name}.`); if (m.id === me?.id) await refresh(); else void load(); }
    catch (e) { notify((e as ApiError).message); }
  };
  const withdraw = async (i: Invitation) => {
    try { await api("DELETE", `/orgs/${orgId}/invitations/${i.id}`); notify(`Invitation to ${i.email} withdrawn. Its link no longer works.`); void load(); }
    catch (e) { notify((e as ApiError).message); }
  };
  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); notify("Copied"); } catch { notify("Copy isn't available here. Select the link instead."); } };
  const labelOf = (r: string, cid: string | null, name?: string | null) => r === "custom" ? (name ?? cat?.custom.find((c) => c.id === cid)?.name ?? "Custom role") : cat?.builtIn.find((b) => b.id === r)?.label ?? r;
  const changeable = (m: Member) => canManage && (m.role !== "owner" || isOwner);

  return (
    <section className="mt-7" aria-labelledby="team-h">
      <h2 id="team-h" className="text-[20px] font-bold mb-1">Team</h2>
      <p className="muted text-[14px] mb-3">People in {org?.name}. {canManage ? "Invite people by email; they choose their own password. Each role allows only its own part of SampMail, and you can limit someone to particular modules, domains or mailboxes." : "People who manage the team can invite people and change roles."}</p>

      {canManage && (
        <form onSubmit={invite} className="glass p-3 flex gap-2 flex-wrap items-start" style={{ borderRadius: 18 }} noValidate aria-label="Invite someone">
          <div className="flex-1 min-w-[220px] grid gap-1">
            <label htmlFor="inv-email" className="sr-only">Email to invite</label>
            <input id="inv-email" className="input" type="email" placeholder="colleague@yourcompany.com" value={email} onChange={(e) => setEmail(e.target.value)} aria-invalid={!!err?.field("email")} />
            {(err?.field("email") || (err && !err.fields.length)) && <span role="alert" className="text-[13px] tone-danger px-1">{err.field("email") ?? err.message}</span>}
          </div>
          <label htmlFor="inv-role" className="sr-only">Role</label>
          <select id="inv-role" className="input w-auto max-w-[360px]" value={role} onChange={(e) => setRole(e.target.value)}>
            {choices.map((r) => <option key={r.key} value={r.key}>{r.label}: {r.desc}</option>)}
          </select>
          <button className="btn btn-primary" type="submit" disabled={busy || !email.trim()}><UserPlus size={16} /> {busy ? "Inviting…" : "Invite"}</button>
        </form>
      )}

      {manual && (
        <div role="alert" className="glass p-3 mt-3 grid gap-2" style={{ borderColor: "var(--accent-2)" }}>
          <b>Send this link to {manual.email} yourself</b>
          <span className="text-[13px]" style={{ color: "var(--warn)" }}>{manual.problem} It works once, for 7 days, and only for that email address.</span>
          <div className="flex gap-2 items-center"><code className="mono text-[12px] break-all flex-1">{manual.link}</code><button className="icon-btn" aria-label="Copy invitation link" onClick={() => copy(manual.link)}><Copy size={14} /></button></div>
          <button className="btn btn-sm justify-self-start" onClick={() => setManual(null)}>Done</button>
        </div>
      )}

      <div className="glass p-3 mt-3 scroll-x">
        {members === null ? <span className="muted" role="status">Loading team…</span> : (
          <table className="w-full text-[14px] border-collapse">
            <thead><tr className="text-left muted text-[13px]"><th className="py-1 pr-3">Person</th><th className="pr-3">Role</th><th className="pr-3">MFA</th><th /></tr></thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id} className="border-t border-[var(--border)]">
                  <td className="py-2 pr-3"><b>{m.name}</b>{m.id === me?.id && <span className="chip ml-2">You</span>}<span className="block text-[13px] muted break-all">{m.email}</span></td>
                  <td className="pr-3">
                    {changeable(m) ? (
                      <><label htmlFor={`role-${m.id}`} className="sr-only">Role for {m.name}</label>
                        <select id={`role-${m.id}`} className="input w-auto py-1" value={roleKey(m.role, m.custom_role_id)} onChange={(e) => changeRole(m, e.target.value)}>
                          {!choices.some((c) => c.key === roleKey(m.role, m.custom_role_id)) && <option value={roleKey(m.role, m.custom_role_id)}>{m.role_label}</option>}
                          {choices.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
                        </select></>
                    ) : m.role_label}
                    {m.scopes > 0 && <span className="chip tone-info ml-2" title="Limited to particular things"><Filter size={11} /> Limited</span>}
                  </td>
                  <td className="pr-3 whitespace-nowrap">{m.mfa_enabled ? <span className="chip tone-ok"><ShieldCheck size={12} /> On</span> : <span className="chip tone-warn">Off</span>}
                    {m.mfa_enabled && m.id !== me?.id && changeable(m) && <button className="btn btn-sm btn-ghost ml-1" onClick={() => void resetMfa(m)} aria-label={`Reset two-step sign-in for ${m.name}`} title="For someone who lost their phone and recovery codes">Reset</button>}</td>
                  <td className="whitespace-nowrap">
                    {changeable(m) && m.role !== "owner" && m.role !== "admin" && <button className="btn btn-sm mr-1" onClick={() => setLimiting(m)} aria-label={`Limit what ${m.name} can manage`}><Filter size={14} /> Limit</button>}
                    {changeable(m) || m.id === me?.id ? (
                      <button className="btn btn-sm" onClick={() => remove(m)} aria-label={m.id === me?.id ? `Leave ${org?.name}` : `Remove ${m.name}`}><Trash2 size={14} /> {m.id === me?.id ? "Leave" : "Remove"}</button>
                    ) : null}</td>
                </tr>
              ))}
              {invites.map((i) => (
                <tr key={i.id} className="border-t border-[var(--border)]">
                  <td className="py-2 pr-3"><span className="break-all">{i.email}</span><span className="block text-[13px] muted">{i.expired ? "Invitation expired" : `Invited${i.invited_by ? ` by ${i.invited_by}` : ""} · until ${new Date(i.expires_at).toLocaleDateString()}`}{i.email_status ? ` · ${EMAIL_STATUS[i.email_status] ?? i.email_status}` : ""}</span></td>
                  <td className="pr-3">{labelOf(i.role, i.custom_role_id, i.custom_role_name)}</td>
                  <td className="pr-3"><span className={`chip ${i.expired ? "tone-warn" : "tone-info"}`}>{i.expired ? "Expired" : "Invited"}</span></td>
                  <td><button className="btn btn-sm" onClick={() => withdraw(i)} aria-label={`Withdraw invitation to ${i.email}`}>Withdraw</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {limiting && cat && <Scopes member={limiting} types={cat.scopeTypes} onClose={() => { setLimiting(null); void load(); }} />}

      {cat && (
        <div className="mt-5" aria-labelledby="roles-h">
          <div className="flex items-center gap-2 mb-2 flex-wrap">
            <h3 id="roles-h" className="text-[17px] font-bold m-0 flex-1">Roles</h3>
            {canManage && !editing && <button className="btn btn-sm btn-primary" onClick={() => setEditing("new")}><Plus size={14} /> New custom role</button>}
          </div>
          {editing && <RoleEditor cat={cat} role={editing === "new" ? null : editing} mine={isOwner ? null : mine} onDone={(msg) => { setEditing(null); if (msg) notify(msg); void load(); }} />}
          <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))" }}>
            {cat.custom.map((r) => (
              <div key={r.id} className="glass p-3 grid gap-1" style={{ borderRadius: 16, borderColor: "var(--accent-2)" }}>
                <div className="flex items-center gap-2"><b className="flex-1">{r.name}</b><span className="chip tone-info">Custom</span></div>
                <span className="text-[13px] muted">{r.description || `${r.permissions.length - 1} permissions`} · {r.members} {r.members === 1 ? "person" : "people"}</span>
                <PermChips ids={r.permissions} cat={cat} />
                {canManage && <div className="flex gap-1 mt-1">
                  <button className="btn btn-sm" onClick={() => setEditing(r)} aria-label={`Edit ${r.name}`}><Pencil size={13} /> Edit</button>
                  <button className="btn btn-sm" aria-label={`Delete ${r.name}`} onClick={async () => { try { await api("DELETE", `/orgs/${orgId}/roles/${r.id}`); notify(`Role ${r.name} deleted.`); void load(); } catch (e) { notify((e as ApiError).message); } }}><Trash2 size={13} /> Delete</button>
                </div>}
              </div>
            ))}
            {cat.builtIn.map((r) => (
              <div key={r.id} className="glass p-3 grid gap-1" style={{ borderRadius: 16 }}>
                <b>{r.label}</b>
                <span className="text-[13px] muted">{r.description}</span>
                <PermChips ids={r.permissions} cat={cat} />
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function PermChips({ ids, cat }: { ids: string[]; cat: Catalogue }) {
  const all = ids.length >= cat.permissions.length;
  if (all) return <div><span className="chip tone-ok">Every permission</span></div>;
  return (
    <div className="flex flex-wrap gap-1">
      {GROUPS.flatMap((g) => g.ids.filter((id) => ids.includes(id)).map((id) => (
        <span key={id} className="chip text-[11px]" style={{ borderColor: g.tone, color: g.tone }} title={cat.permissions.find((p) => p.id === id)?.description}>{cat.permissions.find((p) => p.id === id)?.description.split(/[,;:]/)[0]}</span>
      )))}
    </div>
  );
}

function RoleEditor({ cat, role, mine, onDone }: { cat: Catalogue; role: Custom | null; mine: Set<string> | null; onDone: (msg?: string) => void }) {
  const { orgId } = useSession();
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [perms, setPerms] = useState<Set<string>>(new Set(role?.permissions ?? ["org.view"]));
  const [err, setErr] = useState<ApiError | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      const body = { name, description, permissions: [...perms] };
      if (role) await api("PUT", `/orgs/${orgId}/roles/${role.id}`, body); else await api("POST", `/orgs/${orgId}/roles`, body);
      onDone(role ? `Role ${name} saved. It applies to its people at once.` : `Role ${name} created.`);
    } catch (x) { setErr(x as ApiError); }
  };
  return (
    <form onSubmit={save} className="glass p-4 mb-3 grid gap-3" style={{ borderRadius: 18 }} aria-label={role ? `Edit ${role.name}` : "New custom role"}>
      <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))" }}>
        <div className="field"><label htmlFor="role-name">Name</label><input id="role-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Deliverability desk" />{err?.field("name") && <span className="text-[13px] tone-danger">{err.field("name")}</span>}</div>
        <div className="field"><label htmlFor="role-desc">What it's for (optional)</label><input id="role-desc" className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Watches bounces and suppressions" /></div>
      </div>
      <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
        {GROUPS.map((g) => (
          <fieldset key={g.title} className="grid gap-2 p-3 rounded-[14px] border" style={{ borderColor: g.tone }}>
            <legend className="px-1 text-[13px] font-bold" style={{ color: g.tone }}>{g.title}</legend>
            {g.ids.map((id) => {
              const p = cat.permissions.find((x) => x.id === id); if (!p) return null;
              const locked = !!mine && !mine.has(id);
              return (
                <label key={id} className="flex items-center gap-3 text-[14px]" title={locked ? "You can't give a permission you don't have yourself" : undefined} style={{ opacity: locked ? 0.55 : 1 }}>
                  <Toggle small on={perms.has(id)} disabled={locked} label={p.description} onChange={(v) => { const n = new Set(perms); if (v) n.add(id); else n.delete(id); setPerms(n); }} />
                  {p.description}
                </label>
              );
            })}
          </fieldset>
        ))}
      </div>
      {err && !err.field("name") && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
      <div className="flex gap-2"><button className="btn btn-primary" disabled={name.trim().length < 2}>{role ? "Save role" : "Create role"}</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

function Scopes({ member, types, onClose }: { member: Member; types: string[]; onClose: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [options, setOptions] = useState<Record<string, { id: string; label: string }[]>>({});
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    void (async () => {
      const cur = await api<Scope[]>("GET", `/orgs/${orgId}/members/${member.id}/scopes`);
      setPicked(new Set(cur.map((s) => `${s.type}:${s.id}`)));
      const out: Record<string, { id: string; label: string }[]> = {};
      for (const t of types) {
        const src = SCOPE_SOURCES[t]; if (!src) continue;
        try { out[t] = (await api<any[]>("GET", `/orgs/${orgId}/${src.path}`)).map((x) => ({ id: x.id, label: src.label(x) })); } catch { out[t] = []; }
      }
      setOptions(out);
    })().catch((e) => setErr((e as ApiError).message));
  }, [orgId, member.id, types]);
  const save = async () => {
    try {
      await api("PUT", `/orgs/${orgId}/members/${member.id}/scopes`, { scopes: [...(picked ?? [])].map((k) => { const [type, id] = k.split(":"); return { type, id }; }) });
      notify(picked?.size ? `${member.name} is now limited to what you picked.` : `${member.name} isn't limited any more.`); onClose();
    } catch (e) { setErr((e as ApiError).message); }
  };
  return (
    <div className="glass p-4 mt-3 grid gap-3" style={{ borderRadius: 18, borderColor: "var(--accent-2)" }} role="dialog" aria-label={`Limit ${member.name}`}>
      <div className="flex items-center gap-2"><b className="flex-1">Limit {member.name} ({member.role_label})</b><button className="icon-btn" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
      <p className="text-[13px] muted m-0">Pick things in a group to limit {member.name}&apos;s changes in that group to just those. Groups with nothing picked aren&apos;t limited. Seeing things is never limited.</p>
      {picked === null ? <span className="muted" role="status">Loading…</span> : (
        <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
          {types.filter((t) => SCOPE_SOURCES[t]).map((t) => (
            <fieldset key={t} className="grid gap-1 p-3 rounded-[14px] border border-[var(--border)]">
              <legend className="px-1 text-[13px] font-bold">{SCOPE_SOURCES[t].title}</legend>
              {(options[t] ?? []).length === 0 && <span className="text-[13px] muted">None yet</span>}
              {(options[t] ?? []).map((o) => (
                <label key={o.id} className="flex items-center gap-2 text-[14px]">
                  <input type="checkbox" checked={picked.has(`${t}:${o.id}`)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(`${t}:${o.id}`); else n.delete(`${t}:${o.id}`); setPicked(n); }} />
                  <span className="break-all">{o.label}</span>
                </label>
              ))}
            </fieldset>
          ))}
        </div>
      )}
      {err && <span role="alert" className="text-[13px] tone-danger">{err}</span>}
      <div className="flex gap-2"><button className="btn btn-primary" onClick={() => void save()}>Save limits</button><button className="btn" onClick={onClose}>Cancel</button></div>
    </div>
  );
}
