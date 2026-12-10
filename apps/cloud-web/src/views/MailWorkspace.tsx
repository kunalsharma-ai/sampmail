"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { CalendarDays, Check, ChevronLeft, ChevronRight, MapPin, Plus, Repeat, Search, Smartphone, Trash2, UserRound, X } from "lucide-react";
import { API_URL, ApiError } from "@/lib/api";
import { wm } from "@/lib/webmail";
import { useStore } from "@/lib/store";

type Fail = (e: ApiError) => void;
const fieldErr = (err: ApiError | null, k: string) => err?.fields.find((f) => f.field === k || f.field.startsWith(`${k}.`))?.problem;
const Err = ({ err }: { err: ApiError | null }) => err ? <div role="alert" className="text-[14px] tone-danger">{err.fields.length ? err.fields.map((f) => f.problem).join(" ") : err.message}</div> : null;
const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } })();
const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localDT = (d: Date) => `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** How to add these to a phone or mail app. */
export function SyncHelp({ address, kind }: { address: string; kind: "contacts" | "calendar" }) {
  const [open, setOpen] = useState(false);
  const server = API_URL.replace(/^https?:\/\//, "");
  return (
    <div className="text-[13px]">
      <button className="btn btn-sm" onClick={() => setOpen(!open)} aria-expanded={open}><Smartphone size={14} /> Use on your phone</button>
      {open && <div className="glass p-3 mt-2 grid gap-1 max-w-[560px]">
        <span>Add a <b>{kind === "contacts" ? "CardDAV" : "CalDAV"}</b> account in your phone or mail app (iPhone: Settings → {kind === "contacts" ? "Contacts" : "Calendar"} → Accounts → Add Account → Other; Android: DAVx⁵; Thunderbird: New {kind === "contacts" ? "Address Book" : "Calendar"} → On the Network).</span>
        <span>Server: <code className="break-all">{server}</code></span>
        <span>User name: <code>{address}</code></span>
        <span>Password: your mailbox password.</span>
        <span className="muted">Changes made on the phone show here, and changes here show on the phone.</span>
      </div>}
    </div>
  );
}

// ------------------------------------------------------------------ Contacts

interface Contact { id: string; etag: string; name: string; firstName: string; lastName: string; emails: { type: string; value: string }[]; phones: { type: string; value: string }[]; org: string; title: string; note: string; birthday: string | null }
const blank = (): Omit<Contact, "id" | "etag"> => ({ name: "", firstName: "", lastName: "", emails: [{ type: "work", value: "" }], phones: [], org: "", title: "", note: "", birthday: null });

export function ContactsView({ me, onWrite, onFail }: { me: string; onWrite: (to: string) => void; onFail: Fail }) {
  const { notify } = useStore();
  const [items, setItems] = useState<Contact[] | null>(null);
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<(Omit<Contact, "id" | "etag"> & { id?: string; etag?: string }) | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => wm<{ items: Contact[] }>("GET", `/contacts${q ? `?q=${encodeURIComponent(q)}` : ""}`).then((r) => setItems(r.items)).catch(onFail), [q, onFail]);
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);
  const save = async (e: FormEvent) => {
    e.preventDefault(); if (!edit) return; setBusy(true); setErr(null);
    const body = { ...edit, emails: edit.emails.filter((x) => x.value.trim()), phones: edit.phones.filter((x) => x.value.trim()) };
    try { await wm(edit.id ? "PUT" : "POST", edit.id ? `/contacts/${encodeURIComponent(edit.id)}` : "/contacts", body); notify("Contact saved."); setEdit(null); void load(); }
    catch (x) { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); } finally { setBusy(false); }
  };
  const remove = async (c: { id?: string }) => { if (!c.id) return; try { await wm("DELETE", `/contacts/${encodeURIComponent(c.id)}`); notify("Contact deleted."); setEdit(null); void load(); } catch (x) { onFail(x as ApiError); } };
  const set = (p: Partial<Contact>) => setEdit((e) => e && { ...e, ...p });
  return (
    <div className="grid lg:grid-cols-[minmax(280px,420px)_1fr] gap-3 mt-4">
      <section className="glass p-2 content-start grid gap-2" aria-label="Contacts">
        <div className="flex gap-1">
          <label htmlFor="ct-q" className="sr-only">Search contacts</label>
          <div className="relative flex-1"><Search size={14} className="absolute left-3 top-3 muted" aria-hidden="true" /><input id="ct-q" className="input w-full pl-8" placeholder="Search contacts" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <button className="btn btn-primary btn-sm" onClick={() => { setErr(null); setEdit(blank()); }}><Plus size={14} /> New contact</button>
        </div>
        {items === null ? <span className="muted p-3" role="status">Loading…</span> : !items.length ? <span className="muted p-3">{q ? "Nobody matches." : "No contacts yet. Add one, or sync from your phone."}</span> : (
          <ul className="list-none m-0 p-0 grid" aria-label="Contact list">
            {items.map((c) => (
              <li key={c.id}><button className="w-full text-left px-3 py-2 rounded-[12px] flex items-center gap-3 cursor-pointer border-b border-[var(--border)]" style={{ background: edit?.id === c.id ? "var(--surface)" : undefined }} onClick={() => { setErr(null); setEdit({ ...c, emails: c.emails.length ? c.emails : [{ type: "work", value: "" }] }); }}>
                <span className="w-9 h-9 rounded-full grid place-items-center font-bold shrink-0" style={{ background: "linear-gradient(135deg,#315CF5,#875CFF)", color: "white" }} aria-hidden="true">{(c.name || "?").slice(0, 1).toUpperCase()}</span>
                <span className="min-w-0 grid"><span className="truncate font-bold">{c.name}</span><span className="truncate text-[13px] muted">{c.emails[0]?.value ?? c.phones[0]?.value ?? c.org}</span></span>
              </button></li>))}
          </ul>)}
        <div className="px-2 pb-2"><SyncHelp address={me} kind="contacts" /></div>
      </section>
      <section className="glass p-4 content-start grid gap-3 min-w-0" aria-label="Contact">
        {!edit ? <span className="muted">Choose a contact, or add a new one.</span> : (
          <form className="grid gap-3" onSubmit={save} noValidate>
            <div className="flex items-center gap-2"><UserRound size={18} aria-hidden="true" /><h2 className="text-[20px] font-bold m-0 flex-1">{edit.id ? edit.name || "Contact" : "New contact"}</h2>
              {edit.id && edit.emails[0]?.value && <button type="button" className="btn btn-sm" onClick={() => onWrite(edit.emails[0].value)}>Write to</button>}</div>
            <div className="grid sm:grid-cols-2 gap-3">
              <div className="field"><label htmlFor="ct-first">First name</label><input id="ct-first" className="input" value={edit.firstName} onChange={(e) => set({ firstName: e.target.value })} /></div>
              <div className="field"><label htmlFor="ct-last">Last name</label><input id="ct-last" className="input" value={edit.lastName} onChange={(e) => set({ lastName: e.target.value })} /></div>
            </div>
            <div className="field"><label htmlFor="ct-name">Display name (optional)</label><input id="ct-name" className="input" value={edit.name} placeholder="Made from first and last name" onChange={(e) => set({ name: e.target.value })} />{fieldErr(err, "name") && <span className="text-[13px] tone-danger">{fieldErr(err, "name")}</span>}</div>
            {edit.emails.map((m, i) => (
              <div key={`e${i}`} className="flex gap-2 items-end">
                <div className="field flex-1"><label htmlFor={`ct-email-${i}`}>Email{edit.emails.length > 1 ? ` ${i + 1}` : ""}</label><input id={`ct-email-${i}`} type="email" className="input" value={m.value} onChange={(e) => set({ emails: edit.emails.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })} />{fieldErr(err, `emails.${i}`) && <span className="text-[13px] tone-danger">{fieldErr(err, `emails.${i}`)}</span>}</div>
                <select className="input w-auto" aria-label="Email type" value={m.type} onChange={(e) => set({ emails: edit.emails.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)) })}><option value="work">Work</option><option value="home">Home</option><option value="other">Other</option><option value="">—</option></select>
                <button type="button" className="icon-btn mb-2" aria-label="Remove email" onClick={() => set({ emails: edit.emails.filter((_, j) => j !== i) })}><X size={14} /></button>
              </div>))}
            {edit.phones.map((m, i) => (
              <div key={`p${i}`} className="flex gap-2 items-end">
                <div className="field flex-1"><label htmlFor={`ct-phone-${i}`}>Phone{edit.phones.length > 1 ? ` ${i + 1}` : ""}</label><input id={`ct-phone-${i}`} type="tel" className="input" value={m.value} onChange={(e) => set({ phones: edit.phones.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })} />{fieldErr(err, `phones.${i}`) && <span className="text-[13px] tone-danger">{fieldErr(err, `phones.${i}`)}</span>}</div>
                <select className="input w-auto" aria-label="Phone type" value={m.type} onChange={(e) => set({ phones: edit.phones.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)) })}><option value="cell">Mobile</option><option value="work">Work</option><option value="home">Home</option><option value="other">Other</option></select>
                <button type="button" className="icon-btn mb-2" aria-label="Remove phone" onClick={() => set({ phones: edit.phones.filter((_, j) => j !== i) })}><X size={14} /></button>
              </div>))}
            <div className="flex gap-2 flex-wrap">
              <button type="button" className="btn btn-sm" onClick={() => set({ emails: [...edit.emails, { type: "work", value: "" }] })}><Plus size={14} /> Email</button>
              <button type="button" className="btn btn-sm" onClick={() => set({ phones: [...edit.phones, { type: "cell", value: "" }] })}><Plus size={14} /> Phone</button>
            </div>
            <div className="grid sm:grid-cols-2 gap-3">
              <div className="field"><label htmlFor="ct-org">Organisation</label><input id="ct-org" className="input" value={edit.org} onChange={(e) => set({ org: e.target.value })} /></div>
              <div className="field"><label htmlFor="ct-title">Job title</label><input id="ct-title" className="input" value={edit.title} onChange={(e) => set({ title: e.target.value })} /></div>
            </div>
            <div className="field max-w-[240px]"><label htmlFor="ct-bday">Birthday</label><input id="ct-bday" type="date" className="input" value={edit.birthday ?? ""} onChange={(e) => set({ birthday: e.target.value || null })} /></div>
            <div className="field"><label htmlFor="ct-note">Notes</label><textarea id="ct-note" className="input min-h-[80px]" value={edit.note} onChange={(e) => set({ note: e.target.value })} /></div>
            <Err err={err && !err.fields.length ? err : null} />
            <div className="flex gap-2 flex-wrap">
              <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save contact"}</button>
              <button type="button" className="btn" onClick={() => setEdit(null)}>Cancel</button>
              {edit.id && <button type="button" className="btn ml-auto" onClick={() => void remove(edit)}><Trash2 size={14} /> Delete</button>}
            </div>
          </form>)}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ Calendar

interface Cal { id: string; name: string; color: string | null }
interface Ev { id: string; calendar: string; etag: string; title: string; location: string; start: string; end: string; allDay: boolean; recurring: boolean }
interface EvForm { id?: string; calendar: string; etag?: string; title: string; start: string; end: string; allDay: boolean; location: string; description: string; attendees: string; invite: boolean; recurring?: boolean }
const WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function CalendarView({ me, onFail }: { me: string; onFail: Fail }) {
  const { notify } = useStore();
  const [month, setMonth] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const [day, setDay] = useState(() => localDate(new Date()));
  const [data, setData] = useState<{ calendars: Cal[]; events: Ev[] } | null>(null);
  const [form, setForm] = useState<EvForm | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const grid = useMemo(() => {
    const first = new Date(month); const offset = (first.getDay() + 6) % 7;
    return Array.from({ length: 42 }, (_, i) => new Date(month.getFullYear(), month.getMonth(), 1 - offset + i));
  }, [month]);
  const load = useCallback(() => wm<{ calendars: Cal[]; events: Ev[] }>("GET", `/events?from=${encodeURIComponent(grid[0].toISOString())}&to=${encodeURIComponent(new Date(grid[41].getTime() + 86400e3).toISOString())}`).then(setData).catch(onFail), [grid, onFail]);
  useEffect(() => { void load(); }, [load]);
  const color = (id: string) => data?.calendars.find((c) => c.id === id)?.color ?? "#315CF5";
  const onDay = (d: string) => (data?.events ?? []).filter((e) => (e.allDay ? e.start.slice(0, 10) <= d && d < e.end.slice(0, 10) : localDate(new Date(e.start)) <= d && d <= localDate(new Date(new Date(e.end).getTime() - 1))));
  const fmtTime = (e: Ev) => e.allDay ? "All day" : `${new Date(e.start).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}–${new Date(e.end).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;

  const newEvent = (d: string) => { const s = new Date(`${d}T10:00`); setErr(null); setForm({ calendar: data?.calendars[0]?.id ?? "", title: "", start: localDT(s), end: localDT(new Date(s.getTime() + 3600e3)), allDay: false, location: "", description: "", attendees: "", invite: true }); };
  const open = async (e: Ev) => {
    try {
      const x = await wm<any>("GET", `/events/${e.calendar}/${encodeURIComponent(e.id)}`);
      const when = (v: { value: string; tz: string | null } | null, fallback: string) => v ? (v.value.length === 8 ? `${v.value.slice(0, 4)}-${v.value.slice(4, 6)}-${v.value.slice(6, 8)}` : localDT(new Date(fallback))) : localDT(new Date(fallback));
      setErr(null);
      setForm({ id: e.id, calendar: e.calendar, etag: x.etag, title: x.title, start: e.recurring ? when(x.start, e.start) : e.allDay ? e.start.slice(0, 10) : localDT(new Date(e.start)), end: e.allDay ? e.end.slice(0, 10) : localDT(new Date(e.end)), allDay: e.allDay, location: x.location, description: x.description, attendees: x.attendees.map((a: { address: string }) => a.address).filter((a: string) => a !== me).join(", "), invite: false, recurring: !!x.rrule });
    } catch (x) { onFail(x as ApiError); }
  };
  const save = async (ev: FormEvent) => {
    ev.preventDefault(); if (!form) return; setBusy(true); setErr(null);
    const body = { title: form.title, start: form.allDay ? form.start.slice(0, 10) : form.start, end: form.allDay ? form.end.slice(0, 10) : form.end, allDay: form.allDay, timezone: TZ, location: form.location, description: form.description, attendees: form.attendees.split(/[\s,;]+/).filter(Boolean), invite: form.invite, etag: form.etag };
    try {
      const r = await wm<{ invited: string[] }>(form.id ? "PUT" : "POST", form.id ? `/events/${form.calendar}/${encodeURIComponent(form.id)}` : `/events/${form.calendar}`, body);
      notify(r.invited.length ? `Saved. Invitations sent to ${r.invited.length}.` : "Event saved."); setForm(null); void load();
    } catch (x) { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); } finally { setBusy(false); }
  };
  const remove = async () => { if (!form?.id) return; try { await wm("DELETE", `/events/${form.calendar}/${encodeURIComponent(form.id)}`); notify("Event deleted."); setForm(null); void load(); } catch (x) { onFail(x as ApiError); } };

  return (
    <div className="grid lg:grid-cols-[1fr_360px] gap-3 mt-4">
      <section className="glass p-3 grid gap-2 content-start min-w-0" aria-label="Month">
        <div className="flex items-center gap-2 flex-wrap">
          <button className="icon-btn" aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><ChevronLeft size={16} /></button>
          <h2 className="text-[20px] font-bold m-0 min-w-[170px] text-center">{month.toLocaleDateString([], { month: "long", year: "numeric" })}</h2>
          <button className="icon-btn" aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><ChevronRight size={16} /></button>
          <button className="btn btn-sm" onClick={() => { const d = new Date(); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)); setDay(localDate(d)); }}>Today</button>
          <span className="flex-1" />
          <button className="btn btn-primary btn-sm" onClick={() => newEvent(day)}><Plus size={14} /> New event</button>
        </div>
        <div className="grid grid-cols-7 gap-1 text-[12px] muted text-center">{WEEK.map((w) => <span key={w}>{w}</span>)}</div>
        <div className="grid grid-cols-7 gap-1">
          {grid.map((d) => { const k = localDate(d); const evs = onDay(k); const other = d.getMonth() !== month.getMonth(); const today = k === localDate(new Date()); return (
            <button key={k} className="rounded-[10px] p-1 min-h-[64px] sm:min-h-[92px] text-left grid content-start gap-0.5 cursor-pointer" style={{ background: k === day ? "var(--surface)" : "transparent", border: `1px solid ${today ? "#00CFE8" : "var(--border)"}`, opacity: other ? 0.5 : 1 }} onClick={() => setDay(k)} aria-label={`${d.toDateString()}, ${evs.length} event${evs.length === 1 ? "" : "s"}`} aria-pressed={k === day}>
              <span className={`text-[12px] ${today ? "font-bold" : ""}`}>{d.getDate()}</span>
              {evs.slice(0, 3).map((e) => <span key={`${e.id}${e.start}`} className="hidden sm:block truncate text-[11px] rounded px-1" style={{ background: `${color(e.calendar)}33`, borderLeft: `3px solid ${color(e.calendar)}` }}>{e.title}</span>)}
              {evs.length > 0 && <span className="sm:hidden w-1.5 h-1.5 rounded-full" style={{ background: color(evs[0].calendar) }} />}
              {evs.length > 3 && <span className="hidden sm:block text-[11px] muted">+{evs.length - 3} more</span>}
            </button>); })}
        </div>
        <div className="flex gap-3 flex-wrap items-center text-[13px]">{data?.calendars.map((c) => <span key={c.id} className="flex items-center gap-1"><span className="w-3 h-3 rounded-full" style={{ background: c.color ?? "#315CF5" }} />{c.name}</span>)}<span className="flex-1" /><SyncHelp address={me} kind="calendar" /></div>
      </section>
      <section className="glass p-3 grid gap-2 content-start" aria-label="Day">
        {!form ? <>
          <div className="flex items-center gap-2"><CalendarDays size={16} aria-hidden="true" /><h3 className="m-0 font-bold flex-1">{new Date(`${day}T12:00`).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}</h3><button className="btn btn-sm" onClick={() => newEvent(day)}><Plus size={14} /> Add</button></div>
          {onDay(day).length === 0 ? <span className="muted text-[14px]">Nothing on this day.</span> : (
            <ul className="list-none m-0 p-0 grid gap-1" aria-label="Events">
              {onDay(day).map((e) => (
                <li key={`${e.id}${e.start}`}><button className="w-full text-left p-2 rounded-[10px] grid gap-0.5 cursor-pointer" style={{ borderLeft: `4px solid ${color(e.calendar)}`, background: "var(--surface)" }} onClick={() => void open(e)}>
                  <span className="font-bold flex items-center gap-1">{e.title || "(no title)"}{e.recurring && <Repeat size={12} aria-label="Repeats" />}</span>
                  <span className="text-[13px] muted">{fmtTime(e)}{e.location ? <> · <MapPin size={11} className="inline" aria-hidden="true" /> {e.location}</> : null}</span>
                </button></li>))}
            </ul>)}
        </> : (
          <form className="grid gap-2" onSubmit={save} noValidate aria-label={form.id ? "Edit event" : "New event"}>
            <div className="flex items-center"><b className="flex-1">{form.id ? "Event" : "New event"}</b><button type="button" className="icon-btn" aria-label="Close" onClick={() => setForm(null)}><X size={14} /></button></div>
            {form.recurring && <span className="text-[13px] muted">This event repeats. Changes apply to every time it happens.</span>}
            <div className="field"><label htmlFor="ev-title">Title</label><input id="ev-title" className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} autoFocus />{fieldErr(err, "title") && <span className="text-[13px] tone-danger">{fieldErr(err, "title")}</span>}</div>
            <label className="flex items-center gap-2 text-[14px]"><input type="checkbox" checked={form.allDay} onChange={(e) => setForm({ ...form, allDay: e.target.checked, start: e.target.checked ? form.start.slice(0, 10) : `${form.start.slice(0, 10)}T10:00`, end: e.target.checked ? localDate(new Date(new Date(`${form.start.slice(0, 10)}T12:00`).getTime() + 86400e3)) : `${form.start.slice(0, 10)}T11:00` })} /> All day</label>
            <div className="grid grid-cols-2 gap-2">
              <div className="field"><label htmlFor="ev-start">Starts</label><input id="ev-start" className="input" type={form.allDay ? "date" : "datetime-local"} value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} /></div>
              <div className="field"><label htmlFor="ev-end">{form.allDay ? "Until (not including)" : "Ends"}</label><input id="ev-end" className="input" type={form.allDay ? "date" : "datetime-local"} value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} />{fieldErr(err, "end") && <span className="text-[13px] tone-danger">{fieldErr(err, "end")}</span>}</div>
            </div>
            {!form.id && data && data.calendars.length > 1 && <div className="field"><label htmlFor="ev-cal">Calendar</label><select id="ev-cal" className="input" value={form.calendar} onChange={(e) => setForm({ ...form, calendar: e.target.value })}>{data.calendars.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>}
            <div className="field"><label htmlFor="ev-where">Where</label><input id="ev-where" className="input" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></div>
            <div className="field"><label htmlFor="ev-who">Invite people (email addresses)</label><input id="ev-who" className="input" value={form.attendees} onChange={(e) => setForm({ ...form, attendees: e.target.value })} placeholder="ravi@example.com, …" />{fieldErr(err, "attendees") && <span className="text-[13px] tone-danger">{fieldErr(err, "attendees")}</span>}</div>
            {form.attendees.trim() && <label className="flex items-center gap-2 text-[14px]"><input type="checkbox" checked={form.invite} onChange={(e) => setForm({ ...form, invite: e.target.checked })} /> Email {form.id ? "the update" : "invitations"} from {me}</label>}
            <div className="field"><label htmlFor="ev-notes">Notes</label><textarea id="ev-notes" className="input min-h-[70px]" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
            <Err err={err && !err.fields.length ? err : null} />
            <div className="flex gap-2 flex-wrap"><button className="btn btn-primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
              {form.id && <button type="button" className="btn ml-auto" onClick={() => void remove()}><Trash2 size={14} /> Delete</button>}</div>
          </form>)}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ Tasks

