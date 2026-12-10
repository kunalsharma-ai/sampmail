"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Bookmark, CalendarPlus, Check, ExternalLink, Handshake, Link2, ListTodo, Mail, RefreshCw, Trash2, UsersRound, X } from "lucide-react";
import { ApiError } from "@/lib/api";
import { wm } from "@/lib/webmail";
import { useStore } from "@/lib/store";

type Fail = (e: ApiError) => void;
const tz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };
const shortDate = (d: string) => new Date(d.length === 10 ? `${d}T12:00` : d).toLocaleDateString([], { day: "numeric", month: "short", year: new Date(d).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
const ago = (iso: string) => {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 864e5);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : days < 30 ? `${days} days ago` : shortDate(iso);
};
const hours = (h: number | null) => (h === null ? "—" : h < 1 ? "under an hour" : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`);
function Err({ err }: { err: ApiError | null }) { return err ? <div role="alert" className="tone-danger text-[14px]">{err.message}</div> : null; }

export interface BookmarkItem { id: string; kind: "message" | "link"; title: string; note: string; sender: string | null; sentAt: string | null; url: string | null; createdAt: string }

/** Messages and web links kept to find again. A bookmarked message is found even after it's moved to another folder. */
export function BookmarksView({ onFail, onOpen }: { onFail: Fail; onOpen: (folder: string, uid: number) => void }) {
  const [items, setItems] = useState<BookmarkItem[] | null>(null);
  const [q, setQ] = useState(""); const [url, setUrl] = useState(""); const [title, setTitle] = useState("");
  const [err, setErr] = useState<ApiError | null>(null);
  const load = useCallback(() => wm<BookmarkItem[]>("GET", `/bookmarks${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`).then(setItems).catch(onFail), [onFail, q]);
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);
  const fail = (x: unknown) => { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); };
  const add = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try { await wm("POST", "/bookmarks", { kind: "link", url: url.trim(), title }); setUrl(""); setTitle(""); void load(); } catch (x) { fail(x); }
  };
  const open = async (b: BookmarkItem) => {
    setErr(null);
    try { const w = await wm<{ folder: string; uid: number }>("GET", `/bookmarks/${b.id}/locate`); onOpen(w.folder, w.uid); } catch (x) { fail(x); }
  };
  const remove = async (b: BookmarkItem) => { try { await wm("DELETE", `/bookmarks/${b.id}`); void load(); } catch (x) { fail(x); } };
  return (
    <section className="glass p-4 mt-4 grid gap-3 max-w-[860px]" aria-label="Bookmarks">
      <div className="flex gap-2 flex-wrap items-center">
        <Bookmark size={18} className="tone-info" aria-hidden="true" />
        <h2 className="text-[18px] font-bold m-0 flex-1">Bookmarks</h2>
        <label htmlFor="bm-q" className="sr-only">Search bookmarks</label>
        <input id="bm-q" className="input max-w-[260px]" placeholder="Search bookmarks" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <p className="muted text-[14px] m-0">Bookmark a message from its reading pane to find it again here, even after you move it. You can keep web links too.</p>
      <form className="flex gap-2 flex-wrap items-end" onSubmit={add} noValidate aria-label="Add a link">
        <div className="field flex-1 min-w-[220px]"><label htmlFor="bm-url">Web link</label><input id="bm-url" className="input" type="url" placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} /></div>
        <div className="field flex-1 min-w-[160px]"><label htmlFor="bm-title">Name (optional)</label><input id="bm-title" className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></div>
        <button className="btn btn-primary" type="submit" disabled={!url.trim()}><Link2 size={14} /> Keep link</button>
      </form>
      <Err err={err} />
      {items === null ? <span className="muted" role="status">Loading…</span> : items.length === 0 ? <span className="muted">{q ? "Nothing matches." : "No bookmarks yet."}</span> : (
        <ul className="list-none m-0 p-0">
          {items.map((b) => (
            <li key={b.id} className="flex items-start gap-3 px-2 py-2.5 border-b border-[var(--border)]">
              <span className="dim-icon shrink-0" style={{ width: 34, height: 34, ["--c1" as string]: b.kind === "message" ? "#315CF5" : "#00CFA6", ["--c2" as string]: b.kind === "message" ? "#875CFF" : "#00CFE8" }}>{b.kind === "message" ? <Mail size={16} /> : <Link2 size={16} />}</span>
              <div className="flex-1 min-w-0">
                {b.kind === "message"
                  ? <button className="font-bold text-left bg-transparent border-0 p-0 cursor-pointer underline-offset-2 hover:underline" onClick={() => void open(b)}>{b.title}</button>
                  : <a className="font-bold break-all" href={b.url!} target="_blank" rel="noopener noreferrer">{b.title} <ExternalLink size={12} aria-hidden="true" /></a>}
                <div className="text-[13px] muted truncate">{b.kind === "message" ? `${b.sender ?? ""}${b.sentAt ? ` · ${shortDate(b.sentAt)}` : ""}` : b.url}</div>
                {b.note && <div className="text-[13px] mt-0.5">{b.note}</div>}
              </div>
              <button className="icon-btn" aria-label={`Remove bookmark ${b.title}`} onClick={() => void remove(b)}><Trash2 size={14} /></button>
            </li>))}
        </ul>)}
    </section>
  );
}

/** Make a task from a message: title and date are suggested from the message, and the person can change them. */
export function TaskFromMail({ folder, uid, onClose, onDone, onFail }: { folder: string; uid: number; onClose: () => void; onDone: () => void; onFail: Fail }) {
  const [d, setD] = useState<{ title: string; due: string | null; description: string; lists: { id: string; name: string }[] } | null>(null);
  const [title, setTitle] = useState(""); const [due, setDue] = useState(""); const [list, setList] = useState(""); const [description, setDescription] = useState("");
  const [err, setErr] = useState<ApiError | null>(null); const [busy, setBusy] = useState(false);
  useEffect(() => {
    wm<NonNullable<typeof d>>("GET", `/messages/${uid}/task?folder=${encodeURIComponent(folder)}&tz=${encodeURIComponent(tz())}`)
      .then((x) => { setD(x); setTitle(x.title); setDue(x.due ?? ""); setDescription(x.description); setList(x.lists[0]?.id ?? ""); })
      .catch((x) => { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); });
  }, [folder, uid, onFail]);
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { await wm("POST", `/messages/${uid}/task`, { folder, list: list || undefined, title, due: due || null, description }); onDone(); }
    catch (x) { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); } finally { setBusy(false); }
  };
  return (
    <form className="glass p-3 grid gap-2 fade-in" onSubmit={save} aria-label="Make a task from this message">
      <div className="flex items-center gap-2"><ListTodo size={16} className="tone-info" aria-hidden="true" /><strong className="flex-1">Make a task</strong><button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><X size={14} /></button></div>
      {!d ? (err ? <Err err={err} /> : <span className="muted" role="status">Reading the message…</span>) : <>
        <div className="field"><label htmlFor="tfm-title">Task</label><input id="tfm-title" className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></div>
        <div className="flex gap-2 flex-wrap">
          <div className="field"><label htmlFor="tfm-due">Due {d.due && <span className="faint">(suggested from the message)</span>}</label><input id="tfm-due" type="date" className="input" value={due} onChange={(e) => setDue(e.target.value)} /></div>
          {d.lists.length > 1 && <div className="field"><label htmlFor="tfm-list">List</label><select id="tfm-list" className="input" value={list} onChange={(e) => setList(e.target.value)}>{d.lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>}
        </div>
        <div className="field"><label htmlFor="tfm-desc">Details</label><textarea id="tfm-desc" className="input" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} /></div>
        <Err err={err} />
        <div className="flex gap-2"><button className="btn btn-primary btn-sm" type="submit" disabled={busy || !title.trim()}><CalendarPlus size={14} /> Save task</button><button type="button" className="btn btn-sm" onClick={onClose}>Cancel</button></div>
      </>}
    </form>
  );
}

interface PromiseItem { id: string; direction: "mine" | "theirs"; folder: string; uid: number; subject: string; counterpart: string; counterpartName: string; sentence: string; due: string | null; overdue: boolean; messageAt: string; status: "open" | "done" | "dismissed"; taskId: string | null }

/** The promise tracker: what you promised people in mail you sent, and what they promised you. */
export function PromisesView({ onFail, onOpen }: { onFail: Fail; onOpen: (folder: string, uid: number) => void }) {
  const { notify } = useStore();
  const [data, setData] = useState<{ lastScan: { at: string; messages: number; found: number } | null; items: PromiseItem[] } | null>(null);
  const [status, setStatus] = useState<"open" | "done" | "dismissed">("open");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<ApiError | null>(null);
  const load = useCallback(() => wm<NonNullable<typeof data>>("GET", `/promises?status=${status}`).then(setData).catch(onFail), [onFail, status]);
  const fail = (x: unknown) => { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); };
  const scan = useCallback(async (quiet = false) => {
    setBusy(true); setErr(null);
    try { const r = await wm<{ messages: number; found: number }>("POST", "/promises/scan", { days: 30, tz: tz() }); if (!quiet) notify(r.found ? `Found ${r.found} new promise${r.found === 1 ? "" : "s"} in ${r.messages} messages.` : `Read ${r.messages} messages. Nothing new.`); await load(); }
    catch (x) { fail(x); } finally { setBusy(false); }
  }, [load, notify]);
  useEffect(() => { void load(); }, [load]);
  // The first visit reads the last 30 days straight away (once).
  const tried = useRef(false);
  useEffect(() => { if (data && !data.lastScan && !tried.current) { tried.current = true; void scan(true); } }, [data, scan]);
  const set = async (p: PromiseItem, b: { status?: string; due?: string | null }) => { try { await wm("PATCH", `/promises/${p.id}`, b); void load(); } catch (x) { fail(x); } };
  const task = async (p: PromiseItem) => { try { const r = await wm<{ existing: boolean }>("POST", `/promises/${p.id}/task`, {}); notify(r.existing ? "It's already in Tasks." : "Added to Tasks."); void load(); } catch (x) { fail(x); } };
  const groups = useMemo(() => ({ mine: (data?.items ?? []).filter((p) => p.direction === "mine"), theirs: (data?.items ?? []).filter((p) => p.direction === "theirs") }), [data]);
  const row = (p: PromiseItem) => (
    <li key={p.id} className="px-2 py-2.5 border-b border-[var(--border)] grid gap-1">
      <div className="flex items-start gap-2 flex-wrap">
        <span className="flex-1 min-w-[200px]">“{p.sentence}”</span>
        {p.due ? <span className={`chip text-[12px] ${p.overdue ? "tone-danger" : ""}`}>{p.overdue ? "Overdue · " : "Due "}{shortDate(p.due)}</span> : <span className="chip text-[12px] faint">No date</span>}
      </div>
      <div className="text-[13px] muted flex items-center gap-2 flex-wrap">
        <span>{p.direction === "mine" ? "To" : "From"} {p.counterpartName || p.counterpart} · {ago(p.messageAt)} ·</span>
        <button className="bg-transparent border-0 p-0 cursor-pointer underline text-[13px] muted" onClick={() => onOpen(p.folder, p.uid)}>{p.subject || "(no subject)"}</button>
      </div>
      {p.status === "open" ? (
        <div className="flex gap-1.5 flex-wrap">
          <button className="btn btn-sm" onClick={() => void set(p, { status: "done" })}><Check size={13} /> {p.direction === "mine" ? "Done" : "They did it"}</button>
          <button className="btn btn-sm" onClick={() => void task(p)} disabled={!!p.taskId}><ListTodo size={13} /> {p.taskId ? "In Tasks" : "Add to Tasks"}</button>
          <label className="sr-only" htmlFor={`due-${p.id}`}>Change the date</label>
          <input id={`due-${p.id}`} type="date" className="input btn-sm" style={{ height: 30, padding: "0 8px", width: "auto" }} value={p.due ?? ""} onChange={(e) => void set(p, { due: e.target.value || null })} />
          <button className="btn btn-sm btn-ghost" onClick={() => void set(p, { status: "dismissed" })}><X size={13} /> Not a promise</button>
        </div>
      ) : <div><button className="btn btn-sm" onClick={() => void set(p, { status: "open" })}>Reopen</button></div>}
    </li>);
  return (
    <section className="glass p-4 mt-4 grid gap-3 max-w-[920px]" aria-label="Promises">
      <div className="flex gap-2 flex-wrap items-center">
        <Handshake size={18} className="tone-info" aria-hidden="true" />
        <h2 className="text-[18px] font-bold m-0 flex-1">Promises</h2>
        <div role="tablist" aria-label="Show" className="flex gap-1">{(["open", "done", "dismissed"] as const).map((s) => <button key={s} role="tab" aria-selected={status === s} className={`btn btn-sm ${status === s ? "btn-primary" : ""}`} onClick={() => setStatus(s)}>{s === "open" ? "Open" : s === "done" ? "Done" : "Dismissed"}</button>)}</div>
        <button className="btn btn-sm" onClick={() => void scan()} disabled={busy}><RefreshCw size={13} className={busy ? "spin" : ""} /> {busy ? "Reading mail…" : "Check new mail"}</button>
      </div>
      <p className="muted text-[14px] m-0">SampMail reads the last 30 days of your sent mail and inbox for sentences like “I&rsquo;ll send it by Friday”. It uses wording rules on SampMail&rsquo;s own servers, so it can miss some or pick up one that isn&rsquo;t a promise: tick them off or dismiss them.{data?.lastScan && <> Last checked {ago(data.lastScan.at)}.</>}</p>
      <Err err={err} />
      {data === null ? <span className="muted" role="status">Loading…</span> : data.items.length === 0 ? <span className="muted">{busy ? "Reading your mail…" : status === "open" ? "No open promises." : "None."}</span> : <>
        <div><h3 className="text-[15px] font-bold m-0">You promised <span className="chip">{groups.mine.length}</span></h3>{groups.mine.length ? <ul className="list-none m-0 p-0">{groups.mine.map(row)}</ul> : <p className="muted text-[14px] m-0 mt-1">Nothing.</p>}</div>
        <div><h3 className="text-[15px] font-bold m-0">Promised to you <span className="chip">{groups.theirs.length}</span></h3>{groups.theirs.length ? <ul className="list-none m-0 p-0">{groups.theirs.map(row)}</ul> : <p className="muted text-[14px] m-0 mt-1">Nothing.</p>}</div>
      </>}
    </section>
  );
}

interface Person { address: string; name: string; domain: string; sent: number; received: number; lastAt: string; strength: number; balance: number; myReplyHours: number | null; theirReplyHours: number | null; trend: "new" | "active" | "steady" | "cooling"; waitingOnYou: { subject: string; since: string } | null }
interface Map_ { me: string; days: number; read: { received: number; sent: number; capped: boolean }; people: Person[]; domains: { domain: string; people: number; messages: number }[] }
const TREND: Record<Person["trend"], [string, string]> = { new: ["New", "#00CFE8"], active: ["Active", "#00CFA6"], steady: ["Steady", "#315CF5"], cooling: ["Gone quiet", "#FF7185"] };
const PALETTE = ["#315CF5", "#00CFE8", "#875CFF", "#00CFA6", "#E7C58B", "#FF7185"];

/** A radial map of who this mailbox writes with: closer and bigger means more mail; colour is the organisation. */
function Graph({ people, me }: { people: Person[]; me: string }) {
  const top = people.slice(0, 24);
  const domains = [...new Set(top.map((p) => p.domain))];
  const colour = (d: string) => PALETTE[domains.indexOf(d) % PALETTE.length];
  const W = 520, H = 400, cx = W / 2, cy = H / 2;
  const pts = top.map((p, i) => {
    const angle = (i / Math.max(1, top.length)) * Math.PI * 2 - Math.PI / 2;
    const r = 70 + (1 - p.strength) * 110;
    return { p, x: cx + Math.cos(angle) * r * 1.15, y: cy + Math.sin(angle) * r, size: 7 + p.strength * 11 };
  });
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto max-h-[420px]" role="img" aria-label={`Relationship map of ${top.length} people. The list below has the same information.`}>
      <defs><radialGradient id="rg-me" cx=".35" cy=".3" r=".8"><stop offset="0" stopColor="#fff" /><stop offset=".35" stopColor="#00CFE8" /><stop offset="1" stopColor="#315CF5" /></radialGradient></defs>
      {[90, 150].map((r) => <ellipse key={r} cx={cx} cy={cy} rx={r * 1.15} ry={r} fill="none" stroke="var(--border)" strokeDasharray="3 5" />)}
      {pts.map(({ p, x, y }) => <line key={`l-${p.address}`} x1={cx} y1={cy} x2={x} y2={y} stroke={colour(p.domain)} strokeOpacity={0.25 + p.strength * 0.5} strokeWidth={1 + p.strength * 3} />)}
      <circle cx={cx} cy={cy} r={22} fill="url(#rg-me)" />
      <text x={cx} y={cy + 38} textAnchor="middle" fontSize="11" fill="currentColor" opacity=".8">{me.split("@")[0]}</text>
      {pts.map(({ p, x, y, size }) => (
        <g key={p.address}>
          <circle cx={x} cy={y} r={size} fill={colour(p.domain)} stroke={p.waitingOnYou ? "#FF7185" : "#fff"} strokeOpacity={p.waitingOnYou ? 1 : 0.6} strokeWidth={p.waitingOnYou ? 3 : 1.5}><title>{`${p.name || p.address}: ${p.sent} sent, ${p.received} received`}</title></circle>
          <text x={x} y={y + size + 12} textAnchor="middle" fontSize="10.5" fill="currentColor" opacity=".85">{(p.name || p.address.split("@")[0]).slice(0, 16)}</text>
        </g>))}
    </svg>
  );
}

export function PeopleView({ onFail, onWrite }: { onFail: Fail; onWrite: (to: string) => void }) {
  const [days, setDays] = useState(90);
  const [data, setData] = useState<Map_ | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  useEffect(() => {
    setData(null); setErr(null);
    wm<Map_>("GET", `/relationships?days=${days}`).then(setData).catch((x) => { const a = x as ApiError; if (a.status === 401) onFail(a); else setErr(a); });
  }, [days, onFail]);
  const waiting = (data?.people ?? []).filter((p) => p.waitingOnYou);
  const cooling = (data?.people ?? []).filter((p) => p.trend === "cooling");
  return (
    <section className="glass p-4 mt-4 grid gap-3" aria-label="People">
      <div className="flex gap-2 flex-wrap items-center">
        <UsersRound size={18} className="tone-info" aria-hidden="true" />
        <h2 className="text-[18px] font-bold m-0 flex-1">People you write with</h2>
        <label htmlFor="rel-days" className="text-[13px] muted">Period</label>
        <select id="rel-days" className="input" style={{ width: "auto" }} value={days} onChange={(e) => setDays(Number(e.target.value))}>{[30, 90, 180, 365].map((d) => <option key={d} value={d}>Last {d} days</option>)}</select>
      </div>
      <p className="muted text-[14px] m-0">Worked out from the senders, recipients and dates of your inbox and sent mail. Message text isn&rsquo;t read, and automatic senders like no-reply addresses are left out.</p>
      <Err err={err} />
      {!data ? (!err && <span className="muted" role="status">Reading your mail…</span>) : data.people.length === 0 ? <span className="muted">No conversations with people in this period.</span> : <>
        {waiting.length > 0 && (
          <div className="glass p-3" style={{ borderColor: "#FF718566" }}>
            <strong className="text-[14px]">Waiting on your reply</strong>
            <ul className="list-none m-0 p-0 mt-1 grid gap-1">{waiting.slice(0, 8).map((p) => <li key={p.address} className="text-[14px] flex gap-2 flex-wrap items-center"><span className="flex-1">{p.name || p.address}: “{p.waitingOnYou!.subject || "(no subject)"}”, {ago(p.waitingOnYou!.since)}</span><button className="btn btn-sm" onClick={() => onWrite(p.address)}>Write</button></li>)}</ul>
          </div>)}
        <div className="grid lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] gap-3 items-start">
          <div className="glass p-2"><Graph people={data.people} me={data.me} /></div>
          <div className="grid gap-3">
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="glass p-3"><div className="display text-[24px] font-extrabold">{data.people.length}</div><div className="text-[12px] muted">people</div></div>
              <div className="glass p-3"><div className="display text-[24px] font-extrabold">{data.domains.length}</div><div className="text-[12px] muted">organisations</div></div>
              <div className="glass p-3"><div className="display text-[24px] font-extrabold">{data.read.received + data.read.sent}</div><div className="text-[12px] muted">messages{data.read.capped ? " (latest)" : ""}</div></div>
            </div>
            <div><strong className="text-[14px]">Top organisations</strong>
              <ul className="list-none m-0 p-0 mt-1 grid gap-1.5">{data.domains.slice(0, 6).map((d) => { const max = data.domains[0].messages; return (
                <li key={d.domain} className="text-[13px]"><div className="flex gap-2"><span className="flex-1 truncate">{d.domain}</span><span className="muted">{d.people} {d.people === 1 ? "person" : "people"} · {d.messages}</span></div>
                  <div className="h-1.5 rounded-full mt-1" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${(d.messages / max) * 100}%`, background: "linear-gradient(90deg,#315CF5,#00CFE8)" }} /></div></li>); })}</ul>
            </div>
            {cooling.length > 0 && <div><strong className="text-[14px]">Gone quiet</strong><p className="text-[13px] muted m-0 mt-1">{cooling.slice(0, 6).map((p) => p.name || p.address).join(", ")}: regular contacts with nothing in the last 30 days.</p></div>}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]" style={{ borderCollapse: "collapse" }}>
            <thead><tr className="text-left muted"><th className="py-1.5 pr-2">Person</th><th className="pr-2">You sent</th><th className="pr-2">They sent</th><th className="pr-2">You reply in</th><th className="pr-2">They reply in</th><th className="pr-2">Last</th><th>Status</th></tr></thead>
            <tbody>{data.people.slice(0, 50).map((p) => (
              <tr key={p.address} className="border-t border-[var(--border)]">
                <td className="py-1.5 pr-2"><div className="font-semibold">{p.name || p.address}</div>{p.name && <div className="faint">{p.address}</div>}</td>
                <td className="pr-2">{p.sent}</td><td className="pr-2">{p.received}</td><td className="pr-2">{hours(p.myReplyHours)}</td><td className="pr-2">{hours(p.theirReplyHours)}</td><td className="pr-2 whitespace-nowrap">{ago(p.lastAt)}</td>
                <td><span className="chip text-[11px]" style={{ color: TREND[p.trend][1], borderColor: `${TREND[p.trend][1]}66` }}>{TREND[p.trend][0]}</span></td>
              </tr>))}</tbody>
          </table>
        </div>
      </>}
    </section>
  );
}
