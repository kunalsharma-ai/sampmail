"use client";

import { useEffect, useState } from "react";
import { Archive, Download, Lock, RotateCcw, ShieldAlert, ShieldCheck, ShieldX, Unlock } from "lucide-react";
import type { ApiError } from "@/lib/api";
import { wm } from "@/lib/webmail";
import { fmt } from "@/views/MailLater";

export interface Threat { action: "warn" | "quarantine" | "released"; kinds: string[]; reasons: { kind: string; severity: string; detail: string; file?: string }[]; at: string }
interface Held { id: string; fromAddress: string; subject: string; reasons: Threat["reasons"]; size: number; status: "held" | "released" | "deleted" | "expired"; releaseRequestedAt: string | null; decidedAt: string | null; expiresAt: string; at: string }

const KIND: Record<string, string> = { lookalike: "Lookalike sender", impersonation: "Pretends to be a colleague", spoof: "Forged sender", attachment: "Risky attachment" };

/** Why SampMail warned about a message (only for stamps the server signed). */
export function ThreatBanner({ t }: { t: Threat }) {
  if (t.action === "released") return (
    <div role="status" className="text-[13px] flex items-start gap-2 p-2 rounded-[10px]" style={{ background: "#E7C58B1c", border: "1px solid #E7C58B66" }}>
      <ShieldCheck size={15} className="shrink-0 mt-0.5" style={{ color: "#E7C58B" }} aria-hidden="true" />
      <span>An administrator checked this message and released it to you. It was first held because: {t.reasons.slice(0, 2).map((r) => r.detail).join(" ")}</span>
    </div>);
  return (
    <div role="alert" className="text-[14px] grid gap-1 p-3 rounded-[12px]" style={{ background: "#FF71851a", border: "1px solid #FF718566" }}>
      <span className="flex items-center gap-2 font-bold" style={{ color: "#FF7185" }}><ShieldAlert size={16} aria-hidden="true" /> Be careful with this message</span>
      <ul className="m-0 pl-5 grid gap-0.5">{t.reasons.slice(0, 5).map((r, i) => <li key={i}><b>{KIND[r.kind] ?? r.kind}:</b> {r.file ? `${r.file}: ` : ""}{r.detail}</li>)}</ul>
      <span className="text-[13px] muted">Don&rsquo;t open attachments, click links or reply with payment or sign-in details. If it claims to be from someone you know, check with them another way.</span>
    </div>);
}

