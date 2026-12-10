"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Bot, FileSearch, Image as ImageIcon, Lock, Mail, MessageSquare, Paperclip, PenSquare, Plus, RefreshCw, Search, Send, Settings, Sparkles, Tag, Trash2, UserRound, Users, X } from "lucide-react";
import { useSession } from "@/lib/session";
import { useStore } from "@/lib/store";
import { api, API_URL, ApiError, serverMeta, tokenStore, type Domain } from "@/lib/api";
import { hasRemoteImages, mailDoc } from "@/lib/mail-html";

/** Live shared inboxes: support@-style addresses the team answers together. */

type Status = "open" | "pending" | "closed" | "spam";
interface Inbox { id: string; address: string; name: string; signature: string; hourly_limit: number; domain: string; receiving: boolean; open: number; unassigned: number; mine: number }
interface ConvRow { id: string; subject: string; customer_email: string; customer_name: string; status: Status; assignee_id: string | null; assignee_name: string | null; tags: string[]; last_message_at: string; last_kind: "inbound" | "reply" | null; snippet: string | null; messages: number }
interface Att { id: string; filename: string; contentType: string; size: number }
interface Msg { id: string; kind: "inbound" | "reply" | "note"; from_email: string | null; from_name: string; to_email: string; cc: string; subject: string; text_body: string; html: string | null; auto_submitted: boolean; spam_flag: boolean; created_at: string; author_name: string | null; ai_employee_id?: string | null; delivery_status: string | null; delivery_detail: string | null; attachments: Att[] }
interface Conv extends Omit<ConvRow, "last_kind" | "snippet" | "messages"> { inbox_id: string; inbox_address: string; inbox_name: string; messages: Msg[]; team: { id: string; name: string }[]; history: { id: string; subject: string; status: Status; last_message_at: string }[] }

interface Suggestion { id: string; status: "drafted" | "sent" | "approved" | "discarded" | "failed" | "skipped" | "queued"; category: string | null; priority: string | null; sentiment: string | null; summary: string | null; draft: string | null; answered: boolean | null; sources: { id: string; title: string }[]; note: string | null; employee_name: string; job_title: string; colour: string; mode: "suggest" | "auto" }
interface DocResult { document: { filename: string; format: string; pages: number | null }; documentType?: string; summary?: string; keyPoints?: string[]; actionItems?: string[] }

