"use client";

import { useCallback, useEffect, useState } from "react";
import { Archive, History, Lock, Play, RotateCcw, ShieldAlert, Siren } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, can } from "@/lib/api";

interface Policy { enabled: boolean; everyHours: number; keepDays: number; immutableDays: number; alertDeletePct: number }
interface Changes { previous: number; current: number; added: number; deleted: number; rewritten: number }
interface MailboxRow { id: string; address: string; status: string; lastBackupAt: string | null; lastStatus: string | null; messages: number | null; bytes: number | null; backups: number }
interface Alert { id: string; mailboxId: string; address: string; kind: "mass_deletion" | "mass_rewrite"; detail: Changes; goodSnapshotId: string; goodAt: string | null; createdAt: string; resolvedAt: string | null; resolution: string | null }
interface Job { id: string; address: string; target: string; status: string; restored: number; skipped: number; targetFolder: string | null; error: string | null; createdAt: string; finishedAt: string | null }
interface Overview { available: boolean; policy: Policy; mailboxes: MailboxRow[]; alerts: Alert[]; jobs: Job[] }
interface Snap { id: string; kind: string; status: string; startedAt: string; finishedAt: string | null; folders: number; messages: number; bytes: number; newMessages: number; lockedUntil: string | null; error: string | null; changes: Changes | null }

