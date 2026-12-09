"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Copy, ShieldCheck, Trash2, UserPlus } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";

type Role = "owner" | "admin" | "billing" | "developer" | "member";
const ROLES: { id: Role; label: string; desc: string }[] = [
  { id: "owner", label: "Owner", desc: "Everything, including other owners" },
  { id: "admin", label: "Admin", desc: "Team, settings, domains and modules" },
  { id: "developer", label: "Developer", desc: "Domains, modules, keys and templates" },
  { id: "billing", label: "Billing", desc: "Plans and invoices" },
  { id: "member", label: "Member", desc: "Their own mail, read-only elsewhere" },
];
interface Member { id: string; email: string; name: string; role: Role; mfa_enabled: boolean; created_at: string }
interface Invitation { id: string; email: string; role: Role; created_at: string; expires_at: string; expired: boolean; invited_by: string | null; email_status: string | null }
const EMAIL_STATUS: Record<string, string> = { queued: "Email waiting to send", sending: "Email sending", deferred: "Email delayed, retrying", accepted: "Email sent", failed: "Email failed", bounced: "Email bounced", suppressed: "Address suppressed", expired: "Email expired" };

/** Team members and invitations for the current organisation (live mode). */
export function LiveTeam() {
  const { orgId, org, me, refresh } = useSession();
  const { notify } = useStore();
  const canManage = org?.role === "owner" || org?.role === "admin";
  const [members, setMembers] = useState<Member[] | null>(null);
  const [invites, setInvites] = useState<Invitation[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [err, setErr] = useState<ApiError | null>(null);
  const [manual, setManual] = useState<{ email: string; link: string; problem: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setMembers(await api<Member[]>("GET", `/orgs/${orgId}/members`));
      if (canManage) setInvites(await api<Invitation[]>("GET", `/orgs/${orgId}/invitations`));
    } catch (e) { notify((e as ApiError).message); }
  }, [orgId, canManage, notify]);
  useEffect(() => { void load(); }, [load]);

  const invite = async (e: FormEvent) => {
    e.preventDefault(); setErr(null); setManual(null); setBusy(true);
    try {
      const r = await api<{ email: string; emailed: boolean; emailProblem: string | null; link: string | null }>("POST", `/orgs/${orgId}/invitations`, { email, role });
      if (r.emailed) notify(`Invitation emailed to ${r.email}.`);
      else if (r.link) setManual({ email: r.email, link: r.link.startsWith("#") ? window.location.origin + window.location.pathname + r.link : r.link, problem: r.emailProblem ?? "" });
      setEmail(""); void load();
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const changeRole = async (m: Member, r: Role) => {
    try { await api("PATCH", `/orgs/${orgId}/members/${m.id}`, { role: r }); notify(`${m.name} is now ${ROLES.find((x) => x.id === r)?.label}.`); void load(); if (m.id === me?.id) void refresh(); }
    catch (e) { notify((e as ApiError).message); void load(); }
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
  const roleChoices = ROLES.filter((r) => r.id !== "owner" || org?.role === "owner");

  return (
    <section className="mt-7" aria-labelledby="team-h">
      <h2 id="team-h" className="text-[20px] font-bold mb-1">Team</h2>
      <p className="muted text-[14px] mb-3">People in {org?.name}. {canManage ? "Invite people by email; they choose their own password." : "Owners and admins can invite people and change roles."}</p>

      {canManage && (
        <form onSubmit={invite} className="glass p-3 flex gap-2 flex-wrap items-start" style={{ borderRadius: 18 }} noValidate aria-label="Invite someone">
          <div className="flex-1 min-w-[220px] grid gap-1">
            <label htmlFor="inv-email" className="sr-only">Email to invite</label>
            <input id="inv-email" className="input" type="email" placeholder="colleague@yourcompany.com" value={email} onChange={(e) => setEmail(e.target.value)} aria-invalid={!!err?.field("email")} />
            {(err?.field("email") || (err && !err.fields.length)) && <span role="alert" className="text-[13px] tone-danger px-1">{err.field("email") ?? err.message}</span>}
          </div>
          <label htmlFor="inv-role" className="sr-only">Role</label>
          <select id="inv-role" className="input w-auto" value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {roleChoices.map((r) => <option key={r.id} value={r.id}>{r.label}: {r.desc}</option>)}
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
                    {canManage && (m.role !== "owner" || org?.role === "owner") ? (
                      <><label htmlFor={`role-${m.id}`} className="sr-only">Role for {m.name}</label>
                        <select id={`role-${m.id}`} className="input w-auto py-1" value={m.role} onChange={(e) => changeRole(m, e.target.value as Role)}>
                          {roleChoices.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                        </select></>
                    ) : ROLES.find((r) => r.id === m.role)?.label}
                  </td>
                  <td className="pr-3">{m.mfa_enabled ? <span className="chip tone-ok"><ShieldCheck size={12} /> On</span> : <span className="chip tone-warn">Off</span>}</td>
                  <td>{(canManage && (m.role !== "owner" || org?.role === "owner")) || m.id === me?.id ? (
                    <button className="btn btn-sm" onClick={() => remove(m)} aria-label={m.id === me?.id ? `Leave ${org?.name}` : `Remove ${m.name}`}><Trash2 size={14} /> {m.id === me?.id ? "Leave" : "Remove"}</button>
                  ) : null}</td>
                </tr>
              ))}
              {invites.map((i) => (
                <tr key={i.id} className="border-t border-[var(--border)]">
                  <td className="py-2 pr-3"><span className="break-all">{i.email}</span><span className="block text-[13px] muted">{i.expired ? "Invitation expired" : `Invited${i.invited_by ? ` by ${i.invited_by}` : ""} · until ${new Date(i.expires_at).toLocaleDateString()}`}{i.email_status ? ` · ${EMAIL_STATUS[i.email_status] ?? i.email_status}` : ""}</span></td>
                  <td className="pr-3">{ROLES.find((r) => r.id === i.role)?.label}</td>
                  <td className="pr-3"><span className={`chip ${i.expired ? "tone-warn" : "tone-info"}`}>{i.expired ? "Expired" : "Invited"}</span></td>
                  <td><button className="btn btn-sm" onClick={() => withdraw(i)} aria-label={`Withdraw invitation to ${i.email}`}>Withdraw</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
