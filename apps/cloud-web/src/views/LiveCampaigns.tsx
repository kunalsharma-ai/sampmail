"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, CalendarClock, Copy, FileUp, FlaskConical, Globe2, Pencil, Plus, RefreshCw, Search, Send, Trash2, Trophy, UserMinus, Users, X } from "lucide-react";
import { SegmentsTab, type Segment } from "./LiveSegments";
import { Forecast } from "./DeliveryHealth";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, serverMeta, type MailModule } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";

/** Live campaigns: contact lists with consent records, campaigns sent through a verified sender, one-click unsubscribe. */

interface ContactList { id: string; name: string; created_at: string; subscribed: number; unsubscribed: number }
interface Member { id: string; email: string; name: string; timezone: string | null; attributes: Record<string, string>; status: "subscribed" | "unsubscribed"; source: string; added_at: string; unsubscribed_at: string | null; suppressed: string | null }
interface VersionStats { variant: string; made: number; handed_over: number; opened: number; clicked: number }
interface Stats { audience: number; queued: number; waiting: number; accepted: number; bounced: number; complained: number; failed: number; suppressed: number; cancelled: number; unsubscribed: number;
  opened: number; clicked: number; openRate: number | null; clickRate: number | null; versions: VersionStats[] | null }
interface Version { subject: string; html: string; text_body?: string }
type CStatus = "draft" | "scheduled" | "sending" | "sent" | "cancelled";
interface CampaignRow { id: string; name: string; subject: string; status: CStatus; scheduled_at: string | null; started_at: string | null; finished_at: string | null; created_at: string; list_id: string | null; list_name: string | null; module_name: string; stats: Stats;
  segment_id: string | null; segment_name: string | null; variants: Version[] | null; winner: string | null; ab_decide_at: string | null; local_send_at: string | null; fallback_timezone: string | null }
interface Campaign extends CampaignRow { module_id: string; html: string; text_body: string; from_email: string; from_name: string; track: boolean; held_at: string | null; held_reason: string | null; updated_at: string;
  ab_test_percent: number | null; ab_metric: "opens" | "clicks" | null; ab_wait_minutes: number | null; ab_test_size: number | null; ab_result: { winner: string; chosenBy?: string } | null }
const LETTERS = ["A", "B", "C", "D"];
const pct = (v: number | null) => (v === null ? "–" : `${(v * 100).toFixed(1)}%`);
const myZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return "UTC"; } };

const STATUS: Record<CStatus, [string, string]> = {
  draft: ["Draft", ""], scheduled: ["Scheduled", "tone-info"], sending: ["Sending", "tone-warn"], sent: ["Everyone queued", "tone-ok"], cancelled: ["Cancelled", "tone-danger"],
};
const fmt = (n: number) => n.toLocaleString("en-IN");
const when = (s: string | null) => (s ? new Date(s).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const SAMPLE = { name: "Anita Rao", first_name: "Anita", email: "anita@example.com", unsubscribe_url: "#unsubscribe", field_country: "India", field_city: "Pune" };
const fillSample = (s: string, html: boolean) => s.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (_, k: string) => {
  const v = (SAMPLE as Record<string, string>)[k] ?? `{{${k}}}`;
  return html ? v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!) : v;
});

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <div className="field grid gap-1">
      <label htmlFor={id}>{label}</label>{children}
      {hint && !error && <span className="text-[12px] faint">{hint}</span>}
      {error && <span className="text-[13px] tone-danger">{error}</span>}
    </div>
  );
}

export function LiveCampaigns() {
  const { org } = useSession();
  const canManage = ["owner", "admin", "developer", "member"].includes(org?.role ?? "");
  const [tab, setTab] = useState<"campaigns" | "lists" | "segments">("campaigns");
  const [sendingOn, setSendingOn] = useState<boolean | null>(null);
  useEffect(() => { serverMeta().then((m) => setSendingOn(m.campaigns)).catch(() => setSendingOn(null)); }, []);
  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Campaigns</h1><InfoButton id="campaigns" />
        <span className="chip tone-ok"><span className="dot" /> Live</span>
      </div>
      <p className="muted mt-1 max-w-[760px]">Newsletters and announcements to people who agreed to hear from you. Every email carries a one-click unsubscribe link, suppressed addresses are skipped, and sending stays within the sender's hourly and daily limits.</p>
      {sendingOn === false && <div role="note" className="glass p-3 mt-3 text-[14px] tone-warn">You can prepare lists and campaigns, but sending is off until the server's public address (PUBLIC_API_URL) is set, because every email needs a working unsubscribe link.</div>}
      <div className="tabs mt-5" role="tablist" aria-label="Campaign sections">
        <button role="tab" aria-selected={tab === "campaigns"} className="tab" onClick={() => setTab("campaigns")}>Campaigns</button>
        <button role="tab" aria-selected={tab === "lists"} className="tab" onClick={() => setTab("lists")}>Contact lists</button>
        <button role="tab" aria-selected={tab === "segments"} className="tab" onClick={() => setTab("segments")}>Segments</button>
      </div>
      {tab === "campaigns" ? <CampaignsTab canManage={canManage} sendingOn={sendingOn !== false} /> : tab === "lists" ? <ListsTab canManage={canManage} /> : <SegmentsTab canManage={canManage} />}
    </div>
  );
}

/* ───────────────────────── Campaigns ───────────────────────── */