const when = (s: string | null) => (s ? new Date(s).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
const size = (n: number | null) => (n == null ? "" : n > 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const Err = ({ err }: { err: ApiError | null }) => err ? <div role="alert" className="text-[14px] tone-danger">{err.fields.length ? err.fields.map((f) => f.problem).join(" ") : err.message}</div> : null;
const KIND: Record<string, string> = { scheduled: "Automatic", manual: "Started by an admin", self: "Started by the owner", before_restore: "Taken before a restore" };
const changeText = (c: Changes | null) => !c ? "" : c.previous === 0 ? "first backup" : [c.added && `${c.added} new`, c.deleted && `${c.deleted} deleted`, c.rewritten && `${c.rewritten} replaced`].filter(Boolean).join(", ") || "no changes";

/** Backups, restores and ransomware recovery (live mode). */
export function LiveBackups() {
  const { orgId, org, me } = useSession();
  const { notify } = useStore();
  const [o, setO] = useState<Overview | null>(null);
  const [pol, setPol] = useState<Policy | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [snaps, setSnaps] = useState<Snap[] | null>(null);
  const [rec, setRec] = useState({ before: "", target: "original" as "original" | "folder" });
  const load = useCallback(() => api<Overview>("GET", `/orgs/${orgId}/backups`).then((x) => { setO(x); setPol(x.policy); }).catch(setErr), [orgId]);
  useEffect(() => { void load(); const t = setInterval(() => void load(), 15_000); return () => clearInterval(t); }, [load]);
  const loadSnaps = useCallback((mb: string) => api<Snap[]>("GET", `/orgs/${orgId}/backups/mailboxes/${mb}`).then(setSnaps).catch(setErr), [orgId]);
  useEffect(() => { if (open) void loadSnaps(open); else setSnaps(null); }, [open, loadSnaps]);
  if (!can(org, "backups.manage")) return <section className="glass p-5 mt-4"><p className="m-0 muted">Backups are for owners, admins, mailbox and security administrators.</p></section>;
  if (!o || !pol) return <section className="glass p-5 mt-4"><Err err={err} />{!err && <span className="muted" role="status">Loading…</span>}</section>;
  const mfa = !!me?.mfaEnabled || me?.signedInWith === "sso";
  const run = async (fn: () => Promise<unknown>, ok: string) => { setErr(null); try { await fn(); notify(ok); await load(); if (open) await loadSnaps(open); } catch (e) { setErr(e as ApiError); } };
  const openAlerts = o.alerts.filter((a) => !a.resolvedAt);
  return (
    <div className="grid gap-4 mt-4">
      {!o.available && <section className="glass p-4 tone-warn text-[14px]">Backups aren&rsquo;t switched on for this server yet (the hosting team sets BACKUP_DIR and the mail server&rsquo;s background access).</section>}
      {openAlerts.map((a) => (
        <section key={a.id} role="alert" className="glass p-5 grid gap-2" style={{ border: "2px solid #FF7185", background: "rgba(255,113,133,0.10)" }}>
          <h2 className="text-[18px] font-bold m-0 flex items-center gap-2" style={{ color: "#FF7185" }}><Siren size={18} /> {a.address}: {a.kind === "mass_rewrite" ? "messages replaced by scrambled copies" : "most mail deleted"}</h2>
          <p className="m-0 text-[14px]">Since the backup before ({when(a.goodAt)}), {a.kind === "mass_rewrite" ? `${a.detail.rewritten} of ${a.detail.previous} messages were replaced` : `${a.detail.deleted} of ${a.detail.previous} messages were deleted`}. That&rsquo;s how ransomware and stolen passwords look. Change the mailbox password first, then restore. The good backup is kept for 90 days.</p>
          <div className="flex gap-2 flex-wrap">
            <button className="btn btn-primary btn-sm" disabled={!mfa} onClick={() => { if (window.confirm(`Put ${a.address} back as it was at ${when(a.goodAt)}? Messages there now stay; missing ones come back.`)) void run(() => api("POST", `/orgs/${orgId}/backups/snapshots/${a.goodSnapshotId}/restore`, { target: "original" }), "Restore queued. It runs in the background."); }}><RotateCcw size={14} /> Restore from {when(a.goodAt)}</button>
            <button className="btn btn-sm" onClick={() => { const r = window.prompt("What was done? (for the record)", "Password reset; restored from backup"); if (r) void run(() => api("POST", `/orgs/${orgId}/backups/alerts/${a.id}/resolve`, { resolution: r }), "Alert resolved."); }}>Mark as handled</button>
          </div>
        </section>))}
      <Err err={err} />
      <section className="glass p-5 grid gap-3" aria-label="Backup schedule">
        <h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><Archive size={18} /> Every mailbox, backed up automatically</h2>
        <p className="m-0 muted text-[14px]">Only changed mail is copied each time, encrypted with your organisation&rsquo;s key (Encryption keys tab). New backups are locked: nobody, owners included, can delete them for the locked period, so an attacker who gets admin access can&rsquo;t wipe them.</p>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 items-end">
          <label className="flex items-center gap-2 text-[14px]"><input type="checkbox" checked={pol.enabled} onChange={(e) => setPol({ ...pol, enabled: e.target.checked })} /> On</label>
          {([["everyHours", "Every (hours)"], ["keepDays", "Keep for (days)"], ["immutableDays", "Locked for (days)"], ["alertDeletePct", "Alert if % deleted"]] as const).map(([k, l]) => (
            <div key={k} className="field"><label htmlFor={`bp-${k}`}>{l}</label><input id={`bp-${k}`} className="input" inputMode="numeric" value={pol[k]} onChange={(e) => setPol({ ...pol, [k]: Number(e.target.value.replace(/\D/g, "")) || 0 })} /></div>))}
        </div>
        <button className="btn btn-sm justify-self-start" disabled={!mfa} title={mfa ? undefined : "Needs two-step sign-in"} onClick={() => void run(() => api("PUT", `/orgs/${orgId}/backups/policy`, pol), "Backup schedule saved.")}>Save schedule</button>
      </section>
      <section className="glass p-5 grid gap-3" aria-label="Ransomware recovery">
        <h2 className="text-[18px] font-bold m-0 flex items-center gap-2"><History size={18} /> Put everything back as it was</h2>
        <p className="m-0 muted text-[14px]">For an attack on many mailboxes: each one is restored from its last backup before the moment you choose. Mail there now is kept; a backup of the current state is taken first.</p>
        <div className="flex gap-3 flex-wrap items-end">
          <div className="field"><label htmlFor="rec-before">Before</label><input id="rec-before" type="datetime-local" className="input" value={rec.before} onChange={(e) => setRec({ ...rec, before: e.target.value })} /></div>
          <div className="field"><label htmlFor="rec-target">Put mail</label><select id="rec-target" className="input" value={rec.target} onChange={(e) => setRec({ ...rec, target: e.target.value as "original" | "folder" })}><option value="original">Back where it was</option><option value="folder">In a separate &ldquo;Restored&rdquo; folder</option></select></div>
          <button className="btn btn-primary" disabled={!mfa || !rec.before} onClick={() => { if (window.confirm("Restore every mailbox from its last backup before that moment?")) void run(async () => { const r = await api<{ queued: unknown[]; noBackup: string[] }>("POST", `/orgs/${orgId}/backups/recover`, { before: new Date(rec.before).toISOString(), target: rec.target }); if (r.noBackup.length) notify(`${r.noBackup.length} mailboxes had no backup from before then.`); }, "Recovery queued for every mailbox."); }}><RotateCcw size={14} /> Recover all mailboxes</button>
        </div>
        {!mfa && <p className="m-0 text-[13px] tone-warn"><Lock size={12} className="inline" /> Restoring needs two-step sign-in on your account.</p>}
      </section>
      <section className="glass p-5 grid gap-2" aria-label="Mailboxes">
        <h2 className="text-[18px] font-bold m-0">Mailboxes</h2>
        <ul className="list-none m-0 p-0 grid gap-2">{o.mailboxes.map((m) => (
          <li key={m.id} className="p-3 rounded-[12px] grid gap-2" style={{ background: "var(--surface)" }}>
            <div className="flex gap-3 items-center flex-wrap">
              <div className="flex-1 min-w-[220px]"><div className="font-semibold">{m.address}</div>
                <div className="text-[12px] muted">{m.lastBackupAt ? `Last backup ${when(m.lastBackupAt)}${m.lastStatus === "failed" ? " (failed)" : m.lastStatus === "running" ? " (running)" : ""} · ${m.messages ?? 0} messages · ${size(m.bytes)} · ${m.backups} kept` : "Not backed up yet"}</div></div>
              <button className="btn btn-sm" onClick={() => void run(() => api("POST", `/orgs/${orgId}/backups/mailboxes/${m.id}/run`), `Backing up ${m.address}…`)} disabled={!o.available}><Play size={14} /> Back up now</button>
              <button className="btn btn-sm" aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>{open === m.id ? "Hide backups" : "Backups"}</button>
            </div>
            {open === m.id && snaps && <ul className="list-none m-0 p-0 grid gap-1" aria-label={`Backups of ${m.address}`}>{snaps.map((s) => (
              <li key={s.id} className="flex gap-2 items-center flex-wrap text-[13px] px-2 py-1 rounded-[8px]" style={{ background: "var(--surface-2)" }}>
                <span className="flex-1 min-w-[240px]">{when(s.startedAt)} · {KIND[s.kind] ?? s.kind} · {s.status === "done" ? `${s.messages} messages, ${changeText(s.changes)}` : s.status === "running" ? "running…" : `failed: ${s.error}`}</span>
                {s.lockedUntil && new Date(s.lockedUntil) > new Date() && <span className="chip" title="Can't be deleted before then"><Lock size={11} /> until {new Date(s.lockedUntil).toLocaleDateString()}</span>}
                {s.changes && (s.changes.rewritten > 0 || s.changes.deleted > s.changes.previous * 0.3) && <span className="chip" style={{ color: "#FF7185" }}><ShieldAlert size={11} /> big change</span>}
                {s.status === "done" && <>
                  <button className="btn btn-sm" disabled={!mfa} onClick={() => void run(() => api("POST", `/orgs/${orgId}/backups/snapshots/${s.id}/restore`, { target: "folder" }), "Restore into a separate folder queued.")}>Restore to a folder</button>
                  <button className="btn btn-sm" disabled={!mfa} onClick={() => { if (window.confirm("Put missing messages back where they were?")) void run(() => api("POST", `/orgs/${orgId}/backups/snapshots/${s.id}/restore`, { target: "original" }), "Restore queued."); }}>Restore in place</button>
                </>}
              </li>))}</ul>}
          </li>))}</ul>
      </section>
      {o.jobs.length > 0 && <section className="glass p-5 grid gap-2" aria-label="Restores">
        <h2 className="text-[18px] font-bold m-0">Restores</h2>
        <ul className="list-none m-0 p-0 grid gap-1 text-[13px]">{o.jobs.map((j) => (
          <li key={j.id} className="flex gap-2 flex-wrap"><span className="chip" style={{ color: j.status === "done" ? "#00CFA6" : j.status === "failed" ? "#FF7185" : "#E7C58B" }}>{j.status}</span>
            <span>{j.address} · {when(j.createdAt)} · {j.target === "original" ? "in place" : `into ${j.targetFolder ?? "a Restored folder"}`} · {j.restored} restored, {j.skipped} already there{j.error ? ` · ${j.error}` : ""}</span></li>))}</ul>
      </section>}
    </div>
  );
}