/** Mail SampMail held away from this mailbox, and asking an administrator to release it. */
export function HeldList({ onError }: { onError: (e: ApiError) => void }) {
  const [items, setItems] = useState<Held[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = () => wm<Held[]>("GET", "/quarantine").then(setItems).catch(onError);
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const ask = async (h: Held) => { try { await wm("POST", `/quarantine/${h.id}/request`); await load(); } catch (e) { onError(e as ApiError); } };
  if (!items) return <span className="muted p-3" role="status">Loading…</span>;
  if (!items.length) return <span className="muted p-3">Nothing held. Messages that look dangerous are kept here instead of your inbox.</span>;
  return (
    <ul className="list-none m-0 p-0 grid gap-1" aria-label="Held for safety">
      {items.map((h) => (
        <li key={h.id} className="px-3 py-2 rounded-[12px] grid gap-1 border-b border-[var(--border)]">
          <span className="flex items-center gap-2"><span className="flex-1 truncate font-bold">{h.subject || "(no subject)"}</span>
            <span className={`chip ${h.status === "held" ? "tone-danger" : h.status === "released" ? "tone-success" : ""}`}>{h.status === "held" ? (h.releaseRequestedAt ? "Asked to release" : "Held") : h.status === "released" ? "Released" : h.status === "deleted" ? "Deleted" : "Expired"}</span></span>
          <span className="text-[13px] muted truncate">From {h.fromAddress} · {fmt(h.at)}</span>
          <button className="text-left text-[13px] underline cursor-pointer bg-transparent border-0 p-0" style={{ color: "var(--accent)" }} onClick={() => setOpen(open === h.id ? null : h.id)} aria-expanded={open === h.id}>Why was it held?</button>
          {open === h.id && <ul className="m-0 pl-5 text-[13px]">{h.reasons.map((r, i) => <li key={i}>{r.file ? `${r.file}: ` : ""}{r.detail}</li>)}</ul>}
          {h.status === "held" && !h.releaseRequestedAt && <button className="btn btn-sm justify-self-start" onClick={() => void ask(h)}><ShieldX size={12} /> I was expecting this: ask to release</button>}
          {h.status === "held" && <span className="text-[12px] muted">Kept until {fmt(h.expiresAt)}, then deleted.</span>}
        </li>))}
    </ul>
  );
}

interface MyBackup { id: string; kind: string; status: string; startedAt: string; finishedAt: string | null; folders: number; messages: number; bytes: number; error: string | null }
interface MyRestore { id: string; status: string; restored: number; skipped: number; targetFolder: string | null; error: string | null; createdAt: string }
interface SnapFolder { path: string; messages: number; bytes: number }
const kb = (n: number) => n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

/** The owner's own backups: back up now, bring back folders into a separate "Restored …" folder, download as mbox. */
export function BackupList({ onError, onRestored }: { onError: (e: ApiError) => void; onRestored: () => void }) {
  const [d, setD] = useState<{ available: boolean; backups: MyBackup[]; restores: MyRestore[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [folders, setFolders] = useState<SnapFolder[] | null>(null);
  const [pick, setPick] = useState<string[]>([]);
  const load = () => wm<typeof d>("GET", "/backups").then(setD).catch(onError);
  useEffect(() => { void load(); const t = setInterval(() => void load(), 10_000); return () => clearInterval(t); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPick([]); setFolders(null); if (open) wm<SnapFolder[]>("GET", `/backups/${open}/folders`).then(setFolders).catch(onError); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); await load(); } catch (e) { onError(e as ApiError); } };
  const download = (id: string, folder?: string) => act(async () => {
    const blob = await wm<Blob>("GET", `/backups/${id}/download${folder ? `?folder=${encodeURIComponent(folder)}` : ""}`, undefined, true);
    const u = URL.createObjectURL(blob); const a = document.createElement("a");
    a.href = u; a.download = `${folder ?? "mailbox"}.mbox`; a.click(); setTimeout(() => URL.revokeObjectURL(u), 10_000);
  });
  if (!d) return <span className="muted p-3" role="status">Loading…</span>;
  if (!d.available) return <span className="muted p-3">Backups aren't turned on for this server yet. Ask your admin.</span>;
  const running = d.backups.some((b) => b.status === "running");
  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-2 px-2">
        <span className="flex-1 text-[13px] muted">Your mailbox is backed up automatically. Restoring never changes what you have now: mail comes back in a new folder.</span>
        <button className="btn btn-sm" disabled={running} onClick={() => void act(() => wm("POST", "/backups"))}><Archive size={12} /> {running ? "Backing up…" : "Back up now"}</button>
      </div>
      {d.restores.length > 0 && <ul className="list-none m-0 p-0 grid gap-1" aria-label="Restores">
        {d.restores.slice(0, 5).map((r) => <li key={r.id} className="px-3 py-2 rounded-[12px] text-[13px]" style={{ background: "var(--surface)" }}>
          {r.status === "done" ? (r.targetFolder ? `Restored ${r.restored} messages into "${r.targetFolder}"` : `Your admin put back ${r.restored} missing messages where they were`) : r.status === "failed" ? `Restore failed: ${r.error ?? ""}` : "Restoring…"} · {fmt(r.createdAt)}</li>)}
      </ul>}
      {!d.backups.length && <span className="muted p-3">No backups yet.</span>}
      <ul className="list-none m-0 p-0 grid gap-1" aria-label="Backups">
        {d.backups.map((b) => (
          <li key={b.id} className="px-3 py-2 rounded-[12px] grid gap-1 border-b border-[var(--border)]">
            <span className="flex items-center gap-2"><span className="flex-1 font-bold">{fmt(b.startedAt)}</span>
              <span className={`chip ${b.status === "done" ? "tone-success" : b.status === "failed" ? "tone-danger" : "tone-info"}`}>{b.status === "done" ? "Complete" : b.status === "failed" ? "Failed" : "Running"}</span></span>
            {b.status === "done" && <span className="text-[13px] muted">{b.messages} messages in {b.folders} folders · {kb(b.bytes)}</span>}
            {b.error && <span className="text-[13px] tone-danger">{b.error}</span>}
            {b.status === "done" && <button className="text-left text-[13px] underline cursor-pointer bg-transparent border-0 p-0" style={{ color: "var(--accent)" }} onClick={() => setOpen(open === b.id ? null : b.id)} aria-expanded={open === b.id}>Restore or download</button>}
            {open === b.id && (folders ? <fieldset className="grid gap-1 border-0 p-0 m-0">
              <legend className="text-[13px] mb-1">Choose folders (none chosen means all)</legend>
              {folders.map((f) => <label key={f.path} className="flex items-center gap-2 text-[13px]">
                <input type="checkbox" checked={pick.includes(f.path)} onChange={(e) => setPick(e.target.checked ? [...pick, f.path] : pick.filter((x) => x !== f.path))} />
                <span className="flex-1">{f.path === "INBOX" ? "Inbox" : f.path} ({f.messages})</span>
                <button type="button" className="btn btn-sm" aria-label={`Download ${f.path}`} onClick={() => void download(b.id, f.path)}><Download size={12} /></button></label>)}
              <span className="flex gap-2 mt-1">
                <button className="btn btn-sm btn-primary" onClick={() => void act(async () => { await wm("POST", `/backups/${b.id}/restore`, { folders: pick.length ? pick : null }); setOpen(null); onRestored(); })}><RotateCcw size={12} /> Restore {pick.length ? `${pick.length} folder${pick.length > 1 ? "s" : ""}` : "everything"}</button>
                <button className="btn btn-sm" onClick={() => void download(b.id)}><Download size={12} /> Download all (mbox)</button>
              </span>
            </fieldset> : <span className="muted text-[13px]" role="status">Loading…</span>)}
          </li>))}
      </ul>
    </div>
  );
}

interface ConfRow { id: string; subject: string; createdAt: string; expiresAt: string; state: "active" | "expired" | "revoked" | "erased"; verify: string; files: number; replies: number; recipients: { address: string; opens: number; firstOpenedAt: string | null; revoked: boolean; locked: boolean }[] }
interface ConfDetail { id: string; subject: string; expiresAt: string; state: ConfRow["state"]; text: string | null; attachments: { index: number; filename: string; size: number }[]; recipients: { id: string; address: string; opens: number; firstOpenedAt: string | null; revoked: boolean; locked: boolean }[]; events: { action: string; address: string | null; ip: string | null; at: string }[]; replies: { id: string; from: string; at: string; text: string | null }[] }
const STATE: Record<ConfRow["state"], [string, string]> = { active: ["Can be opened", "tone-success"], expired: ["Expired", ""], revoked: ["Withdrawn", "tone-danger"], erased: ["Erased", ""] };
const ACTION: Record<string, string> = { sent: "Sent", opened: "Opened", code_sent: "Asked for a code", wrong_code: "Wrong code", locked: "Locked after wrong codes", unlocked: "Unlocked", replied: "Replied", revoked: "Withdrawn", erased: "Erased after expiry" };

/** Messages sent confidentially: who opened them, replies, withdraw, unlock, longer expiry. */
export function ConfidentialList({ onError }: { onError: (e: ApiError) => void }) {
  const [rows, setRows] = useState<ConfRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [d, setD] = useState<ConfDetail | null>(null);
  const load = () => wm<ConfRow[]>("GET", "/confidential").then(setRows).catch(onError);
  const loadOne = (id: string) => wm<ConfDetail>("GET", `/confidential/${id}`).then(setD).catch(onError);
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setD(null); if (open) void loadOne(open); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); await load(); if (open) await loadOne(open); } catch (e) { onError(e as ApiError); } };
  if (!rows) return <span className="muted p-3" role="status">Loading…</span>;
  if (!rows.length) return <span className="muted p-3">Nothing sent confidentially yet. Tick &ldquo;Send confidentially&rdquo; when you write a message.</span>;
  return (
    <ul className="list-none m-0 p-0 grid gap-1" aria-label="Confidential">
      {rows.map((r) => (
        <li key={r.id} className="px-3 py-2 rounded-[12px] grid gap-1 border-b border-[var(--border)]">
          <span className="flex items-center gap-2"><Lock size={13} aria-hidden="true" /><span className="flex-1 truncate font-bold">{r.subject || "(no subject)"}</span><span className={`chip ${STATE[r.state][1]}`}>{STATE[r.state][0]}</span></span>
          <span className="text-[13px] muted">{r.recipients.map((x) => `${x.address} ${x.revoked ? "(withdrawn)" : x.locked ? "(locked)" : x.opens ? `(opened ${x.opens}×)` : "(not opened)"}`).join(", ")}</span>
          <span className="text-[12px] muted">Sent {fmt(r.createdAt)} · {r.state === "active" ? `until ${fmt(r.expiresAt)}` : ""}{r.replies ? ` · ${r.replies} ${r.replies === 1 ? "reply" : "replies"}` : ""}</span>
          <button className="text-left text-[13px] underline cursor-pointer bg-transparent border-0 p-0" style={{ color: "var(--accent)" }} onClick={() => setOpen(open === r.id ? null : r.id)} aria-expanded={open === r.id}>{open === r.id ? "Hide details" : "Details and activity"}</button>
          {open === r.id && (!d ? <span className="muted text-[13px]" role="status">Loading…</span> : <div className="grid gap-2 text-[13px]">
            {d.text != null && <div className="p-2 rounded-[8px] whitespace-pre-wrap max-h-[160px] overflow-auto" style={{ background: "var(--surface)" }}>{d.text}</div>}
            <ul className="list-none m-0 p-0 grid gap-1" aria-label="Recipients">{d.recipients.map((x) => (
              <li key={x.id} className="flex items-center gap-2 flex-wrap"><span className="flex-1">{x.address} · {x.revoked ? "withdrawn" : x.locked ? "locked after wrong codes" : x.opens ? `opened ${x.opens}× (first ${fmt(x.firstOpenedAt!)})` : "not opened yet"}</span>
                {x.locked && !x.revoked && d.state === "active" && <button className="btn btn-sm" onClick={() => void act(() => wm("POST", `/confidential/${d.id}/recipients/${x.id}/unlock`))}><Unlock size={12} /> Unlock</button>}
                {!x.revoked && d.state === "active" && <button className="btn btn-sm" onClick={() => void act(() => wm("POST", `/confidential/${d.id}/recipients/${x.id}/revoke`))}><ShieldX size={12} /> Withdraw for them</button>}
              </li>))}</ul>
            {d.replies.length > 0 && <div className="grid gap-1"><b>Replies</b>{d.replies.map((x) => <div key={x.id} className="p-2 rounded-[8px] whitespace-pre-wrap" style={{ background: "var(--surface)" }}><span className="muted block">{x.from} · {fmt(x.at)}</span>{x.text ?? "(erased)"}</div>)}</div>}
            <details><summary className="cursor-pointer">Activity ({d.events.length})</summary>
              <ul className="m-0 pl-5">{d.events.map((e, i) => <li key={i}>{fmt(e.at)} · {ACTION[e.action] ?? (e.action.startsWith("downloaded:") ? `Downloaded ${e.action.slice(11)}` : e.action)}{e.address ? ` · ${e.address}` : ""}{e.ip ? ` · ${e.ip}` : ""}</li>)}</ul></details>
            {d.state === "active" && <span className="flex gap-2 flex-wrap">
              <button className="btn btn-sm" onClick={() => void act(() => wm("POST", `/confidential/${d.id}/expiry`, { days: 30 }))}>Keep 30 days from sending</button>
              <button className="btn btn-sm" style={{ color: "#FF7185" }} onClick={() => void act(() => wm("POST", `/confidential/${d.id}/revoke`))}><ShieldX size={12} /> Withdraw for everyone</button>
            </span>}
          </div>)}
        </li>))}
    </ul>
  );
}