function CampaignsTab({ canManage, sendingOn }: { canManage: boolean; sendingOn: boolean }) {
  const { orgId } = useSession();
  const [rows, setRows] = useState<CampaignRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<Campaign | "new" | null>(null);
  const load = useCallback(async () => {
    try { setRows(await api<CampaignRow[]>("GET", `/orgs/${orgId}/campaigns`)); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  if (editing) return <Editor initial={editing === "new" ? null : editing} onDone={(c) => { setEditing(null); if (c) setOpen(c.id); void load(); }} />;
  if (open) return <Detail id={open} canManage={canManage} sendingOn={sendingOn} onBack={() => { setOpen(null); void load(); }} onEdit={setEditing} onOpen={setOpen} />;
  return (
    <div className="grid gap-3 mt-4">
      <div className="flex gap-2">{canManage && <button className="btn btn-primary" onClick={() => setEditing("new")}><Plus size={16} /> Create campaign</button>}
        <button className="btn" onClick={() => void load()} aria-label="Refresh"><RefreshCw size={16} /></button></div>
      {err && <div role="alert" className="glass p-4 tone-danger">{err}</div>}
      {rows === null && !err && <div className="glass p-6 muted" role="status">Loading campaigns…</div>}
      {rows?.length === 0 && <div className="glass p-6 text-center"><b>No campaigns yet</b><p className="muted text-[14px] mt-1">Start with a contact list, then write the email. You can send yourself a test before anyone else gets it.</p></div>}
      {rows?.map((c) => (
        <button key={c.id} className="glass lum-border p-4 grid gap-3 sm:grid-cols-[1fr_auto] items-center text-left cursor-pointer" onClick={() => setOpen(c.id)} aria-label={`Open campaign ${c.name}`}>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap"><b className="text-[16px] break-words">{c.name}</b><span className={`chip ${STATUS[c.status][1]}`}>{c.status === "sending" && <span className="dot dot-live" />}{STATUS[c.status][0]}</span>
              {!!c.variants?.length && <span className="chip tone-info"><FlaskConical size={12} /> A/B{c.winner ? ` · ${c.winner} won` : ""}</span>}{c.local_send_at && <span className="chip"><Globe2 size={12} /> Local time</span>}</div>
            <div className="text-[13px] muted mt-0.5 break-words">{c.list_name ?? "(list deleted)"}{c.segment_name ? ` › ${c.segment_name}` : ""} · from {c.module_name}{c.status === "scheduled" ? ` · ${when(c.scheduled_at)}` : c.started_at ? ` · started ${when(c.started_at)}` : ""}</div>
          </div>
          <div className="flex items-center gap-5 text-[13px]">
            {c.status === "draft" || c.status === "scheduled" ? <Stat n={c.stats.audience} label="subscribed" /> : <>
              <Stat n={c.stats.accepted} label="accepted" /><Stat n={c.stats.waiting} label="waiting" /><Stat n={c.stats.opened} label="opened" /><Stat n={c.stats.clicked} label="clicked" /><Stat n={c.stats.unsubscribed} label="unsubscribed" />
            </>}
          </div>
        </button>
      ))}
    </div>
  );
}

const Stat = ({ n, label, tone }: { n: number; label: string; tone?: string }) => <div><div className={`font-bold text-[16px] ${tone ?? ""}`}>{fmt(n)}</div><div className="faint">{label}</div></div>;

function Editor({ initial, onDone }: { initial: Campaign | null; onDone: (c: Campaign | null) => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [mods, setMods] = useState<MailModule[] | null>(null);
  const [lists, setLists] = useState<ContactList[] | null>(null);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [f, setF] = useState({
    name: initial?.name ?? "", moduleId: initial?.module_id ?? "", listId: initial?.list_id ?? "", subject: initial?.subject ?? "",
    html: initial?.html ?? "<h1>Hello {{first_name}},</h1>\n<p>Write your message here.</p>", text: "", segmentId: initial?.segment_id ?? "",
  });
  const [track, setTrack] = useState(initial?.track ?? true);
  const [variants, setVariants] = useState<Version[]>(initial?.variants ?? []);
  const [ab, setAb] = useState({ percent: initial?.ab_test_percent ?? 20, metric: initial?.ab_metric ?? "clicks", waitHours: (initial?.ab_wait_minutes ?? 240) / 60 });
  const [shown, setShown] = useState(0);
  const [err, setErr] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<MailModule[]>("GET", `/orgs/${orgId}/modules`).then((m) => { setMods(m); setF((x) => (x.moduleId ? x : { ...x, moduleId: m[0]?.id ?? "" })); }).catch((e) => setErr(e));
    api<ContactList[]>("GET", `/orgs/${orgId}/lists`).then((l) => { setLists(l); setF((x) => (x.listId ? x : { ...x, listId: l[0]?.id ?? "" })); }).catch((e) => setErr(e));
    api<Segment[]>("GET", `/orgs/${orgId}/segments`).then(setSegments).catch(() => undefined);
  }, [orgId]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((p) => ({ ...p, [k]: e.target.value }));
  const fe = (k: string) => err?.fields.find((x) => x.field === k)?.problem;
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const body = { ...f, text: f.text || undefined, segmentId: f.segmentId || null, track, variants: variants.length ? variants.map((v) => ({ subject: v.subject, html: v.html })) : undefined, abTest: variants.length ? ab : undefined };
      const c = initial ? await api<Campaign>("PATCH", `/orgs/${orgId}/campaigns/${initial.id}`, body) : await api<Campaign>("POST", `/orgs/${orgId}/campaigns`, body);
      notify("Draft saved."); onDone(c);
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const shownV = shown === 0 ? { subject: f.subject, html: f.html } : variants[shown - 1] ?? { subject: f.subject, html: f.html };
  const preview = useMemo(() => `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: https:"><style>body{font-family:system-ui,sans-serif;color:#10182c;background:#fff;margin:16px;line-height:1.5}img{max-width:100%}</style>${fillSample(shownV.html, true)}${/\{\{\s*unsubscribe_url\s*\}\}/.test(shownV.html) ? "" : '<p style="font-size:12px;color:#6b7280;margin-top:32px">You\'re getting this because you\'re on this list. <a href="#">Unsubscribe</a></p>'}`, [shownV.html]);
  const noSenders = mods?.length === 0, noLists = lists?.length === 0;
  return (
    <form onSubmit={submit} className="grid gap-4 mt-4" noValidate>
      <div className="flex items-center gap-2"><button type="button" className="btn btn-sm" onClick={() => onDone(null)}><ArrowLeft size={14} /> Back</button><b className="text-[18px]">{initial ? "Edit draft" : "New campaign"}</b></div>
      {(noSenders || noLists) && <div role="note" className="glass p-3 text-[14px] tone-warn">{noSenders ? "Create a sender first under Transactional Emails (a module sending from a verified domain). " : ""}{noLists ? "Create a contact list first under Contact lists." : ""}</div>}
      <div className="grid lg:grid-cols-2 gap-4">
        <div className="glass p-4 grid gap-3 content-start">
          <Field id="cp-name" label="Campaign name (only you see this)" error={fe("name")}><input id="cp-name" className="input" value={f.name} onChange={set("name")} /></Field>
          <div className="grid sm:grid-cols-2 gap-3">
            <Field id="cp-module" label="Sent from" error={fe("moduleId")}><select id="cp-module" className="input" value={f.moduleId} onChange={set("moduleId")}>{(mods ?? []).map((m) => <option key={m.id} value={m.id}>{m.from_name} &lt;{m.from_email}&gt;</option>)}</select></Field>
            <Field id="cp-list" label="To list" error={fe("listId")}><select id="cp-list" className="input" value={f.listId} onChange={set("listId")}>{(lists ?? []).map((l) => <option key={l.id} value={l.id}>{l.name} ({fmt(l.subscribed)} subscribed)</option>)}</select></Field>
          </div>
          <Field id="cp-seg" label="Who on the list" hint="Make segments under the Segments tab." error={fe("segmentId")}>
            <select id="cp-seg" className="input" value={f.segmentId} onChange={set("segmentId")}><option value="">Everyone subscribed</option>{segments.map((s) => <option key={s.id} value={s.id}>Only the segment “{s.name}”</option>)}</select></Field>
          <Field id="cp-subject" label="Subject" error={fe("subject")}><input id="cp-subject" className="input" value={f.subject} onChange={set("subject")} /></Field>
          <Field id="cp-html" label="Email (HTML)" hint="Placeholders: {{first_name}}, {{name}}, {{email}}, {{unsubscribe_url}}, and contact fields like {{field_country}}. Without {{unsubscribe_url}}, an unsubscribe footer is added for you." error={fe("html")}>
            <textarea id="cp-html" className="input mono text-[13px] min-h-[260px]" value={f.html} onChange={set("html")} spellCheck={false} /></Field>
          <Field id="cp-text" label="Plain-text version (optional)" hint="Left empty, it's made from the HTML." error={fe("text")}><textarea id="cp-text" className="input min-h-[80px]" value={f.text} onChange={set("text")} /></Field>
          <label className="flex gap-2 items-start text-[14px]"><input type="checkbox" checked={track} onChange={(e) => setTrack(e.target.checked)} /> Count opens and clicks (links go through SampMail, and a tiny image is added)</label>
          <div className="rounded-[14px] p-3 grid gap-3" style={{ background: "var(--surface)" }}>
            <div className="flex items-center gap-2"><FlaskConical size={16} aria-hidden="true" /><b className="flex-1">A/B test</b>
              {variants.length < 3 && <button type="button" className="btn btn-sm" onClick={() => setVariants((v) => [...v, { subject: f.subject, html: f.html }])}><Plus size={14} /> Add version {LETTERS[variants.length + 1]}</button>}</div>
            {!variants.length && <span className="text-[13px] muted">Try other subject lines or content on part of the list first; the version with the best rate goes to everyone else.</span>}
            {variants.map((v, i) => (
              <div key={i} className="grid gap-2 border-t border-[var(--border)] pt-2">
                <div className="flex items-center gap-2"><b className="flex-1">Version {LETTERS[i + 1]}</b>
                  <button type="button" className="icon-btn" aria-label={`Remove version ${LETTERS[i + 1]}`} onClick={() => { setVariants((x) => x.filter((_, j) => j !== i)); setShown(0); }}><X size={14} /></button></div>
                <Field id={`cp-vs${i}`} label="Subject" error={fe(`variants.${i}.subject`)}><input id={`cp-vs${i}`} className="input" value={v.subject} onChange={(e) => setVariants((x) => x.map((y, j) => (j === i ? { ...y, subject: e.target.value } : y)))} /></Field>
                <Field id={`cp-vh${i}`} label="Email (HTML)" error={fe(`variants.${i}.html`)}><textarea id={`cp-vh${i}`} className="input mono text-[13px] min-h-[120px]" spellCheck={false} value={v.html} onChange={(e) => setVariants((x) => x.map((y, j) => (j === i ? { ...y, html: e.target.value } : y)))} /></Field>
              </div>))}
            {variants.length > 0 && <div className="grid sm:grid-cols-3 gap-2">
              <Field id="cp-abp" label="Test on (% of the list)"><input id="cp-abp" className="input" type="number" min={5} max={50} value={ab.percent} onChange={(e) => setAb({ ...ab, percent: Number(e.target.value) })} /></Field>
              <Field id="cp-abm" label="Winner by"><select id="cp-abm" className="input" value={ab.metric} onChange={(e) => setAb({ ...ab, metric: e.target.value as "clicks" })}><option value="clicks">Click rate</option><option value="opens">Open rate</option></select></Field>
              <Field id="cp-abw" label="Decide after (hours)"><input id="cp-abw" className="input" type="number" min={0.5} max={168} step={0.5} value={ab.waitHours} onChange={(e) => setAb({ ...ab, waitHours: Number(e.target.value) })} /></Field>
            </div>}
            {variants.length > 0 && ab.metric === "opens" && <span className="text-[12px] faint">Some mail apps load images automatically, so open rates run high. Clicks are the more reliable signal.</span>}
            {variants.length > 0 && !track && <span className="text-[13px] tone-warn">A/B tests need opens and clicks counted to choose a winner.</span>}
          </div>
          {err && !err.fields.length && <div role="alert" className="text-[14px] tone-danger">{err.message}</div>}
          <div className="flex gap-2"><button className="btn btn-primary" type="submit" disabled={busy || noSenders || noLists || (variants.length > 0 && !track)}>{busy ? "Saving…" : "Save draft"}</button><button type="button" className="btn" onClick={() => onDone(null)}>Cancel</button></div>
        </div>
        <div className="glass p-4 grid gap-2 content-start">
          <div className="flex items-center gap-2"><b className="flex-1">Preview</b>
            {variants.length > 0 && <div className="flex gap-1" role="group" aria-label="Version shown">{[0, ...variants.map((_, i) => i + 1)].map((i) => <button key={i} type="button" className="btn btn-sm" aria-pressed={shown === i} onClick={() => setShown(i)}>{LETTERS[i]}</button>)}</div>}</div>
          <span className="text-[13px] muted">Subject: {fillSample(shownV.subject, false) || "(no subject)"} · shown with sample values for Anita Rao</span>
          <iframe title="Email preview" sandbox="" srcDoc={preview} className="w-full rounded-[12px] bg-white" style={{ height: 520, border: "1px solid var(--border)" }} />
        </div>
      </div>
    </form>
  );
}

function Detail({ id, canManage, sendingOn, onBack, onEdit, onOpen }: { id: string; canManage: boolean; sendingOn: boolean; onBack: () => void; onEdit: (c: Campaign) => void; onOpen: (id: string) => void }) {
  const { orgId, me } = useSession();
  const { notify } = useStore();
  const [c, setC] = useState<Campaign | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [testTo, setTestTo] = useState(me?.email ?? "");
  const [at, setAt] = useState("");
  const [localMode, setLocalMode] = useState(false);
  const [fallbackTz, setFallbackTz] = useState(myZone());
  const [testVersion, setTestVersion] = useState("A");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmSend, setConfirmSend] = useState(false);
  const load = useCallback(async () => { try { setC(await api<Campaign>("GET", `/orgs/${orgId}/campaigns/${id}`)); } catch (e) { setErr(errText(e)); } }, [orgId, id]);
  useEffect(() => { void load(); }, [load]);
  const live = c && (c.status === "scheduled" || c.status === "sending" || (c.status === "sent" && c.stats.waiting > 0));
  useEffect(() => { if (!live) return; const t = setInterval(() => void load(), 5000); return () => clearInterval(t); }, [live, load]);

  const act = async (name: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(name); setErr(null);
    try { const r = await fn(); if (done) notify(done); if (r && typeof r === "object" && "stats" in r) setC(r as Campaign); else await load(); }
    catch (e) { setErr(errText(e)); } finally { setBusy(null); setConfirmSend(false); }
  };
  if (!c) return <div className="mt-4">{err ? <div role="alert" className="glass p-4 tone-danger">{err}</div> : <div className="glass p-6 muted" role="status">Loading…</div>}</div>;
  const s = c.stats;
  const base = `/orgs/${orgId}/campaigns/${c.id}`;
  return (
    <div className="grid gap-4 mt-4">
      <div className="flex items-center gap-2 flex-wrap">
        <button className="btn btn-sm" onClick={onBack}><ArrowLeft size={14} /> All campaigns</button>
        <h2 className="text-[22px] font-extrabold m-0 flex-1 break-words">{c.name}</h2>
        <span className={`chip ${STATUS[c.status][1]}`}>{c.status === "sending" && <span className="dot dot-live" />}{STATUS[c.status][0]}</span>
      </div>
      <div className="text-[14px] muted">“{c.subject}” · from {c.from_name} &lt;{c.from_email}&gt; · to {c.list_name ?? "(list deleted)"}{c.segment_name ? `, segment “${c.segment_name}”` : ""}
        {c.local_send_at ? <> · at {c.local_send_at.replace("T", " ")} in each person's time zone (no zone: {c.fallback_timezone})</> : c.status === "scheduled" && <> · sends {when(c.scheduled_at)}</>}{c.started_at && <> · started {when(c.started_at)}</>}</div>
      {err && <div role="alert" className="glass p-3 tone-danger text-[14px]">{err}</div>}
      {c.held_at && <div role="alert" className="glass p-4 flex gap-3 items-start tone-danger flex-wrap"><b>On hold by SampMail's safety check.</b><span className="flex-1 text-[14px]">{c.held_reason} Emails still waiting are parked. Clean the list, then let it carry on, or cancel the rest.</span>
        {canManage && <button className="btn btn-sm" disabled={!!busy} onClick={() => act("resume", () => api("POST", `/orgs/${orgId}/campaigns/${c.id}/resume`), "It carries on.")}>Let it carry on</button>}</div>}
      {c.status === "draft" && <Forecast campaignId={c.id} refreshKey={c.updated_at} />}

      <div className="glass p-4 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-4 text-[13px]" aria-label="Results">
        <Stat n={s.audience} label="subscribed now" /><Stat n={s.queued} label="emails made" /><Stat n={s.waiting} label="waiting" /><Stat n={s.accepted} label="accepted by relay" tone="tone-ok" />
        <Stat n={s.bounced} label="bounced" tone={s.bounced ? "tone-danger" : ""} /><Stat n={s.complained} label="marked spam" tone={s.complained ? "tone-danger" : ""} />
        <Stat n={s.unsubscribed} label="unsubscribed" /><Stat n={s.suppressed + s.failed + s.cancelled} label="not sent" />
        {c.track && <><div><div className="font-bold text-[16px]">{fmt(s.opened)} <span className="text-[12px] muted font-normal">{pct(s.openRate)}</span></div><div className="faint">opened</div></div>
          <div><div className="font-bold text-[16px]">{fmt(s.clicked)} <span className="text-[12px] muted font-normal">{pct(s.clickRate)}</span></div><div className="faint">clicked</div></div></>}
      </div>
      <p className="text-[12px] faint m-0">“Accepted by relay” means the mail server took the email, not that it reached the inbox. Bounces and spam reports arrive later. {c.track ? "Opens count people whose mail app loaded images (some load them automatically); clicks are the firmer signal." : "Opens and clicks aren't counted for this campaign."}</p>
      {!!c.variants?.length && <AbPanel c={c} canManage={canManage} busy={!!busy} onChoose={(v) => act("win", () => api("POST", `${base}/winner`, { version: v }), `Version ${v} chosen. Everyone else gets it.`)} />}

      {canManage && (
        <div className="glass p-4 grid gap-3">
          {c.status === "draft" && <>
            <div className="flex gap-2 flex-wrap">
              <button className="btn" onClick={() => onEdit(c)}><Pencil size={14} /> Edit</button>
              <button className="btn" disabled={!!busy} onClick={() => act("dup", async () => { const n = await api<Campaign>("POST", `${base}/duplicate`); onOpen(n.id); return n; }, "Copied as a new draft.")}><Copy size={14} /> Duplicate</button>
              <button className="btn" disabled={!!busy} onClick={() => act("del", async () => { await api("DELETE", base); onBack(); }, "Draft deleted.")}><Trash2 size={14} /> Delete draft</button>
            </div>
            <form className="flex gap-2 flex-wrap items-end" onSubmit={(e) => { e.preventDefault(); void act("test", () => api("POST", `${base}/test`, { to: testTo, version: testVersion }), `Test sent to ${testTo}.`); }}>
              <Field id="cp-test" label="Send a test to"><input id="cp-test" className="input" type="email" value={testTo} onChange={(e) => setTestTo(e.target.value)} /></Field>
              {!!c.variants?.length && <Field id="cp-tv" label="Version"><select id="cp-tv" className="input" value={testVersion} onChange={(e) => setTestVersion(e.target.value)}>{LETTERS.slice(0, c.variants.length + 1).map((l) => <option key={l}>{l}</option>)}</select></Field>}
              <button className="btn" type="submit" disabled={!!busy || !testTo}><Send size={14} /> {busy === "test" ? "Sending…" : "Send test"}</button>
            </form>
            <div className="flex gap-2 flex-wrap items-end">
              {!confirmSend ? <button className="btn btn-primary" disabled={!sendingOn || !!busy} onClick={() => setConfirmSend(true)}><Send size={14} /> Send now…</button> : (
                <span role="alert" className="flex gap-2 items-center flex-wrap"><b>Send to {fmt(s.audience)} people on “{c.list_name}”?</b>
                  <button className="btn btn-primary" onClick={() => act("send", () => api("POST", `${base}/schedule`, {}), "Sending started.")}>Yes, send now</button>
                  <button className="btn" onClick={() => setConfirmSend(false)}>No</button></span>)}
              <span className="faint text-[13px]">or</span>
              <Field id="cp-at" label={localMode ? "At this time in each person's time zone" : "Schedule for"}><input id="cp-at" className="input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></Field>
              {localMode && <Field id="cp-tz" label="For people without a time zone"><input id="cp-tz" className="input w-[200px]" value={fallbackTz} onChange={(e) => setFallbackTz(e.target.value)} /></Field>}
              <button className="btn" disabled={!sendingOn || !at || !!busy} onClick={() => act("sched", () => api("POST", `${base}/schedule`, localMode ? { localTime: at.slice(0, 16), fallbackTimezone: fallbackTz } : { at: new Date(at).toISOString() }), "Scheduled.")}><CalendarClock size={14} /> Schedule</button>
            </div>
            {!c.variants?.length && <label className="flex gap-2 items-start text-[14px]"><input type="checkbox" checked={localMode} onChange={(e) => setLocalMode(e.target.checked)} />
              <span><Globe2 size={14} className="inline" aria-hidden="true" /> Send by time zone: everyone gets it at this local time (time zones come from the contact's “timezone” column)</span></label>}
          </>}
          {c.status === "scheduled" && <div className="flex gap-2 flex-wrap">
            <button className="btn" disabled={!!busy} onClick={() => act("unsched", () => api("POST", `${base}/unschedule`), "Back to draft.")}>Unschedule and edit</button>
            <button className="btn" disabled={!!busy} onClick={() => act("cancel", () => api("POST", `${base}/cancel`), "Cancelled.")}><X size={14} /> Cancel</button></div>}
          {(c.status === "sending" || (c.status === "sent" && s.waiting > 0)) && <div className="flex gap-2 flex-wrap items-center">
            <button className="btn" disabled={!!busy} onClick={() => act("cancel", () => api("POST", `${base}/cancel`), "Cancelled. Emails still waiting won't be sent.")}><X size={14} /> Cancel the rest</button>
            <span className="text-[13px] faint">Emails already accepted by the relay can't be recalled.</span></div>}
          {c.status !== "draft" && <div><button className="btn" disabled={!!busy} onClick={() => act("dup", async () => { const n = await api<Campaign>("POST", `${base}/duplicate`); onOpen(n.id); return n; }, "Copied as a new draft.")}><Copy size={14} /> Duplicate as new draft</button></div>}
        </div>
      )}
    </div>
  );
}

function AbPanel({ c, canManage, busy, onChoose }: { c: Campaign; canManage: boolean; busy: boolean; onChoose: (v: string) => void }) {
  const n = (c.variants?.length ?? 0) + 1;
  const rows = LETTERS.slice(0, n).map((v) => ({ v, ...(c.stats.versions?.find((x) => x.variant === v) ?? { made: 0, handed_over: 0, opened: 0, clicked: 0 }) }));
  const rate = (r: { handed_over: number; opened: number; clicked: number }) => (r.handed_over ? (c.ab_metric === "opens" ? r.opened : r.clicked) / r.handed_over : null);
  const best = Math.max(...rows.map((r) => rate(r) ?? 0));
  const deciding = !c.winner && (c.status === "sending" || c.status === "scheduled");
  return (
    <section className="glass p-4 grid gap-3" aria-label="A/B test">
      <div className="flex items-center gap-2 flex-wrap"><FlaskConical size={16} aria-hidden="true" /><b className="flex-1">A/B test · {c.ab_test_percent}% of the list, winner by {c.ab_metric === "opens" ? "open" : "click"} rate</b>
        {c.winner ? <span className="chip tone-ok"><Trophy size={12} /> Version {c.winner} won{c.ab_result?.chosenBy ? ` (chosen by ${c.ab_result.chosenBy})` : ""}</span>
          : c.ab_decide_at ? <span className="chip tone-info">Winner chosen {when(c.ab_decide_at)}</span> : c.status === "sending" ? <span className="chip tone-warn">Sending the test group ({fmt(c.ab_test_size ?? 0)})</span> : null}</div>
      <div className="overflow-x-auto"><table className="w-full text-[14px]">
        <thead><tr className="text-left faint text-[12px]"><th className="py-1 pr-3">Version</th><th className="py-1 pr-3">Subject</th><th className="py-1 pr-3">Sent</th><th className="py-1 pr-3">Opened</th><th className="py-1 pr-3">Clicked</th><th /></tr></thead>
        <tbody>{rows.map((r, i) => {
          const subject = i === 0 ? c.subject : c.variants![i - 1].subject;
          return (<tr key={r.v} className="border-t border-[var(--border)]">
            <td className="py-2 pr-3"><b>{r.v}</b>{(c.winner === r.v || (!c.winner && r.handed_over > 0 && rate(r) === best && best > 0)) && <Trophy size={12} className="inline ml-1 tone-ok" aria-label={c.winner ? "winner" : "leading"} />}</td>
            <td className="py-2 pr-3 break-words">{subject}</td><td className="py-2 pr-3">{fmt(r.made)}</td>
            <td className="py-2 pr-3">{fmt(r.opened)} <span className="muted text-[12px]">{pct(r.handed_over ? r.opened / r.handed_over : null)}</span></td>
            <td className="py-2 pr-3">{fmt(r.clicked)} <span className="muted text-[12px]">{pct(r.handed_over ? r.clicked / r.handed_over : null)}</span></td>
            <td className="py-2 text-right">{canManage && deciding && c.status === "sending" && <button className="btn btn-sm" disabled={busy} onClick={() => onChoose(r.v)}>Send {r.v} to the rest</button>}</td>
          </tr>);
        })}</tbody></table></div>
      {deciding && <span className="text-[12px] faint">Rates count emails the relay accepted. The test group is a random {c.ab_test_percent}% of the list; everyone else gets the winner once it's chosen.</span>}
    </section>
  );
}

/* ───────────────────────── Lists ───────────────────────── */

function ListsTab({ canManage }: { canManage: boolean }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [lists, setLists] = useState<ContactList[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [nameErr, setNameErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { const l = await api<ContactList[]>("GET", `/orgs/${orgId}/lists`); setLists(l); setSel((s) => (s && l.some((x) => x.id === s) ? s : l[0]?.id ?? null)); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  const create = async (e: FormEvent) => {
    e.preventDefault(); setNameErr(null);
    try { const l = await api<ContactList>("POST", `/orgs/${orgId}/lists`, { name }); setName(""); notify(`List “${l.name}” created.`); await load(); setSel(l.id); }
    catch (x) { const a = x as ApiError; setNameErr(a.fields[0]?.problem ?? a.message); }
  };
  const list = lists?.find((l) => l.id === sel) ?? null;
  return (
    <div className="grid lg:grid-cols-[300px_1fr] gap-4 mt-4">
      <div className="grid gap-3 content-start">
        {canManage && <form className="glass p-3 grid gap-2" onSubmit={create}>
          <Field id="ls-new" label="New list" error={nameErr ?? undefined}><input id="ls-new" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Panel members" /></Field>
          <button className="btn btn-sm justify-self-start" type="submit" disabled={!name.trim()}><Plus size={14} /> Create list</button>
        </form>}
        {err && <div role="alert" className="glass p-3 tone-danger">{err}</div>}
        {lists === null && !err && <div className="glass p-4 muted" role="status">Loading lists…</div>}
        {lists?.length === 0 && <div className="glass p-4 muted text-[14px]">No lists yet.</div>}
        {lists?.map((l) => (
          <button key={l.id} className="glass lum-border p-4 text-left cursor-pointer grid gap-1" style={{ borderColor: sel === l.id ? "var(--accent-2)" : undefined }} aria-pressed={sel === l.id} onClick={() => setSel(l.id)}>
            <b className="break-words">{l.name}</b><span className="text-[13px] muted">{fmt(l.subscribed)} subscribed · {fmt(l.unsubscribed)} unsubscribed</span>
          </button>))}
      </div>
      {list && <ListDetail key={list.id} list={list} canManage={canManage} onChanged={load} onDeleted={() => { setSel(null); void load(); }} />}
    </div>
  );
}

function ListDetail({ list, canManage, onChanged, onDeleted }: { list: ContactList; canManage: boolean; onChanged: () => void; onDeleted: () => void }) {
  const { orgId } = useSession();
  const { notify } = useStore();
  const [q, setQ] = useState(""); const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"" | "subscribed" | "unsubscribed">("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ total: number; pageSize: number; members: Member[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [panel, setPanel] = useState<"none" | "add" | "import">("none");
  const [confirmDel, setConfirmDel] = useState(false);
  const base = `/orgs/${orgId}/lists/${list.id}`;
  const load = useCallback(async () => {
    try { setData(await api("GET", `${base}/members?page=${page}${query ? `&q=${encodeURIComponent(query)}` : ""}${status ? `&status=${status}` : ""}`)); setErr(null); } catch (e) { setErr(errText(e)); }
  }, [base, page, query, status]);
  useEffect(() => { void load(); }, [load]);
  const refresh = () => { void load(); onChanged(); };
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const run = async (fn: () => Promise<unknown>, done: string) => { try { await fn(); notify(done); refresh(); } catch (e) { setErr(errText(e)); } };
  return (
    <section className="glass p-4 grid gap-3 content-start min-w-0" aria-label={`List ${list.name}`}>
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="text-[20px] font-bold m-0 flex-1 basis-full sm:basis-auto break-words flex items-center gap-2"><Users size={18} aria-hidden="true" className="shrink-0" />{list.name}</h2>
        {canManage && <>
          <button className="btn btn-sm" onClick={() => setPanel(panel === "add" ? "none" : "add")}><Plus size={14} /> Add a person</button>
          <button className="btn btn-sm" onClick={() => setPanel(panel === "import" ? "none" : "import")}><FileUp size={14} /> Import CSV</button>
          {!confirmDel ? <button className="btn btn-sm" onClick={() => setConfirmDel(true)}><Trash2 size={14} /> Delete list</button> : (
            <span className="flex gap-1 items-center"><span className="text-[13px]">Delete it and its contacts?</span>
              <button className="btn btn-sm" onClick={() => run(async () => { await api("DELETE", base); onDeleted(); }, `List “${list.name}” deleted.`)}>Delete</button>
              <button className="btn btn-sm" onClick={() => setConfirmDel(false)}>Keep</button></span>)}
        </>}
      </div>
      {panel === "add" && <AddPerson base={base} onDone={(ok) => { if (ok) refresh(); setPanel("none"); }} />}
      {panel === "import" && <ImportCsv base={base} onDone={(ok) => { if (ok) refresh(); }} onClose={() => setPanel("none")} />}
      {err && <div role="alert" className="text-[14px] tone-danger">{err}</div>}
      <div className="flex gap-2 flex-wrap">
        <form role="search" className="flex gap-1 flex-1 min-w-[220px]" onSubmit={(e) => { e.preventDefault(); setPage(1); setQuery(q.trim()); }}>
          <label htmlFor="ls-q" className="sr-only">Search people</label>
          <input id="ls-q" className="input flex-1" placeholder="Search by email or name" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="btn btn-sm" type="submit" aria-label="Search people"><Search size={14} /></button>
        </form>
        <label htmlFor="ls-status" className="sr-only">Show</label>
        <select id="ls-status" className="input" value={status} onChange={(e) => { setPage(1); setStatus(e.target.value as typeof status); }}>
          <option value="">Everyone</option><option value="subscribed">Subscribed</option><option value="unsubscribed">Unsubscribed</option>
        </select>
      </div>
      {data === null ? <span className="muted" role="status">Loading…</span> : data.members.length === 0 ? <span className="muted">{query || status ? "Nobody matches." : "Nobody in this list yet. Add people or import a CSV."}</span> : (
        <div className="overflow-x-auto">
          <table className="w-full text-[14px]">
            <thead><tr className="text-left faint text-[12px]"><th className="py-1 pr-3">Person</th><th className="py-1 pr-3">Status</th><th className="py-1 pr-3 hidden md:table-cell">Consent source</th><th className="py-1" /></tr></thead>
            <tbody>{data.members.map((m) => (
              <tr key={m.id} className="border-t border-[var(--border)]">
                <td className="py-2 pr-3"><div className="break-all">{m.email}</div>{m.name && <div className="text-[12px] muted">{m.name}</div>}
                  {(m.timezone || Object.keys(m.attributes ?? {}).length > 0) && <div className="text-[11px] faint break-words">{[m.timezone, ...Object.entries(m.attributes ?? {}).slice(0, 4).map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join(" · ")}</div>}</td>
                <td className="py-2 pr-3 whitespace-nowrap">{m.status === "subscribed" ? <span className="chip tone-ok">Subscribed</span> : <span className="chip">Unsubscribed {when(m.unsubscribed_at)}</span>}
                  {m.suppressed && <span className="chip tone-warn ml-1" title="Not emailed: on the suppression list">Suppressed ({m.suppressed.replace("_", " ")})</span>}</td>
                <td className="py-2 pr-3 text-[12px] muted hidden md:table-cell">{m.source}</td>
                <td className="py-2 text-right whitespace-nowrap">{canManage && <>
                  {m.status === "subscribed" && <button className="icon-btn" aria-label={`Unsubscribe ${m.email}`} title="Unsubscribe" onClick={() => run(() => api("POST", `${base}/members/${m.id}/status`, { status: "unsubscribed" }), `${m.email} unsubscribed.`)}><UserMinus size={14} /></button>}
                  <button className="icon-btn" aria-label={`Remove ${m.email}`} title="Remove from list" onClick={() => run(() => api("DELETE", `${base}/members/${m.id}`), `${m.email} removed.`)}><Trash2 size={14} /></button>
                </>}</td>
              </tr>))}</tbody>
          </table>
        </div>)}
      {data && pages > 1 && <div className="flex items-center gap-2 justify-between text-[13px]">
        <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button><span className="muted">Page {page} of {pages} · {fmt(data.total)} people</span>
        <button className="btn btn-sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button></div>}
    </section>
  );
}

function AddPerson({ base, onDone }: { base: string; onDone: (ok: boolean) => void }) {
  const { notify } = useStore();
  const [f, setF] = useState({ email: "", name: "", consent: false });
  const [err, setErr] = useState<ApiError | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      const r = await api<{ added: number; keptUnsubscribed: number }>("POST", `${base}/members`, f);
      notify(r.added ? `${f.email} added.` : r.keptUnsubscribed ? `${f.email} unsubscribed earlier, so they stay unsubscribed.` : `${f.email} is already in this list.`); onDone(true);
    } catch (x) { setErr(x as ApiError); }
  };
  const fe = (k: string) => err?.fields.find((x) => x.field === k)?.problem;
  return (
    <form className="rounded-[14px] p-3 grid gap-2" style={{ background: "var(--surface)" }} onSubmit={submit} noValidate>
      <div className="grid sm:grid-cols-2 gap-2">
        <Field id="ap-email" label="Email" error={fe("email")}><input id="ap-email" className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
        <Field id="ap-name" label="Name (optional)"><input id="ap-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
      </div>
      <label className="flex gap-2 items-start text-[14px]"><input type="checkbox" checked={f.consent} onChange={(e) => setF({ ...f, consent: e.target.checked })} /> This person agreed to get email from us.</label>
      {fe("consent") && <span className="text-[13px] tone-danger">{fe("consent")}</span>}
      {err && !err.fields.length && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
      <div className="flex gap-2"><button className="btn btn-sm btn-primary" type="submit" disabled={!f.email}>Add</button><button type="button" className="btn btn-sm" onClick={() => onDone(false)}>Cancel</button></div>
    </form>
  );
}

function ImportCsv({ base, onDone, onClose }: { base: string; onDone: (ok: boolean) => void; onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const [res, setRes] = useState<{ added: number; alreadyInList: number; keptUnsubscribed: number; invalid: number; invalidExamples: { line: number; value: string }[] } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); if (!file) return; setBusy(true); setErr(null); setRes(null);
    try {
      if (file.size > 5_000_000) throw new ApiError(400, "too_big", "Files up to 5 MB. Split bigger files.");
      const csv = await file.text();
      setRes(await api("POST", `${base}/import`, { csv, fileName: file.name, consent })); onDone(true);
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const fe = (k: string) => err?.fields.find((x) => x.field === k)?.problem;
  return (
    <form className="rounded-[14px] p-3 grid gap-2" style={{ background: "var(--surface)" }} onSubmit={submit} noValidate>
      <span className="text-[13px] muted">A CSV with an <b>email</b> column, and optionally <b>name</b> (or first name and last name) and <b>timezone</b> (like Asia/Kolkata). Every other column (country, city, plan …) becomes a contact field for segments and {"{{field_…}}"} placeholders. Up to 50,000 rows and 5 MB. People who unsubscribed from this list stay unsubscribed.</span>
      <label htmlFor="im-file" className="text-[14px]">CSV file</label>
      <input id="im-file" type="file" accept=".csv,text/csv,text/plain" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setRes(null); }} />
      <label className="flex gap-2 items-start text-[14px]"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> Everyone in this file agreed to get email from us, and I can show where that consent came from.</label>
      {fe("consent") && <span className="text-[13px] tone-danger">{fe("consent")}</span>}
      {err && !err.fields.length && <span role="alert" className="text-[13px] tone-danger">{err.message}</span>}
      {res && <div role="status" className="text-[14px] grid gap-1">
        <b>{fmt(res.added)} added{res.alreadyInList ? `, ${fmt(res.alreadyInList)} were already in the list` : ""}{res.keptUnsubscribed ? `, ${fmt(res.keptUnsubscribed)} stayed unsubscribed` : ""}.</b>
        {res.invalid > 0 && <span className="tone-warn">{fmt(res.invalid)} rows skipped (not a valid email): {res.invalidExamples.map((x) => `line ${x.line} “${x.value}”`).join(", ")}{res.invalid > res.invalidExamples.length ? " …" : ""}</span>}
      </div>}
      <div className="flex gap-2"><button className="btn btn-sm btn-primary" type="submit" disabled={!file || busy}>{busy ? "Importing…" : "Import"}</button><button type="button" className="btn btn-sm" onClick={onClose}>Close</button></div>
    </form>
  );
}
