"use client";

import { useEffect, useState } from "react";
import { Clock, Pencil, Undo2, X } from "lucide-react";
import { ApiError } from "@/lib/api";
import { wm } from "@/lib/webmail";
import { t } from "@/lib/i18n";

/** Local time as the value of a datetime-local input. */
const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const at = (day: number, hour: number) => { const d = new Date(); d.setDate(d.getDate() + day); d.setHours(hour, 0, 0, 0); return d; };
const nextMonday = () => { const d = new Date(); const add = ((8 - d.getDay()) % 7) || 7; return at(add, 8); };
export const fmt = (iso: string) => new Date(iso).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** Preset times plus a custom one. Calls onPick with an ISO time. */
export function WhenPicker({ title, onPick, onClose, busy, error, laterToday = true }: { title: string; onPick: (iso: string) => void; onClose: () => void; busy?: boolean; error?: string | null; laterToday?: boolean }) {
  const presets: [string, Date][] = [
    ...(laterToday && new Date().getHours() < 19 ? [["Later today", new Date(Date.now() + 3 * 3600e3)] as [string, Date]] : []),
    ["Tomorrow morning", at(1, 8)], ["Tomorrow afternoon", at(1, 13)], ["Monday morning", nextMonday()],
  ];
  const [custom, setCustom] = useState(local(at(1, 9)));
  return (
    <div className="glass glass-panel p-3 grid gap-2 w-full sm:w-[320px]" role="dialog" aria-label={title}>
      <div className="flex items-center"><b className="flex-1 text-[14px]">{title}</b><button type="button" className="icon-btn" aria-label={t("Close")} onClick={onClose}><X size={14} /></button></div>
      {presets.map(([l, d]) => (
        <button key={l} type="button" className="btn btn-sm justify-between" disabled={busy} onClick={() => onPick(d.toISOString())}><span>{l}</span><span className="muted text-[12px]">{fmt(d.toISOString())}</span></button>))}
      <div className="flex gap-2 items-end">
        <div className="field flex-1"><label htmlFor="when-custom" className="text-[12px]">{t("Pick a date and time")}</label><input id="when-custom" type="datetime-local" className="input" value={custom} min={local(new Date())} onChange={(e) => setCustom(e.target.value)} /></div>
        <button type="button" className="btn btn-sm btn-primary" disabled={busy || !custom} onClick={() => onPick(new Date(custom).toISOString())}>{t("Set")}</button>
      </div>
      {error && <span role="alert" className="text-[13px] tone-danger">{error}</span>}
    </div>
  );
}

interface Scheduled { id: string; sendAt: string; subject: string; to: string; status: string; error: string | null; sentAt: string | null; savedToSent: boolean | null }
interface Snoozed { id: string; subject: string; from: string; folder: string; until: string }

/** The "Scheduled" view: messages waiting to go, recently sent ones, and failures. */
export function ScheduledList({ onEdit, onError }: { onEdit: (draftUid: number | null) => void; onError: (e: ApiError) => void }) {
  const [items, setItems] = useState<Scheduled[] | null>(null);
  const load = () => wm<{ items: Scheduled[] }>("GET", "/scheduled").then((r) => setItems(r.items)).catch(onError);
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const edit = async (s: Scheduled) => {
    try { const r = await wm<{ draftUid: number | null }>("POST", `/scheduled/${s.id}/cancel`); onEdit(r.draftUid); } catch (e) { onError(e as ApiError); void load(); }
  };
  if (!items) return <span className="muted p-3" role="status">{t("Loading…")}</span>;
  if (!items.length) return <span className="muted p-3">{t("Nothing scheduled. Use “Send later” when writing a message.")}</span>;
  return (
    <ul className="list-none m-0 p-0 grid gap-1" aria-label={t("Scheduled messages")}>
      {items.map((s) => (
        <li key={s.id} className="px-3 py-2 rounded-[12px] grid gap-1 border-b border-[var(--border)]">
          <span className="flex items-center gap-2"><span className="flex-1 truncate font-bold">{s.subject || t("(no subject)")}</span>
            <span className={`chip ${s.status === "failed" ? "tone-danger" : s.status === "sent" ? "tone-success" : "tone-info"}`}>{s.status === "scheduled" || s.status === "sending" ? t("Scheduled") : s.status === "sent" ? t("Sent") : t("Not sent")}</span></span>
          <span className="text-[13px] muted truncate">{t("To {to}", { to: s.to })}</span>
          <span className="text-[13px] flex items-center gap-2 flex-wrap"><Clock size={12} aria-hidden="true" />{s.status === "sent" && s.sentAt ? `Sent ${fmt(s.sentAt)}${s.savedToSent === false ? " (no copy in Sent)" : ""}` : fmt(s.sendAt)}
            {(s.status === "scheduled" || s.status === "failed") && <button className="btn btn-sm ml-auto" onClick={() => void edit(s)} aria-label={`Edit ${s.subject}`}><Pencil size={12} /> {s.status === "failed" ? t("Edit and retry") : t("Cancel and edit")}</button>}</span>
          {s.error && s.status === "failed" && <span className="text-[13px] tone-danger">{s.error}</span>}
        </li>))}
    </ul>
  );
}

/** The Snoozed folder: when each message comes back, and a way to bring it back now. */
export function SnoozedList({ onReturned, onError }: { onReturned: () => void; onError: (e: ApiError) => void }) {
  const [items, setItems] = useState<Snoozed[] | null>(null);
  const load = () => wm<{ items: Snoozed[] }>("GET", "/snoozed").then((r) => setItems(r.items)).catch(onError);
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const back = async (s: Snoozed) => { try { await wm("POST", `/snoozed/${s.id}/return`); await load(); onReturned(); } catch (e) { onError(e as ApiError); } };
  if (!items) return <span className="muted p-3" role="status">{t("Loading…")}</span>;
  if (!items.length) return <span className="muted p-3">{t("Nothing snoozed.")}</span>;
  return (
    <ul className="list-none m-0 p-0 grid gap-1" aria-label={t("Snoozed messages")}>
      {items.map((s) => (
        <li key={s.id} className="px-3 py-2 rounded-[12px] grid gap-1 border-b border-[var(--border)]">
          <span className="flex items-center gap-2"><span className="flex-1 truncate">{s.from}</span><span className="text-[12px] muted whitespace-nowrap">{t("Back {when}", { when: fmt(s.until) })}</span></span>
          <span className="flex items-center gap-2"><span className="flex-1 truncate text-[14px]">{s.subject || t("(no subject)")}</span>
            <button className="btn btn-sm" onClick={() => void back(s)} aria-label={`Return ${s.subject} now`}><Undo2 size={12} /> {t("Return now")}</button></span>
        </li>))}
    </ul>
  );
}