const STATUS: Record<Status, [string, string]> = { open: ["Open", "tone-info"], pending: ["Waiting on customer", ""], closed: ["Closed", "tone-ok"], spam: ["Spam", "tone-danger"] };
const DELIVERY: Record<string, [string, string]> = { queued: ["Sending", ""], sending: ["Sending", ""], deferred: ["Retrying", "tone-warn"], accepted: ["Handed over", "tone-ok"], failed: ["Not delivered", "tone-danger"], bounced: ["Bounced", "tone-danger"], complained: ["Marked as spam", "tone-danger"] };
const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const when = (s: string) => { const d = new Date(s); return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" }); };
const full = (s: string) => new Date(s).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export function LiveSharedInbox() {
  const { orgId, org, me } = useSession();
  const isAdmin = ["owner", "admin"].includes(org?.role ?? "");
  const canWork = ["owner", "admin", "developer", "member"].includes(org?.role ?? "");
  const [inboxes, setInboxes] = useState<Inbox[] | null>(null);
  const [inboxId, setInboxId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [panel, setPanel] = useState<"list" | "new-inbox" | "settings" | "compose">("list");
  const loadInboxes = useCallback(async () => {
    try { const l = await api<Inbox[]>("GET", `/orgs/${orgId}/inboxes`); setInboxes(l); setInboxId((x) => (x && l.some((i) => i.id === x) ? x : l[0]?.id ?? null)); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [orgId]);
  useEffect(() => { if (canWork) void loadInboxes(); }, [loadInboxes, canWork]);
  const inbox = inboxes?.find((i) => i.id === inboxId) ?? null;

  if (!canWork) return <div className="glass p-6 mt-4 muted">Shared inboxes are for the people who answer customers. Ask an admin if you need access.</div>;
  return (
    <div className="grid gap-3">
      <div className="flex items-center gap-2 flex-wrap">
        <h1 className="text-[28px] font-extrabold">Shared inboxes</h1><span className="chip tone-ok"><span className="dot" /> Live</span>
        <span className="flex-1" />
        {inboxes && inboxes.length > 1 && (
          <select aria-label="Inbox" className="input w-auto" value={inboxId ?? ""} onChange={(e) => { setInboxId(e.target.value); setPanel("list"); }}>
            {inboxes.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.address}{i.open ? ` (${i.open})` : ""}</option>)}
          </select>
        )}
        {inbox && <button className="btn" onClick={() => setPanel("compose")}><PenSquare size={15} /> New email</button>}
        {inbox && isAdmin && <button className="btn" aria-label="Inbox settings" onClick={() => setPanel("settings")}><Settings size={15} /></button>}
        {isAdmin && <button className="btn" onClick={() => setPanel("new-inbox")}><Plus size={15} /> Add shared inbox</button>}
      </div>
      {err && <div role="alert" className="glass p-4 tone-danger">{err}</div>}
      {panel === "new-inbox" ? <NewInbox onDone={(id) => { setPanel("list"); void loadInboxes().then(() => id && setInboxId(id)); }} />
        : panel === "settings" && inbox ? <InboxSettings inbox={inbox} onDone={() => { setPanel("list"); void loadInboxes(); }} />
        : inboxes && inboxes.length === 0 ? (
          <div className="glass p-6 grid gap-2 justify-items-center text-center">
            <Users size={32} className="faint" /><b>No shared inboxes yet</b>
            <span className="muted text-[14px] max-w-[520px]">A shared inbox is an address like support@ or help@ that your team answers together: assign conversations, leave internal notes, and reply as the inbox.{isAdmin ? "" : " Ask an admin to add one."}</span>
          </div>
        ) : inbox ? <Workspace key={inbox.id} inbox={inbox} meId={me?.id ?? ""} composing={panel === "compose"} onComposeDone={() => { setPanel("list"); void loadInboxes(); }} onChange={() => void loadInboxes()} />
        : <p className="muted">Loading…</p>}
    </div>
  );
}

function NewInbox({ onDone }: { onDone: (id: string | null) => void }) {
  const { orgId } = useSession();
  const [domains, setDomains] = useState<Domain[]>([]);
  const [f, setF] = useState({ domainId: "", localPart: "support", name: "" });
  const [err, setErr] = useState<ApiError | null>(null);
  useEffect(() => { api<Domain[]>("GET", `/orgs/${orgId}/domains`).then((d) => { const v = d.filter((x) => x.verified); setDomains(v); setF((x) => ({ ...x, domainId: x.domainId || v[0]?.id || "" })); }).catch(() => setDomains([])); }, [orgId]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { const i = await api<Inbox>("POST", `/orgs/${orgId}/inboxes`, f); onDone(i.id); } catch (e2) { setErr(e2 as ApiError); }
  };
  const domain = domains.find((d) => d.id === f.domainId)?.name ?? "";
  return (
    <form className="glass p-5 grid gap-3 max-w-[620px]" onSubmit={submit}>
      <button type="button" className="btn btn-sm justify-self-start" onClick={() => onDone(null)}><ArrowLeft size={14} /> Back</button>
      <h2 className="text-[20px] font-bold">Add a shared inbox</h2>
      {domains.length === 0 ? <p className="muted m-0">Verify a domain first (Domains → Check DNS now). Shared inboxes live on your own domains.</p> : <>
        <div className="grid gap-2 sm:grid-cols-[1fr_auto_1fr] items-end">
          <div className="field"><label htmlFor="si-local">Address</label><input id="si-local" className="input" value={f.localPart} onChange={(e) => setF({ ...f, localPart: e.target.value.toLowerCase() })} required /></div>
          <span className="pb-3 text-[18px]">@</span>
          <div className="field"><label htmlFor="si-domain">Domain</label><select id="si-domain" value={f.domainId} onChange={(e) => setF({ ...f, domainId: e.target.value })}>{domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
        </div>
        {err?.field("localPart") && <span className="text-[13px] tone-danger">{err.field("localPart")}</span>}
        <div className="field"><label htmlFor="si-name">Name customers see</label><input id="si-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required maxLength={80} placeholder="e.g. MFR Support" /></div>
        <p className="text-[13px] muted m-0">Mail to {f.localPart || "…"}@{domain} will arrive here once your mail server is set up for shared inboxes (hosting guide §6).</p>
        {err && !err.field("localPart") && <div role="alert" className="tone-danger text-[14px]">{err.message}</div>}
        <div><button className="btn btn-primary">Add inbox</button></div>
      </>}
    </form>
  );
}

function InboxSettings({ inbox, onDone }: { inbox: Inbox; onDone: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ name: inbox.name, signature: inbox.signature, hourlyLimit: String(inbox.hourly_limit) });
  const [err, setErr] = useState<string | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try { await api("PATCH", `/orgs/${orgId}/inboxes/${inbox.id}`, { name: f.name, signature: f.signature, hourlyLimit: Number(f.hourlyLimit) }); notify("Inbox settings saved."); onDone(); } catch (e2) { setErr(errText(e2)); }
  };
  const remove = async () => {
    if (!window.confirm(`Delete ${inbox.address} and all its conversations? Mail sent to it afterwards won't be accepted.`)) return;
    try { await api("DELETE", `/orgs/${orgId}/inboxes/${inbox.id}`); notify("Inbox deleted."); onDone(); } catch (e2) { setErr(errText(e2)); }
  };
  return (
    <form className="glass p-5 grid gap-3 max-w-[620px]" onSubmit={save}>
      <button type="button" className="btn btn-sm justify-self-start" onClick={onDone}><ArrowLeft size={14} /> Back</button>
      <h2 className="text-[20px] font-bold">{inbox.address}</h2>
      <div className="field"><label htmlFor="is-name">Name customers see</label><input id="is-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} /></div>
      <div className="field"><label htmlFor="is-sig">Signature (added under every reply)</label><textarea id="is-sig" className="input min-h-[90px]" value={f.signature} onChange={(e) => setF({ ...f, signature: e.target.value })} maxLength={2000} /></div>
      <div className="field"><label htmlFor="is-limit">Most emails per hour</label><input id="is-limit" type="number" min={1} max={100000} className="input w-[160px]" value={f.hourlyLimit} onChange={(e) => setF({ ...f, hourlyLimit: e.target.value })} /><span className="text-[12px] faint">A safety limit in case an account is misused.</span></div>
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      <div className="flex gap-2"><button className="btn btn-primary">Save</button><span className="flex-1" /><button type="button" className="btn" onClick={() => void remove()}><Trash2 size={14} /> Delete inbox</button></div>
    </form>
  );
}

function Workspace({ inbox, meId, composing, onComposeDone, onChange }: { inbox: Inbox; meId: string; composing: boolean; onComposeDone: () => void; onChange: () => void }) {
  const { orgId } = useSession();
  const [status, setStatus] = useState<Status | "all">("open");
  const [assignee, setAssignee] = useState<"any" | "me" | "unassigned">("any");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<ConvRow[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Bumped whenever the list refreshes or a row is clicked, so the open conversation refreshes too.
  const [tick, setTick] = useState(0);
  const load = useCallback(async () => {
    setTick((t) => t + 1);
    try {
      const p = new URLSearchParams({ status, assignee, ...(q.trim() ? { q: q.trim() } : {}) });
      setRows((await api<{ conversations: ConvRow[] }>("GET", `/orgs/${orgId}/inboxes/${inbox.id}/conversations?${p}`)).conversations); setErr(null);
    } catch (e) { setErr(errText(e)); }
  }, [orgId, inbox.id, status, assignee, q]);
  useEffect(() => { const t = setTimeout(() => void load(), q ? 300 : 0); return () => clearTimeout(t); }, [load, q]);
  useEffect(() => { const t = setInterval(() => void load(), 30_000); return () => clearInterval(t); }, [load]);
  const changed = () => { void load(); onChange(); };

  return (
    <div className="grid gap-3 lg:grid-cols-[minmax(0,380px)_1fr] min-h-[560px]">
      <section aria-label="Conversations" className={`glass overflow-hidden flex flex-col ${sel || composing ? "hidden lg:flex" : ""}`}>
        <div className="p-3 border-b border-[var(--border)] grid gap-2">
          <div className="flex items-center gap-2"><Mail size={15} className="muted" /><b className="text-[14px] break-all flex-1">{inbox.address}</b><button className="icon-btn" style={{ width: 32, height: 32 }} aria-label="Refresh" onClick={() => void load()}><RefreshCw size={14} /></button></div>
          <div className="tabs" role="tablist" aria-label="Status">{(["open", "pending", "closed", "spam", "all"] as const).map((s) => <button key={s} role="tab" aria-selected={status === s} className="tab" onClick={() => setStatus(s)}>{s === "all" ? "All" : s === "pending" ? "Waiting" : STATUS[s][0]}{s === "open" && inbox.open ? ` ${inbox.open}` : ""}</button>)}</div>
          <div className="flex gap-2">
            <select aria-label="Show conversations for" className="input h-10 py-0 text-[13px] w-auto" value={assignee} onChange={(e) => setAssignee(e.target.value as typeof assignee)}><option value="any">Everyone</option><option value="me">Mine{inbox.mine ? ` (${inbox.mine})` : ""}</option><option value="unassigned">Unassigned{inbox.unassigned ? ` (${inbox.unassigned})` : ""}</option></select>
            <div className="flex items-center gap-1.5 px-2.5 rounded-[12px] border border-[var(--border)] flex-1 min-w-0"><Search size={14} className="muted" /><input className="bg-transparent border-0 outline-none flex-1 min-w-0 text-[14px] h-10" placeholder="Search" aria-label="Search conversations" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          </div>
        </div>
        {err && <div role="alert" className="p-3 tone-danger text-[14px]">{err}</div>}
        <ul className="list-none m-0 p-1.5 overflow-y-auto flex-1">
          {rows?.map((c) => (
            <li key={c.id}><button onClick={() => { setSel(c.id); setTick((t) => t + 1); }} aria-current={sel === c.id ? "true" : undefined} className="w-full text-left p-3 rounded-[14px] border-0 cursor-pointer grid gap-0.5" style={{ background: sel === c.id ? "var(--surface-2)" : "transparent" }}>
              <span className="flex items-center gap-2"><span className={`flex-1 truncate text-[14px] ${c.last_kind === "inbound" && c.status === "open" ? "font-bold" : "font-semibold"}`}>{c.customer_name || c.customer_email}</span><span className="text-[12px] faint">{when(c.last_message_at)}</span></span>
              <span className="truncate text-[14px]">{c.subject}</span>
              <span className="truncate text-[13px] muted">{c.snippet}</span>
              <span className="flex gap-1.5 items-center text-[12px] mt-0.5">
                {c.last_kind === "inbound" && c.status === "open" && <span className="chip tone-info">Needs reply</span>}
                {c.status !== status && <span className={`chip ${STATUS[c.status][1]}`}>{STATUS[c.status][0]}</span>}
                <span className="muted flex items-center gap-1"><UserRound size={12} />{c.assignee_name ?? "Unassigned"}</span>
                {c.tags.map((t) => <span key={t} className="chip">{t}</span>)}
              </span>
            </button></li>
          ))}
          {rows && rows.length === 0 && <li className="p-4 muted text-[14px]">{status === "open" && assignee === "any" && !q ? "Nothing open. New mail to this address shows up here." : "No conversations match."}</li>}
        </ul>
      </section>
      {composing ? <Compose inbox={inbox} onDone={(id) => { onComposeDone(); if (id) { setSel(id); setStatus("all"); } }} />
        : sel ? <Conversation id={sel} tick={tick} meId={meId} onBack={() => setSel(null)} onChanged={changed} />
        : <section className="glass hidden lg:grid place-items-center text-center p-8"><div><MessageSquare size={32} className="mx-auto faint" /><div className="font-bold mt-2">Choose a conversation</div><div className="text-[14px] muted">Assign it, leave a note for the team, or reply as {inbox.address}.</div></div></section>}
    </div>
  );
}

function Compose({ inbox, onDone }: { inbox: Inbox; onDone: (id: string | null) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [f, setF] = useState({ to: "", name: "", subject: "", text: "" });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    try { const c = await api<Conv>("POST", `/orgs/${orgId}/inboxes/${inbox.id}/conversations`, f); notify(`Sent from ${inbox.address}.`); onDone(c.id); } catch (e2) { setErr(errText(e2)); setBusy(false); }
  };
  return (
    <form className="glass p-5 grid gap-3 content-start" onSubmit={send} aria-label="New email">
      <div className="flex items-center gap-2"><h2 className="text-[20px] font-bold flex-1">New email from {inbox.address}</h2><button type="button" className="icon-btn" aria-label="Close" onClick={() => onDone(null)}><X size={16} /></button></div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="field"><label htmlFor="nc-to">To</label><input id="nc-to" type="email" className="input" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} required /></div>
        <div className="field"><label htmlFor="nc-name">Their name (optional)</label><input id="nc-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
      </div>
      <div className="field"><label htmlFor="nc-subject">Subject</label><input id="nc-subject" className="input" value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} required maxLength={200} /></div>
      <div className="field"><label htmlFor="nc-text">Message</label><textarea id="nc-text" className="input min-h-[180px]" value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} required /></div>
      {inbox.signature && <p className="text-[12px] faint m-0 whitespace-pre-wrap">Signature added: {inbox.signature}</p>}
      {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
      <div><button className="btn btn-primary" disabled={busy}><Send size={15} /> Send</button></div>
    </form>
  );
}