interface Task { id: string; list: string; etag: string; title: string; description: string; due: string | null; done: boolean; priority: number }

export function TasksView({ me, onFail }: { me: string; onFail: Fail }) {
  const [data, setData] = useState<{ lists: Cal[]; items: Task[] } | null>(null);
  const [title, setTitle] = useState(""); const [due, setDue] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const [showDone, setShowDone] = useState(false);
  const load = useCallback(() => wm<{ lists: Cal[]; items: Task[] }>("GET", "/tasks").then(setData).catch(onFail), [onFail]);
  useEffect(() => { void load(); }, [load]);
  const list = data?.lists[0]?.id;
  const add = async (e: FormEvent) => {
    e.preventDefault(); if (!list) return; setErr(null);
    try { await wm("POST", `/tasks/${list}`, { title, due: due || null }); setTitle(""); setDue(""); void load(); } catch (x) { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); }
  };
  const toggle = async (t: Task) => {
    setData((d) => d && { ...d, items: d.items.map((x) => (x.id === t.id ? { ...x, done: !t.done } : x)) });
    try { await wm("PUT", `/tasks/${t.list}/${encodeURIComponent(t.id)}`, { title: t.title, due: t.due, done: !t.done, description: t.description, priority: t.priority, etag: t.etag }); } catch (x) { onFail(x as ApiError); }
    void load();
  };
  const remove = async (t: Task) => { try { await wm("DELETE", `/tasks/${t.list}/${encodeURIComponent(t.id)}`); void load(); } catch (x) { onFail(x as ApiError); } };
  const open = (data?.items ?? []).filter((t) => !t.done), done = (data?.items ?? []).filter((t) => t.done);
  const today = localDate(new Date());
  const row = (t: Task) => (
    <li key={t.id} className="flex items-center gap-3 px-2 py-2 border-b border-[var(--border)]">
      <button className="w-6 h-6 rounded-full grid place-items-center shrink-0 cursor-pointer" style={{ border: "2px solid #00CFA6", background: t.done ? "#00CFA6" : "transparent" }} role="checkbox" aria-checked={t.done} aria-label={`${t.title}: ${t.done ? "done" : "not done"}`} onClick={() => void toggle(t)}>{t.done && <Check size={14} color="#080C18" />}</button>
      <span className={`flex-1 min-w-0 truncate ${t.done ? "muted line-through" : ""}`}>{t.title}</span>
      {t.due && <span className={`chip text-[12px] ${!t.done && t.due < today ? "tone-danger" : ""}`}>{new Date(`${t.due}T12:00`).toLocaleDateString([], { day: "numeric", month: "short" })}</span>}
      <button className="icon-btn" aria-label={`Delete ${t.title}`} onClick={() => void remove(t)}><Trash2 size={14} /></button>
    </li>);
  return (
    <section className="glass p-4 mt-4 grid gap-3 max-w-[760px]" aria-label="Tasks">
      <form className="flex gap-2 flex-wrap items-end" onSubmit={add} noValidate aria-label="Add a task">
        <div className="field flex-1 min-w-[200px]"><label htmlFor="task-title">New task</label><input id="task-title" className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What needs doing?" /></div>
        <div className="field"><label htmlFor="task-due">Due</label><input id="task-due" type="date" className="input" value={due} onChange={(e) => setDue(e.target.value)} /></div>
        <button className="btn btn-primary" type="submit" disabled={!title.trim() || !list}><Plus size={14} /> Add</button>
      </form>
      <Err err={err} />
      {data === null ? <span className="muted" role="status">Loading…</span> : <>
        {open.length === 0 ? <span className="muted">Nothing to do.</span> : <ul className="list-none m-0 p-0" aria-label="To do">{open.map(row)}</ul>}
        {done.length > 0 && <button className="btn btn-sm justify-self-start" onClick={() => setShowDone(!showDone)} aria-expanded={showDone}>{showDone ? "Hide" : "Show"} {done.length} done</button>}
        {showDone && <ul className="list-none m-0 p-0" aria-label="Done">{done.map(row)}</ul>}
      </>}
      <SyncHelp address={me} kind="calendar" />
    </section>
  );
}