function Conversation({ id, tick, meId, onBack, onChanged }: { id: string; tick: number; meId: string; onBack: () => void; onChanged: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [c, setC] = useState<Conv | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<"reply" | "note">("reply");
  const [text, setText] = useState("");
  const [cc, setCc] = useState("");
  const [then, setThen] = useState<"pending" | "closed" | "open">("pending");
  const [tag, setTag] = useState("");
  const [busy, setBusy] = useState(false);
  const [ai, setAi] = useState(false);
  const [aiBusy, setAiBusy] = useState<"reply" | "summarise" | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [sources, setSources] = useState<{ id: string; title: string }[]>([]);
  const [helpers, setHelpers] = useState<Suggestion[]>([]);
  const [fromJob, setFromJob] = useState<string | null>(null);
  const [doc, setDoc] = useState<{ att: Att; busy: boolean; r?: DocResult; err?: string } | null>(null);
  useEffect(() => { serverMeta().then((m) => setAi(!!m.ai)).catch(() => setAi(false)); }, []);
  useEffect(() => { setSummary(null); setSources([]); setFromJob(null); setDoc(null); }, [id]);
  const loadHelpers = useCallback(async () => { if (!ai) return; try { setHelpers(await api<Suggestion[]>("GET", `/orgs/${orgId}/ai/conversations/${id}`)); } catch { setHelpers([]); } }, [ai, orgId, id]);
  useEffect(() => { void loadHelpers(); }, [loadHelpers, tick]);
  const takeDraft = (h: Suggestion) => {
    if (text.trim() && !window.confirm("Replace what you've written with this suggested reply?")) return;
    setMode("reply"); setText(h.draft ?? ""); setSources(h.sources); setFromJob(h.id);
  };
  const discard = async (h: Suggestion) => {
    try { await api("POST", `/orgs/${orgId}/ai/suggestions/${h.id}/discard`); if (fromJob === h.id) setFromJob(null); notify(`${h.employee_name}'s suggestion discarded.`); void loadHelpers(); } catch (e) { setErr(errText(e)); }
  };
  const analyse = async (att: Att) => {
    setDoc({ att, busy: true });
    try { setDoc({ att, busy: false, r: await api<DocResult>("POST", `/orgs/${orgId}/ai/documents`, { mode: "summary", attachment: { conversationId: id, attachmentId: att.id } }) }); }
    catch (e) { setDoc({ att, busy: false, err: errText(e) }); }
  };
  // Suggestions only: the person reads and edits them before anything is sent.
  const suggest = async (task: "reply" | "summarise") => {
    if (task === "reply" && text.trim() && !window.confirm("Replace what you've written with a suggested reply?")) return;
    setAiBusy(task);
    try {
      const r = await api<{ text: string; sources: { id: string; title: string }[] }>("POST", `/orgs/${orgId}/ai/write`, { task, conversationId: id, tone: "friendly" });
      if (task === "reply") { setMode("reply"); setText(r.text); setSources(r.sources); } else setSummary(r.text);
      setErr(null);
    } catch (e) { setErr(errText(e)); } finally { setAiBusy(null); }
  };
  const load = useCallback(async () => { try { setC(await api<Conv>("GET", `/orgs/${orgId}/conversations/${id}`)); setErr(null); } catch (e) { setErr(errText(e)); } }, [orgId, id]);
  useEffect(() => { setC(null); setText(""); }, [id]);
  useEffect(() => { void load(); }, [load, tick]);
  // Replies show their delivery status: refresh while one is still on its way.
  useEffect(() => {
    if (!c?.messages.some((m) => m.kind === "reply" && ["queued", "sending", "deferred"].includes(m.delivery_status ?? ""))) return;
    const t = setTimeout(() => void load(), 3000); return () => clearTimeout(t);
  }, [c, load]);

  const patch = async (body: Record<string, unknown>, msg?: string) => {
    try { setC(await api<Conv>("PATCH", `/orgs/${orgId}/conversations/${id}`, body)); if (msg) notify(msg); onChanged(); } catch (e) { setErr(errText(e)); }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault(); if (!text.trim()) return;
    setBusy(true);
    try {
      if (mode === "note") { setC(await api<Conv>("POST", `/orgs/${orgId}/conversations/${id}/notes`, { text })); notify("Note added. Only your team sees it."); }
      else {
        const list = cc.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
        // A reply started from an AI employee's suggestion is recorded against it (sent as is, or edited).
        if (fromJob && !list.length) setC(await api<Conv>("POST", `/orgs/${orgId}/ai/suggestions/${fromJob}/approve`, { text, then }));
        else setC(await api<Conv>("POST", `/orgs/${orgId}/conversations/${id}/reply`, { text, cc: list, then }));
        setFromJob(null); void loadHelpers();
        notify(then === "closed" ? "Reply sent and conversation closed." : "Reply sent.");
      }
      setText(""); setCc(""); setErr(null); onChanged();
    } catch (e2) { setErr(errText(e2)); } finally { setBusy(false); }
  };
  const download = async (a: Att) => {
    const r = await fetch(`${API_URL}/v1/orgs/${orgId}/conversations/${id}/attachments/${a.id}`, { headers: { authorization: `Bearer ${tokenStore.get()}` } });
    if (!r.ok) { setErr("Couldn't download that file."); return; }
    const u = URL.createObjectURL(await r.blob()); const link = document.createElement("a");
    link.href = u; link.download = a.filename; link.click(); setTimeout(() => URL.revokeObjectURL(u), 10_000);
  };

  if (!c) return <section className="glass p-5">{err ? <div role="alert" className="tone-danger">{err}</div> : <p className="muted m-0">Loading…</p>}</section>;
  return (
    <article aria-label="Conversation" className="glass p-5 grid gap-3 content-start min-w-0">
      <button className="btn btn-sm lg:hidden justify-self-start" onClick={onBack}><ArrowLeft size={14} /> Conversations</button>
      <div className="flex items-start gap-3 flex-wrap">
        <div className="flex-1 min-w-[220px]"><h2 className="text-[20px] font-bold break-words">{c.subject}</h2><div className="text-[13px] muted break-all">{c.customer_name ? `${c.customer_name} · ` : ""}{c.customer_email}</div></div>
        <span className={`chip ${STATUS[c.status][1]}`}><span className="dot" />{STATUS[c.status][0]}</span>
      </div>
      <div className="flex gap-2 flex-wrap items-center">
        <select className="input h-9 py-0 text-[13px] w-auto" aria-label="Assigned to" value={c.assignee_id ?? ""} onChange={(e) => void patch({ assigneeId: e.target.value || null }, e.target.value ? `Assigned to ${c.team.find((t) => t.id === e.target.value)?.name}.` : "Unassigned.")}>
          <option value="">Unassigned</option>{c.team.map((t) => <option key={t.id} value={t.id}>{t.id === meId ? `${t.name} (me)` : t.name}</option>)}
        </select>
        <select className="input h-9 py-0 text-[13px] w-auto" aria-label="Status" value={c.status} onChange={(e) => void patch({ status: e.target.value }, `Moved to ${STATUS[e.target.value as Status][0]}.`)}>
          {(Object.keys(STATUS) as Status[]).map((s) => <option key={s} value={s}>{STATUS[s][0]}</option>)}
        </select>
        {c.tags.map((t) => <button key={t} className="chip cursor-pointer" aria-label={`Remove tag ${t}`} onClick={() => void patch({ tags: c.tags.filter((x) => x !== t) })}><Tag size={12} />{t}<X size={11} /></button>)}
        <form className="flex" onSubmit={(e) => { e.preventDefault(); if (tag.trim()) void patch({ tags: [...c.tags, tag.trim()] }).then(() => setTag("")); }}>
          <input className="input h-9 py-0 text-[13px] w-[110px]" placeholder="Add tag" aria-label="Add tag" value={tag} onChange={(e) => setTag(e.target.value)} maxLength={40} />
        </form>
      </div>

      <ol className="list-none p-0 m-0 grid gap-2" aria-label="Messages">
        {c.messages.map((m) => <Item key={m.id} m={m} inbox={c.inbox_address} onDownload={download} onAnalyse={ai ? analyse : undefined} />)}
      </ol>

      {doc && (
        <section className="p-3 rounded-[14px] grid gap-1.5 text-[13px]" style={{ background: "var(--surface)" }} aria-label={`About ${doc.att.filename}`}>
          <div className="flex items-center gap-2"><FileSearch size={14} /><b className="flex-1 truncate">{doc.att.filename}</b><button className="btn btn-sm" aria-label="Close" onClick={() => setDoc(null)}><X size={12} /></button></div>
          {doc.busy && <p className="muted m-0">Reading the file on SampMail's own AI…</p>}
          {doc.err && <p role="alert" className="tone-danger m-0">{doc.err}</p>}
          {doc.r && <>
            <div><span className="chip">{doc.r.documentType || doc.r.document.format}</span> <span className="faint">{doc.r.document.format}{doc.r.document.pages ? ` · ${doc.r.document.pages} page${doc.r.document.pages > 1 ? "s" : ""}` : ""}</span></div>
            <p className="m-0">{doc.r.summary}</p>
            {doc.r.keyPoints && doc.r.keyPoints.length > 0 && <ul className="m-0 pl-5">{doc.r.keyPoints.map((k) => <li key={k}>{k}</li>)}</ul>}
            {doc.r.actionItems && doc.r.actionItems.length > 0 && <div><b>To do:</b> {doc.r.actionItems.join(" · ")}</div>}
            <span className="faint">AI summary: check the file before relying on it.</span>
          </>}
        </section>
      )}

      {helpers.length > 0 && (
        <section className="grid gap-2" aria-label="AI employees">
          {helpers.map((h) => (
            <div key={h.id} className="p-3 rounded-[14px] grid gap-1.5 text-[13px]" style={{ background: `color-mix(in srgb, ${h.colour} 10%, var(--surface))`, border: `1px solid color-mix(in srgb, ${h.colour} 35%, transparent)` }}>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="grid place-items-center rounded-full text-white" style={{ background: h.colour, width: 24, height: 24 }}><Bot size={13} /></span>
                <b>{h.employee_name}</b><span className="muted">{h.job_title || "AI employee"}</span>
                {h.category && <span className="chip">{h.category}</span>}
                {h.priority && h.priority !== "normal" && <span className={`chip ${h.priority === "urgent" || h.priority === "high" ? "tone-danger" : ""}`}>{h.priority}</span>}
                {h.sentiment === "negative" && <span className="chip tone-warn">upset</span>}
                <span className="faint ml-auto">{({ drafted: "Suggested a reply", sent: "Replied automatically", approved: "Reply sent by the team", discarded: "Discarded", failed: "Couldn't help", skipped: "Stepped aside", queued: "Working on it…" } as const)[h.status]}</span>
              </div>
              {h.summary && <p className="m-0">{h.summary}</p>}
              {h.note && h.status !== "approved" && <p className="m-0 muted">{h.note}</p>}
              {h.status === "drafted" && h.draft && <>
                <div className="whitespace-pre-wrap p-2 rounded-[10px]" style={{ background: "var(--glass)" }} aria-label={`${h.employee_name}'s suggested reply`}>{h.draft}</div>
                {h.sources.length > 0 && <span className="text-[12px] muted">From: {h.sources.map((x) => x.title).join(", ")}</span>}
                <div className="flex gap-2 flex-wrap"><button className="btn btn-sm btn-primary" onClick={() => takeDraft(h)}><PenSquare size={13} /> Use this reply</button><button className="btn btn-sm" onClick={() => void discard(h)}>Discard</button></div>
              </>}
            </div>
          ))}
        </section>
      )}

      {c.status === "spam" ? <p className="text-[13px] muted m-0">Marked as spam. Move it to Open to reply.</p> : (
        <form className="grid gap-2 p-3 rounded-[14px]" style={{ background: "var(--surface)" }} onSubmit={submit}>
          <div className="tabs justify-self-start" role="tablist" aria-label="Write">
            <button type="button" role="tab" aria-selected={mode === "reply"} className="tab" onClick={() => setMode("reply")}>Reply to customer</button>
            <button type="button" role="tab" aria-selected={mode === "note"} className="tab" onClick={() => setMode("note")}>Internal note</button>
          </div>
          {ai && mode === "reply" && (
            <div className="flex gap-2 flex-wrap items-center">
              <button type="button" className="btn btn-sm" disabled={!!aiBusy} onClick={() => void suggest("reply")}><Sparkles size={14} /> {aiBusy === "reply" ? "Writing…" : "Suggest a reply"}</button>
              <button type="button" className="btn btn-sm" disabled={!!aiBusy} onClick={() => void suggest("summarise")}>{aiBusy === "summarise" ? "Summarising…" : "Summarise"}</button>
              {sources.length > 0 && <span className="text-[12px] muted">Based on: {sources.map((x) => x.title).join(", ")}</span>}
              {fromJob && <span className="chip"><Bot size={12} /> From an AI employee's suggestion<button type="button" className="ml-1" aria-label="Write my own instead" onClick={() => setFromJob(null)}><X size={11} /></button></span>}
            </div>
          )}
          {summary && <div className="text-[13px] p-3 rounded-[10px] whitespace-pre-wrap" style={{ background: "var(--glass)" }} aria-label="Summary"><b className="block mb-1">Summary (AI, check before relying on it)</b>{summary}</div>}
          <textarea className="input min-h-[110px]" aria-label={mode === "note" ? "Internal note" : "Reply"} placeholder={mode === "note" ? "Only your team sees this." : `Reply to ${c.customer_email} as ${c.inbox_address}`} value={text} onChange={(e) => setText(e.target.value)} />
          {mode === "reply" && (
            <div className="flex gap-2 flex-wrap items-center">
              <input className="input h-9 py-0 text-[13px] flex-1 min-w-[180px]" placeholder="Cc (optional)" aria-label="Cc" value={cc} onChange={(e) => setCc(e.target.value)} />
              <label className="text-[13px] flex items-center gap-1.5">Then
                <select className="input h-9 py-0 text-[13px] w-auto" aria-label="After sending" value={then} onChange={(e) => setThen(e.target.value as typeof then)}>
                  <option value="pending">wait for the customer</option><option value="closed">close it</option><option value="open">keep it open</option>
                </select></label>
            </div>
          )}
          {err && <div role="alert" className="tone-danger text-[14px]">{err}</div>}
          <button className="btn btn-primary justify-self-start" disabled={busy || !text.trim()}>{mode === "note" ? <><Lock size={14} /> Add note</> : <><Send size={15} /> Send reply</>}</button>
        </form>
      )}
      {c.history.length > 0 && (
        <details className="text-[13px]"><summary className="cursor-pointer muted">Earlier conversations with {c.customer_email} ({c.history.length})</summary>
          <ul className="list-none m-0 p-0 mt-2 grid gap-1">{c.history.map((h) => <li key={h.id} className="flex gap-2"><span className={`chip ${STATUS[h.status][1]}`}>{STATUS[h.status][0]}</span><span className="flex-1 truncate">{h.subject}</span><span className="faint">{when(h.last_message_at)}</span></li>)}</ul>
        </details>
      )}
    </article>
  );
}

function Item({ m, inbox, onDownload, onAnalyse }: { m: Msg; inbox: string; onDownload: (a: Att) => void; onAnalyse?: (a: Att) => void }) {
  const [images, setImages] = useState(false);
  const [showHtml, setShowHtml] = useState(true);
  const note = m.kind === "note", reply = m.kind === "reply";
  const who = note || reply ? (m.author_name ?? "Someone") : m.from_name || m.from_email;
  const d = m.delivery_status ? DELIVERY[m.delivery_status] : null;
  return (
    <li className="p-3 rounded-[14px] text-[14px] grid gap-1.5" style={{ background: note ? "color-mix(in srgb, var(--warn) 12%, transparent)" : reply ? "var(--surface-2)" : "var(--surface)" }}>
      <div className="flex items-center gap-2 text-[12px] flex-wrap">
        {note ? <Lock size={12} /> : reply ? <Send size={12} /> : <MessageSquare size={12} />}
        <b className="text-[13px]">{who}</b>
        {reply && <span className="muted">replied as {inbox}{m.cc ? ` · cc ${m.cc}` : ""}</span>}
        {reply && m.ai_employee_id && <span className="chip" style={{ color: "var(--violet, #875CFF)" }}><Bot size={11} /> AI employee, sent automatically</span>}
        {!note && !reply && m.from_name && <span className="muted break-all">{m.from_email}</span>}
        <span className="faint">{full(m.created_at)}</span>
        {note && <span className="tone-warn">Internal note · the customer can't see this</span>}
        {m.auto_submitted && <span className="chip">Automatic reply</span>}
        {d && <span className={`chip ${d[1]}`} title={m.delivery_detail ?? undefined}>{d[0]}</span>}
        {m.kind === "inbound" && m.html && <button className="btn btn-sm ml-auto" onClick={() => setShowHtml(!showHtml)}>{showHtml ? "Plain text" : "Formatted"}</button>}
      </div>
      {m.kind === "inbound" && m.html && showHtml ? (
        <>
          {hasRemoteImages(m.html) && !images && <div className="text-[12px] muted flex items-center gap-2"><ImageIcon size={13} /> Pictures from the internet are hidden, so the sender can't tell you opened this. <button className="btn btn-sm" onClick={() => setImages(true)}>Show pictures</button></div>}
          <iframe key={String(images)} title={`Message from ${who}`} sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={mailDoc(m.html, images)} className="w-full rounded-[10px] bg-white" style={{ height: 320, border: "1px solid var(--border)" }} />
        </>
      ) : <div className="whitespace-pre-wrap break-words">{m.text_body}</div>}
      {m.attachments.length > 0 && <div className="flex gap-1.5 flex-wrap">{m.attachments.map((a) => <span key={a.id} className="flex gap-1"><button className="chip cursor-pointer" onClick={() => onDownload(a)} aria-label={`Download ${a.filename}`}><Paperclip size={12} /> {a.filename} · {size(a.size)}</button>{onAnalyse && <button className="chip cursor-pointer" onClick={() => onAnalyse(a)} aria-label={`Summarise ${a.filename} with AI`} title="Summarise with SampMail AI"><FileSearch size={12} /></button>}</span>)}</div>}
    </li>
  );
}