type NoteItem = { uid: number; title: string; updated: string | null; preview: string };

/** Notes live in the mailbox's IMAP "Notes" folder, so iPhone/Mac Notes with this mail account show the same notes. */
export function NotesView({ onFail }: { onFail: Fail }) {
  const [items, setItems] = useState<NoteItem[] | null>(null);
  const [sel, setSel] = useState<number | "new" | null>(null);
  const [title, setTitle] = useState(""); const [text, setText] = useState("");
  const [dirty, setDirty] = useState(false); const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null); const [q, setQ] = useState("");
  const load = useCallback(() => wm<NoteItem[]>("GET", "/notes").then(setItems).catch(onFail), [onFail]);
  useEffect(() => { void load(); }, [load]);
  const fail = (x: unknown) => { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); };
  const open = async (uid: number) => {
    if (dirty && !window.confirm("Discard changes to this note?")) return;
    setErr(null); setSel(uid); setDirty(false);
    try { const n = await wm<{ title: string; text: string }>("GET", `/notes/${uid}`); setTitle(n.title); setText(n.text); } catch (x) { fail(x); }
  };
  const create = () => { if (dirty && !window.confirm("Discard changes to this note?")) return; setSel("new"); setTitle(""); setText(""); setDirty(false); setErr(null); };
  const save = async (e?: FormEvent) => {
    e?.preventDefault(); if (sel === null) return; setBusy(true); setErr(null);
    try {
      const r = await wm<{ uid: number | null }>(sel === "new" ? "POST" : "PUT", sel === "new" ? "/notes" : `/notes/${sel}`, { title, text });
      setDirty(false); await load(); setSel(r.uid ?? null);
    } catch (x) { fail(x); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (typeof sel !== "number" || !window.confirm(`Delete "${title || "this note"}"?`)) return;
    try { await wm("DELETE", `/notes/${sel}`); setSel(null); setDirty(false); void load(); } catch (x) { fail(x); }
  };
  const shown = (items ?? []).filter((n) => !q || `${n.title} ${n.preview}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <section className="glass p-4 mt-4 grid gap-4 md:grid-cols-[280px_1fr]" aria-label="Notes">
      <div className="grid gap-2 content-start">
        <div className="flex gap-2">
          <div className="relative flex-1"><Search size={14} className="absolute left-2 top-1/2 -translate-y-1/2 muted" /><input className="input pl-7 w-full" aria-label="Search notes" placeholder="Search notes" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <button className="btn btn-primary" onClick={create}><Plus size={14} /> New note</button>
        </div>
        {items === null ? <span className="muted" role="status">Loading…</span> : shown.length === 0 ? <span className="muted">{q ? "No notes match." : "No notes yet."}</span> :
          <ul className="list-none m-0 p-0 grid gap-1" aria-label="All notes">{shown.map((n) => (
            <li key={n.uid}><button className={`w-full text-left rounded-lg px-3 py-2 cursor-pointer ${sel === n.uid ? "bg-[rgba(231,197,139,0.16)]" : "hover:bg-[var(--surface-2)]"}`} style={{ borderLeft: "3px solid #E7C58B" }} aria-current={sel === n.uid} onClick={() => void open(n.uid)}>
              <div className="font-semibold truncate">{n.title || "Untitled"}</div>
              <div className="muted text-[12px] truncate">{n.updated && new Date(n.updated).toLocaleDateString([], { day: "numeric", month: "short" })} {n.preview}</div>
            </button></li>))}</ul>}
      </div>
      {sel === null ? <div className="muted grid place-items-center min-h-[240px] text-center">Pick a note or start a new one.<br />Notes also show in Notes on an iPhone or Mac that has this mail account.</div> :
        <form className="grid gap-2 content-start" onSubmit={save} aria-label="Edit note" noValidate>
          <div className="field"><label htmlFor="note-title">Title</label><input id="note-title" className="input" value={title} maxLength={200} onChange={(e) => { setTitle(e.target.value); setDirty(true); }} placeholder="Leave blank to use the first line" /></div>
          <div className="field"><label htmlFor="note-text">Note</label><textarea id="note-text" className="input min-h-[280px] leading-relaxed" value={text} onChange={(e) => { setText(e.target.value); setDirty(true); }} /></div>
          <Err err={err} />
          <div className="flex gap-2">
            <button className="btn btn-primary" type="submit" disabled={busy || (!title.trim() && !text.trim()) || (!dirty && sel !== "new")}>{busy ? "Saving…" : dirty ? "Save" : "Saved"}</button>
            {typeof sel === "number" && <button type="button" className="btn" onClick={() => void remove()}><Trash2 size={14} /> Delete</button>}
          </div>
        </form>}
    </section>
  );
}
