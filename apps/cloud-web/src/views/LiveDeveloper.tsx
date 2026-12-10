"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Activity, Beaker, CircleCheck, CircleX, Clock, FlaskConical, Gauge, Monitor, Moon, ImageOff, Play, RefreshCw, Route, Search, Smartphone, Trash2, Webhook } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, can, type MailModule, type MailTemplate } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";

/**
 * Developer Centre (live): preflight scanner and rendering lab, end-to-end trace, transactional simulator,
 * failed-event replay and SLA monitoring. Everything here reads and changes real records through the API.
 */

type Tab = "preflight" | "trace" | "simulator" | "replay" | "sla";
type Level = "good" | "info" | "warn" | "danger";
interface Finding { id: string; area: string; level: Level; message: string; fix?: string }
interface Compat { client: string; name: string; width: number; status: "ok" | "partial" | "issues" | "unknown"; unsupported: { feature: string; notes: string[] }[]; partial: { feature: string; notes: string[] }[]; note?: string }
interface PreflightResult { score: number; verdict: "ready" | "review" | "fix"; subject: string; sizeBytes: number; findings: Finding[]; spam: { score: number; required: number; action: string; symbols: { name: string; score: number; description: string }[] } | null; spamFilter: boolean; compatibility: Compat[]; html: string }

const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const LEVEL: Record<Level, { tone: string; label: string }> = { danger: { tone: "tone-danger", label: "Fix" }, warn: { tone: "tone-warn", label: "Review" }, info: { tone: "tone-info", label: "Note" }, good: { tone: "tone-ok", label: "Good" } };
const AREA: Record<string, string> = { content: "Content", links: "Links", images: "Images", compatibility: "Mail apps", sender: "Sender domain", spam: "Spam filters", accessibility: "Accessibility" };
const when = (s: string | null | undefined) => (s ? new Date(s).toLocaleString() : "—");
const ms = (n: number | null | undefined) => (n === null || n === undefined ? "—" : n < 1000 ? `${n} ms` : n < 120_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n / 60_000)} min`);

function useModules() {
  const { orgId } = useSession();
  const [mods, setMods] = useState<MailModule[]>([]);
  useEffect(() => { if (orgId) api<MailModule[]>("GET", `/orgs/${orgId}/modules`).then(setMods).catch(() => setMods([])); }, [orgId]);
  return mods;
}

function Alert({ err }: { err: ApiError | string | null }) {
  if (!err) return null;
  const text = typeof err === "string" ? err : err.fields.length ? err.fields.map((f) => f.problem).join(" ") : err.message;
  return <div role="alert" className="p-3 rounded-[12px] border tone-danger text-[14px]" style={{ borderColor: "currentColor" }}>{text}</div>;
}

export function LiveDeveloper() {
  const [tab, setTab] = useState<Tab>("preflight");
  const mods = useModules();
  const TABS: [Tab, string, typeof Gauge][] = [["preflight", "Preflight and rendering", Gauge], ["trace", "Trace a message", Route], ["simulator", "Simulator", FlaskConical], ["replay", "Replay failures", RefreshCw], ["sla", "SLA monitoring", Activity]];
  return (
    <div className="p-6 max-w-[1280px] mx-auto">
      <div className="flex items-center gap-2 mb-1"><h1 className="text-[32px] font-extrabold">Developer Centre</h1><InfoButton id="developer" /></div>
      <p className="muted m-0 mb-4 max-w-[860px]">Check an email before it goes out, follow any message from your app&apos;s request to your webhook, test every outcome with a sandbox key, send failures again once they&apos;re fixed, and watch the service levels you promise.</p>
      <div className="tabs mb-5" role="tablist" aria-label="Developer tools">
        {TABS.map(([k, l, Icon]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}><Icon size={14} /> {l}</button>)}
      </div>
      {tab === "preflight" && <Preflight mods={mods} />}
      {tab === "trace" && <Trace />}
      {tab === "simulator" && <Simulator mods={mods} />}
      {tab === "replay" && <Replay mods={mods} />}
      {tab === "sla" && <Sla mods={mods} />}
    </div>
  );
}

/* ───────────── Preflight scanner and rendering lab ───────────── */

const SAMPLE = `<!doctype html>
<html lang="en"><body style="margin:0;background:#f4f6fb;font-family:Arial,sans-serif">
<table role="presentation" width="100%" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px">
<tr><td style="padding:24px">
<h1 style="font-size:22px;margin:0 0 12px">Your order has shipped</h1>
<p style="font-size:15px;line-height:1.5">Hi {{name}}, your parcel is on its way.</p>
<p><a href="https://example.com/track" style="background:#315cf5;color:#ffffff;padding:12px 18px;border-radius:8px;text-decoration:none;display:inline-block">Track your parcel</a></p>
</td></tr></table></body></html>`;

function parseVars(s: string): Record<string, string> | undefined {
  const lines = s.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return undefined;
  return Object.fromEntries(lines.map((l) => { const i = l.indexOf("="); return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
}

function Preflight({ mods }: { mods: MailModule[] }) {
  const { orgId } = useSession();
  const [f, setF] = useState({ moduleId: "", template: "", subject: "Your order has shipped", html: SAMPLE, purpose: "transactional" as "transactional" | "marketing", vars: "name=Anita", checkLinks: false });
  const [templates, setTemplates] = useState<MailTemplate[]>([]);
  const [res, setRes] = useState<PreflightResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  useEffect(() => {
    if (!f.moduleId) { setTemplates([]); return; }
    api<MailTemplate[]>("GET", `/orgs/${orgId}/modules/${f.moduleId}/templates`).then(setTemplates).catch(() => setTemplates([]));
  }, [orgId, f.moduleId]);
  const run = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      setRes(await api<PreflightResult>("POST", `/orgs/${orgId}/preflight`, {
        purpose: f.purpose, checkLinks: f.checkLinks, vars: parseVars(f.vars), ...(f.moduleId ? { moduleId: f.moduleId } : {}),
        ...(f.template ? { template: f.template } : { subject: f.subject, html: f.html }),
      }));
    } catch (x) { setErr(x as ApiError); } finally { setBusy(false); }
  };
  const groups = useMemo(() => {
    const g = new Map<string, Finding[]>();
    for (const x of res?.findings ?? []) g.set(x.area, [...(g.get(x.area) ?? []), x]);
    return [...g];
  }, [res]);
  return (
    <div className="grid lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-5 items-start">
      <form onSubmit={run} className="glass p-5 grid gap-3" aria-label="Email to check">
        <h2 className="text-[18px] font-bold flex items-center gap-2"><Gauge size={18} /> Preflight scanner</h2>
        <div className="grid sm:grid-cols-2 gap-2">
          <label className="grid gap-1 text-[13px]">Sender (checks its domain too)
            <select id="pf-module" className="input" value={f.moduleId} onChange={(e) => setF({ ...f, moduleId: e.target.value, template: "" })}><option value="">None</option>{mods.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.from_email})</option>)}</select></label>
          <label className="grid gap-1 text-[13px]">Saved template
            <select id="pf-template" className="input" value={f.template} onChange={(e) => setF({ ...f, template: e.target.value })} disabled={!f.moduleId}><option value="">Paste HTML instead</option>{templates.map((t) => <option key={t.slug} value={t.slug}>{t.slug}</option>)}</select></label>
        </div>
        {!f.template && <>
          <label className="grid gap-1 text-[13px]">Subject<input id="pf-subject" className="input" value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></label>
          <label className="grid gap-1 text-[13px]">HTML<textarea id="pf-html" className="input mono text-[12px]" rows={12} value={f.html} onChange={(e) => setF({ ...f, html: e.target.value })} spellCheck={false} /></label>
        </>}
        <label className="grid gap-1 text-[13px]">Sample values, one per line (name=value)<textarea id="pf-vars" className="input mono text-[12px]" rows={2} value={f.vars} onChange={(e) => setF({ ...f, vars: e.target.value })} /></label>
        <div className="tabs" role="radiogroup" aria-label="Kind of email">{(["transactional", "marketing"] as const).map((p) => <button type="button" key={p} role="radio" aria-checked={f.purpose === p} aria-selected={f.purpose === p} className="tab" onClick={() => setF({ ...f, purpose: p })}>{p === "transactional" ? "App email" : "Campaign (bulk)"}</button>)}</div>
        <label className="flex items-center gap-2 text-[13px]"><input id="pf-links" type="checkbox" checked={f.checkLinks} onChange={(e) => setF({ ...f, checkLinks: e.target.checked })} /> Also open every link to check it works (up to 25)</label>
        <Alert err={err} />
        <button className="btn btn-primary" disabled={busy}>{busy ? "Checking…" : "Check this email"}</button>
      </form>

      <div className="grid gap-5">
        {!res ? <section className="glass p-5 muted text-[14px]">Results appear here: a score, what to fix first, the spam filter&apos;s view, and how each mail app will show it.</section> : <>
          <section className="glass p-5 grid gap-3" aria-live="polite" aria-label="Preflight result">
            <div className="flex items-center gap-4 flex-wrap">
              <div className="text-[44px] font-extrabold leading-none" aria-label={`Score ${res.score} out of 100`}>{res.score}<span className="text-[16px] muted">/100</span></div>
              <span className={`chip ${res.verdict === "ready" ? "tone-ok" : res.verdict === "review" ? "tone-warn" : "tone-danger"}`}>{res.verdict === "ready" ? "Ready to send" : res.verdict === "review" ? "Worth a look" : "Fix before sending"}</span>
              <span className="text-[13px] muted">{(res.sizeBytes / 1024).toFixed(1)} KB · “{res.subject}”</span>
            </div>
            {res.spam ? (
              <div className="rounded-[12px] border border-[var(--border)] p-3 text-[13px]" style={{ background: "var(--surface)" }}>
                <b>Spam filter (Rspamd):</b> {res.spam.score.toFixed(1)} of {res.spam.required.toFixed(1)}, it would <b>{res.spam.action}</b>.
                {res.spam.symbols.filter((s) => s.score > 0).length > 0 && <ul className="m-0 mt-1 pl-5">{res.spam.symbols.filter((s) => s.score > 0).slice(0, 6).map((s) => <li key={s.name}><span className="mono">{s.name}</span> +{s.score.toFixed(1)}{s.description ? ` · ${s.description}` : ""}</li>)}</ul>}
              </div>
            ) : !res.spamFilter && <p className="text-[12px] faint m-0">No spam filter is connected to this server, so there&apos;s no Rspamd score. The content checks below still apply.</p>}
            {groups.map(([area, xs]) => (
              <div key={area}>
                <h3 className="text-[14px] font-bold mb-1">{AREA[area] ?? area}</h3>
                <ul className="m-0 p-0 grid gap-1.5" style={{ listStyle: "none" }}>
                  {xs.map((x) => <li key={x.id} className="text-[13px] flex gap-2 items-start"><span className={`chip ${LEVEL[x.level].tone} shrink-0`}>{LEVEL[x.level].label}</span><span>{x.message}{x.fix && <span className="muted"> {x.fix}</span>}</span></li>)}
                </ul>
              </div>
            ))}
          </section>
          <RenderingLab html={res.html} compat={res.compatibility} />
        </>}
      </div>
    </div>
  );
}

/** Removes the CSS a mail app ignores, so the preview approximates what that app shows. */
function stripUnsupported(html: string, features: string[]) {
  let out = html;
  for (const f of features) {
    const t = f.trim().toLowerCase();
    if (t.startsWith("@media")) out = out.replace(/@media[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gi, "");
    else if (t === "<style> element" || t === "style element") out = out.replace(/<style[\s\S]*?<\/style>/gi, "");
    else if (/^[a-z-]+:[a-z-]+$/.test(t)) { const [p, v] = t.split(":"); out = out.replace(new RegExp(`(^|[;{"\\s])${p}\\s*:\\s*${v}[^;"}]*;?`, "gi"), "$1"); }
    else if (/^[a-z-]+$/.test(t)) out = out.replace(new RegExp(`(^|[;{"\\s])${t}\\s*:[^;"}]*;?`, "gi"), "$1");
  }
  return out;
}

function RenderingLab({ html, compat }: { html: string; compat: Compat[] }) {
  const [sel, setSel] = useState(compat.find((c) => c.client === "outlook.windows")?.client ?? compat[0]?.client);
  const [dark, setDark] = useState(false);
  const [imagesOff, setImagesOff] = useState(false);
  const c = compat.find((x) => x.client === sel) ?? compat[0];
  const doc = useMemo(() => {
    if (!c) return "";
    let h = stripUnsupported(html, c.unsupported.map((u) => u.feature));
    if (imagesOff) h = h.replace(/<img\b[^>]*>/gi, (tag) => { const alt = /alt\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? ""; return `<span style="display:inline-block;border:1px dashed #9aa3b5;padding:6px;font:12px Arial;color:#5b6478">${alt ? alt.replace(/</g, "&lt;") : "[image]"}</span>`; });
    // Many dark-mode apps invert light backgrounds; this approximates the common full-inversion behaviour.
    const darkCss = dark ? `<style>html{filter:invert(1) hue-rotate(180deg);background:#fff}img{filter:invert(1) hue-rotate(180deg)}</style>` : "";
    return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank">${darkCss}</head><body style="margin:0">${h}</body></html>`;
  }, [html, c, dark, imagesOff]);
  if (!c) return null;
  const counts = { ok: compat.filter((x) => x.status === "ok").length, partial: compat.filter((x) => x.status === "partial").length, issues: compat.filter((x) => x.status === "issues").length };
  return (
    <section className="glass p-5 grid gap-3" aria-label="Rendering lab">
      <h2 className="text-[18px] font-bold flex items-center gap-2"><Monitor size={18} /> Rendering lab</h2>
      <p className="text-[13px] muted m-0">{counts.ok} apps show it as written, {counts.partial} support part of it, {counts.issues} ignore something. From caniemail.com&apos;s support data; the preview removes what the chosen app ignores. It&apos;s an approximation, not a screenshot from inside that app.</p>
      <div className="flex gap-1.5 flex-wrap" role="radiogroup" aria-label="Mail app">
        {compat.map((x) => (
          <button key={x.client} role="radio" aria-checked={x.client === c.client} onClick={() => setSel(x.client)}
            className={`chip ${x.client === c.client ? "tone-info" : ""}`} style={x.client === c.client ? { outline: "2px solid currentColor" } : undefined}>
            {x.status === "ok" ? <CircleCheck size={12} className="tone-ok" /> : x.status === "issues" ? <CircleX size={12} className="tone-danger" /> : <Clock size={12} className="tone-warn" />} {x.name}
          </button>
        ))}
      </div>
      <div className="flex gap-2 flex-wrap items-center text-[13px]">
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={dark} onChange={(e) => setDark(e.target.checked)} /><Moon size={13} /> Dark mode</label>
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={imagesOff} onChange={(e) => setImagesOff(e.target.checked)} /><ImageOff size={13} /> Images blocked</label>
        <span className="muted flex items-center gap-1">{c.width < 500 ? <Smartphone size={13} /> : <Monitor size={13} />} {c.width}px wide</span>
      </div>
      <div className="grid gap-4 items-start">
        <div className="rounded-[14px] border border-[var(--border)] overflow-hidden bg-white" style={{ width: Math.min(c.width, 680), maxWidth: "100%" }}>
          <iframe title={`Preview in ${c.name}`} sandbox="allow-popups" srcDoc={doc} style={{ width: "100%", height: 460, border: 0, display: "block" }} />
        </div>
        <div className="text-[13px] grid gap-2">
          <b>{c.name}</b>
          {c.note && <span className="muted">{c.note}</span>}
          {c.unsupported.length === 0 && c.partial.length === 0 && !c.note && <span className="tone-ok">Everything used here is supported.</span>}
          {c.unsupported.length > 0 && <div><span className="chip tone-danger">Ignored</span><ul className="m-0 mt-1 pl-5">{c.unsupported.map((u) => <li key={u.feature}><span className="mono">{u.feature}</span>{u.notes[0] && <span className="muted"> · {u.notes[0].replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")}</span>}</li>)}</ul></div>}
          {c.partial.length > 0 && <div><span className="chip tone-warn">Partly supported</span><ul className="m-0 mt-1 pl-5">{c.partial.map((u) => <li key={u.feature}><span className="mono">{u.feature}</span>{u.notes[0] && <span className="muted"> · {u.notes[0].replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")}</span>}</li>)}</ul></div>}
        </div>
      </div>
    </section>
  );
}

/* ───────────── End-to-end trace ───────────── */

interface TraceHit { id: string; to_email: string; subject: string; status: string; created_at: string; idempotency_key: string; module_slug: string | null; source: string | null }
interface TraceResult {
  message: { id: string; to: string; subject: string; template: string; status: string; attempts: number; replays: number; createdAt: string; module: { slug: string; name: string } | null; source: string | null; redacted: boolean };
  stages: { id: string; label: string; state: "done" | "waiting" | "failed" | "skipped"; at: string | null; ms: number | null; detail: string }[];
  timings: { handoffMs: number | null; attempts: number; totalMs: number | null };
  events: { type: string; detail: string | null; at: string; ms: number }[];
  webhooks: { id: string; event: string; status: string; attempts: number; replays: number; createdAt: string; lastResponse: string | null; log: { attempt: number; http_status: number | null; response: string; ms: number; at: string }[] }[];
  authentication: { domain: string | null; checks: { id: string; status: string; message: string }[] };
  replay: { possible: boolean; reason: string | null };
}
const STAGE_TONE = { done: "tone-ok", waiting: "tone-info", failed: "tone-danger", skipped: "" } as const;

function Trace() {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<TraceHit[] | null>(null);
  const [t, setT] = useState<TraceResult | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const open = useCallback(async (id: string) => { setErr(null); try { setT(await api<TraceResult>("GET", `/orgs/${orgId}/trace/${id}`)); } catch (x) { setErr(x as ApiError); } }, [orgId]);
  useEffect(() => { const m = /[#&]trace=([0-9a-f-]{36})/.exec(window.location.hash); if (m) void open(m[1]); }, [open]);
  const search = async (e: FormEvent) => {
    e.preventDefault(); setErr(null); setT(null);
    try { const r = await api<TraceHit[]>("GET", `/orgs/${orgId}/trace?q=${encodeURIComponent(q)}`); setHits(r); if (r.length === 1) void open(r[0].id); } catch (x) { setErr(x as ApiError); }
  };
  const replay = async () => {
    if (!t) return;
    try { const r = await api<{ requeued: number }>("POST", `/orgs/${orgId}/messages/replay`, { ids: [t.message.id] }); notify(r.requeued ? "Sent again. Watch it here." : "It couldn't be sent again."); void open(t.message.id); } catch (x) { setErr(x as ApiError); }
  };
  return (
    <div className="grid gap-5">
      <form onSubmit={search} className="glass p-5 flex gap-2 flex-wrap items-end" aria-label="Find a message">
        <label className="grid gap-1 text-[13px] flex-1 min-w-[260px]">Message id, recipient, idempotency key or subject words
          <input id="trace-q" className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="otp-7731-1765302732 or anita@example.com" /></label>
        <button className="btn btn-primary" disabled={q.trim().length < 3}><Search size={14} /> Find</button>
      </form>
      <Alert err={err} />
      {hits && !t && (
        <section className="glass p-5">
          {hits.length === 0 ? <span className="muted">No messages match.</span> : (
            <table className="w-full text-[13px]"><thead><tr className="text-left muted"><th>When</th><th>To</th><th>Subject</th><th>Sender</th><th>Status</th><th /></tr></thead>
              <tbody>{hits.map((h) => <tr key={h.id} className="border-t border-[var(--border)]"><td className="py-1.5">{when(h.created_at)}</td><td>{h.to_email}</td><td>{h.subject}</td><td className="mono">{h.module_slug ?? "—"}</td><td><span className="chip">{h.status}</span></td><td><button className="btn btn-sm" onClick={() => void open(h.id)}>Trace</button></td></tr>)}</tbody></table>
          )}
        </section>
      )}
      {t && (
        <section className="glass p-5 grid gap-4" aria-live="polite" aria-label="Message trace">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-[18px] font-bold m-0">{t.message.subject}</h2><span className="chip">{t.message.status}</span>
            <span className="text-[13px] muted">to {t.message.to}{t.message.module ? ` · ${t.message.module.name}` : ""} · {t.message.id}</span>
            <span className="flex-1" />
            {hits && <button className="btn btn-sm" onClick={() => setT(null)}>Back to results</button>}
            <button className="btn btn-sm" onClick={() => void open(t.message.id)}><RefreshCw size={13} /> Refresh</button>
            {t.replay.possible && can(org, "modules.manage") && <button className="btn btn-sm btn-primary" onClick={() => void replay()}><RefreshCw size={13} /> Send again</button>}
          </div>
          <div className="grid sm:grid-cols-3 gap-2 text-[13px]">
            <div className="rounded-[12px] border border-[var(--border)] p-3"><div className="muted">Handed to a mail server after</div><b className="text-[20px]">{ms(t.timings.handoffMs)}</b></div>
            <div className="rounded-[12px] border border-[var(--border)] p-3"><div className="muted">Handover attempts</div><b className="text-[20px]">{t.message.attempts}</b>{t.message.replays > 0 && <span className="muted"> · sent again {t.message.replays}×</span>}</div>
            <div className="rounded-[12px] border border-[var(--border)] p-3"><div className="muted">Sender domain {t.authentication.domain}</div>{t.authentication.checks.map((c) => <span key={c.id} className={`chip mr-1 ${c.status === "pass" ? "tone-ok" : c.status === "warn" ? "tone-warn" : "tone-danger"}`}>{c.id.toUpperCase().replace("_", "-")}</span>)}</div>
          </div>
          <ol className="m-0 p-0 grid gap-0" style={{ listStyle: "none" }} aria-label="Stages">
            {t.stages.map((s, i) => (
              <li key={s.id} className="grid grid-cols-[28px_minmax(0,1fr)] gap-3">
                <div className="flex flex-col items-center"><span className={`dot ${STAGE_TONE[s.state]}`} style={{ width: 14, height: 14, borderRadius: 99, background: s.state === "skipped" ? "var(--border)" : "currentColor", marginTop: 4 }} aria-hidden />{i < t.stages.length - 1 && <span style={{ flex: 1, width: 2, background: "var(--border)", minHeight: 20 }} />}</div>
                <div className="pb-3">
                  <div className="flex items-center gap-2 flex-wrap"><b>{s.label}</b><span className={`chip ${STAGE_TONE[s.state]}`}>{s.state === "done" ? "Done" : s.state === "waiting" ? "Waiting" : s.state === "failed" ? "Problem" : "Not applicable"}</span>{s.ms !== null && <span className="text-[12px] muted">+{ms(s.ms)}</span>}</div>
                  <div className="text-[13px] muted">{s.detail}</div>
                </div>
              </li>
            ))}
          </ol>
          {!t.replay.possible && t.replay.reason && t.message.status === "failed" && <p className="text-[13px] muted m-0">Can&apos;t send again: {t.replay.reason}</p>}
          <details><summary className="cursor-pointer text-[14px] font-semibold">Every event ({t.events.length})</summary>
            <table className="w-full text-[13px] mt-2"><tbody>{t.events.map((e, i) => <tr key={i} className="border-t border-[var(--border)]"><td className="py-1 pr-3 mono whitespace-nowrap">+{ms(e.ms)}</td><td className="pr-3"><span className="chip">{e.type}</span></td><td>{e.detail}</td></tr>)}</tbody></table>
          </details>
          {t.webhooks.length > 0 && (
            <details open><summary className="cursor-pointer text-[14px] font-semibold">Webhook calls ({t.webhooks.length})</summary>
              {t.webhooks.map((w) => (
                <div key={w.id} className="mt-2 text-[13px]"><span className="mono">{w.event}</span> <span className={`chip ${w.status === "delivered" ? "tone-ok" : w.status === "failed" ? "tone-danger" : "tone-info"}`}>{w.status}</span>
                  <ul className="m-0 pl-5">{w.log.map((a, i) => <li key={i}>Attempt {a.attempt}: {a.http_status ? `HTTP ${a.http_status}` : a.response} in {a.ms} ms · {when(a.at)}</li>)}</ul></div>
              ))}
            </details>
          )}
        </section>
      )}
    </div>
  );
}

/* ───────────── Transactional simulator ───────────── */

interface Scenario { id: string; label: string; summary: string; address: string }
interface SimMessage { id: string; to_email: string; subject: string; status: string; scenario: string; created_at: string; playing: boolean; events: { type: string; detail: string; at: string }[]; webhooks: { id: string; event: string; status: string; attempts: number; last_response: string | null }[] }

function Simulator({ mods }: { mods: MailModule[] }) {
  const { orgId, org } = useSession();
  const [moduleId, setModuleId] = useState("");
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [scenario, setScenario] = useState("bounce");
  const [templates, setTemplates] = useState<MailTemplate[]>([]);
  const [template, setTemplate] = useState("");
  const [vars, setVars] = useState("code=123456");
  const [count, setCount] = useState(1);
  const [list, setList] = useState<SimMessage[]>([]);
  const [err, setErr] = useState<ApiError | null>(null);
  const mod = mods.find((m) => m.id === moduleId);
  useEffect(() => { if (!moduleId && mods[0]) setModuleId(mods[0].id); }, [mods, moduleId]);
  useEffect(() => { api<Scenario[]>("GET", `/orgs/${orgId}/simulator/scenarios`).then(setScenarios).catch(() => {}); }, [orgId]);
  const load = useCallback(async () => { if (moduleId) try { setList(await api<SimMessage[]>("GET", `/orgs/${orgId}/modules/${moduleId}/simulated`)); } catch { /* shown on next action */ } }, [orgId, moduleId]);
  useEffect(() => {
    if (!moduleId) return;
    void load();
    api<MailTemplate[]>("GET", `/orgs/${orgId}/modules/${moduleId}/templates`).then((t) => { setTemplates(t); setTemplate(t[0]?.slug ?? ""); }).catch(() => setTemplates([]));
  }, [orgId, moduleId, load]);
  const playing = list.some((m) => m.playing || m.webhooks.some((w) => w.status === "pending"));
  useEffect(() => { if (!playing) return; const t = setInterval(() => void load(), 1000); return () => clearInterval(t); }, [playing, load]);
  const run = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      await api("POST", `/orgs/${orgId}/modules/${moduleId}/simulate`, { scenario, count, vars: parseVars(vars) ?? {},
        ...(template ? { template } : { content: { subject: "Simulator test", html: "<p>This message is simulated. Nothing is delivered.</p>" } }) });
      void load();
    } catch (x) { setErr(x as ApiError); }
  };
  const manage = can(org, "modules.manage");
  return (
    <div className="grid lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-5 items-start">
      <form onSubmit={run} className="glass p-5 grid gap-3" aria-label="Run a simulation">
        <h2 className="text-[18px] font-bold flex items-center gap-2"><Beaker size={18} /> Transactional simulator</h2>
        <p className="text-[13px] muted m-0">Every check a live send gets (template, values, limits, suppression list), then a scripted outcome, with real signed webhook calls marked <span className="mono">&quot;sandbox&quot;: true</span>. Nothing is ever delivered, and simulated messages never count in reports or bills.</p>
        <label className="grid gap-1 text-[13px]">Sender<select id="sim-module" className="input" value={moduleId} onChange={(e) => setModuleId(e.target.value)}>{mods.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
        <fieldset className="grid gap-1.5 border-0 p-0 m-0"><legend className="text-[13px] mb-1">Outcome</legend>
          {scenarios.map((s) => (
            <label key={s.id} className={`flex gap-2 items-start rounded-[12px] border p-2 text-[13px] cursor-pointer ${scenario === s.id ? "border-[var(--accent)]" : "border-[var(--border)]"}`}>
              <input type="radio" name="scenario" value={s.id} checked={scenario === s.id} onChange={() => setScenario(s.id)} className="mt-1" />
              <span><b>{s.label}</b> <span className="muted">{s.summary}</span><br /><span className="mono faint text-[12px]">{s.address}</span></span>
            </label>
          ))}
        </fieldset>
        <div className="grid sm:grid-cols-[2fr_1fr] gap-2">
          <label className="grid gap-1 text-[13px]">Template<select id="sim-template" className="input" value={template} onChange={(e) => setTemplate(e.target.value)}><option value="">A short test message</option>{templates.map((t) => <option key={t.slug} value={t.slug}>{t.slug}</option>)}</select></label>
          <label className="grid gap-1 text-[13px]">How many<input id="sim-count" type="number" min={1} max={50} className="input" value={count} onChange={(e) => setCount(Math.max(1, Math.min(50, +e.target.value || 1)))} /></label>
        </div>
        {template && <label className="grid gap-1 text-[13px]">Values (name=value per line)<textarea id="sim-vars" className="input mono text-[12px]" rows={2} value={vars} onChange={(e) => setVars(e.target.value)} /></label>}
        <Alert err={err} />
        <button className="btn btn-primary" disabled={!moduleId || !manage}><Play size={14} /> Run simulation</button>
        <p className="text-[12px] faint m-0">From your own code: create a sandbox key (smk_test_…) under Transactional Emails → Keys and send to the addresses above. {mod && !mod.webhook_url && "This sender has no webhook, so no webhook calls are made."}</p>
      </form>
      <section className="glass p-5 grid gap-3" aria-live="polite" aria-label="Simulated messages">
        <div className="flex items-center gap-2"><h2 className="text-[18px] font-bold m-0 flex-1">Simulated messages</h2>
          <button className="btn btn-sm" onClick={() => void load()}><RefreshCw size={13} /> Refresh</button>
          {manage && list.length > 0 && <button className="btn btn-sm" onClick={() => void api("DELETE", `/orgs/${orgId}/modules/${moduleId}/simulated`).then(load)}><Trash2 size={13} /> Clear</button>}</div>
        {list.length === 0 ? <span className="muted text-[14px]">None yet. Run a simulation to watch each step play out.</span> : list.map((m) => (
          <article key={m.id} className="rounded-[14px] border border-[var(--border)] p-3 text-[13px] grid gap-1" style={{ background: "var(--surface)" }}>
            <div className="flex gap-2 items-center flex-wrap"><b>{m.to_email}</b><span className="chip">{m.status}</span>{m.playing && <span className="chip tone-info">Playing…</span>}<span className="muted flex-1 text-right">{when(m.created_at)}</span></div>
            <ol className="m-0 pl-5">{m.events.map((e, i) => <li key={i}><span className="mono">{e.type}</span> · {e.detail}</li>)}</ol>
            {m.webhooks.length > 0 && <div className="flex gap-1.5 flex-wrap items-center"><Webhook size={13} />{m.webhooks.map((w) => <span key={w.id} className={`chip ${w.status === "delivered" ? "tone-ok" : w.status === "failed" ? "tone-danger" : "tone-info"}`} title={w.last_response ?? ""}>{w.event} · {w.status}</span>)}</div>}
          </article>
        ))}
      </section>
    </div>
  );
}

/* ───────────── Failed-event replay ───────────── */

interface Call { id: string; event: string; message_id: string | null; sandbox: boolean; status: "pending" | "delivered" | "failed"; attempts: number; replays: number; last_response: string | null; created_at: string }
interface CallDetail { id: string; event: string; status: string; attempts: { attempt: number; http_status: number | null; response: string; ms: number; at: string }[]; payload: unknown }

function Replay({ mods }: { mods: MailModule[] }) {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const [moduleId, setModuleId] = useState("");
  const [status, setStatus] = useState<"failed" | "pending" | "delivered" | "">("failed");
  const [calls, setCalls] = useState<Call[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<CallDetail | null>(null);
  const [hours, setHours] = useState(24);
  const [err, setErr] = useState<ApiError | null>(null);
  useEffect(() => { if (!moduleId && mods[0]) setModuleId(mods[0].id); }, [mods, moduleId]);
  const load = useCallback(async () => {
    if (!moduleId) return;
    try { setCalls(await api<Call[]>("GET", `/orgs/${orgId}/modules/${moduleId}/webhook-calls${status ? `?status=${status}` : ""}`)); setPicked(new Set()); } catch (x) { setErr(x as ApiError); }
  }, [orgId, moduleId, status]);
  useEffect(() => { void load(); }, [load]);
  const manage = can(org, "modules.manage");
  const act = async (fn: () => Promise<string>) => { setErr(null); try { notify(await fn()); void load(); } catch (x) { setErr(x as ApiError); } };
  const since = () => new Date(Date.now() - hours * 3600_000).toISOString();
  return (
    <div className="grid gap-5">
      <section className="glass p-5 grid gap-3" aria-label="Replay controls">
        <h2 className="text-[18px] font-bold flex items-center gap-2"><RefreshCw size={18} /> Replay failures</h2>
        <p className="text-[13px] muted m-0">Fixed your webhook endpoint, or the reason messages failed? Send them again. Webhook calls get a fresh round of retries and carry <span className="mono">&quot;replay&quot;</span> so your code can tell. Messages whose address is now suppressed, whose content wasn&apos;t kept, or that expired are skipped.</p>
        <div className="flex gap-2 flex-wrap items-end">
          <label className="grid gap-1 text-[13px]">Sender<select id="rp-module" className="input" value={moduleId} onChange={(e) => setModuleId(e.target.value)}>{mods.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          <label className="grid gap-1 text-[13px]">From the last<select id="rp-hours" className="input" value={hours} onChange={(e) => setHours(+e.target.value)}>{[1, 6, 24, 72, 168].map((h) => <option key={h} value={h}>{h < 24 ? `${h} hour${h === 1 ? "" : "s"}` : `${h / 24} day${h === 24 ? "" : "s"}`}</option>)}</select></label>
          {manage && <>
            <button className="btn" onClick={() => void act(async () => { const r = await api<{ requeued: number }>("POST", `/orgs/${orgId}/modules/${moduleId}/webhook-calls/replay`, { from: since() }); return `${r.requeued} failed webhook call${r.requeued === 1 ? "" : "s"} queued again.`; })}><Webhook size={14} /> Replay failed webhook calls</button>
            <button className="btn" onClick={() => void act(async () => { const r = await api<{ requeued: number; skipped: { redacted: number; suppressed: number } }>("POST", `/orgs/${orgId}/messages/replay`, { moduleId, from: since() }); return `${r.requeued} failed message${r.requeued === 1 ? "" : "s"} sent again${r.skipped.suppressed + r.skipped.redacted ? `; skipped ${r.skipped.suppressed} suppressed and ${r.skipped.redacted} without stored content` : ""}.`; })}><RefreshCw size={14} /> Send failed messages again</button>
          </>}
        </div>
        <Alert err={err} />
      </section>
      <section className="glass p-5 grid gap-3" aria-label="Webhook calls">
        <div className="flex items-center gap-2 flex-wrap"><h2 className="text-[18px] font-bold m-0 flex-1">Webhook calls</h2>
          <div className="tabs" role="radiogroup" aria-label="Show">{([["failed", "Failed"], ["pending", "Retrying"], ["delivered", "Delivered"], ["", "All"]] as const).map(([k, l]) => <button key={k} role="radio" aria-checked={status === k} aria-selected={status === k} className="tab" onClick={() => setStatus(k)}>{l}</button>)}</div>
          {manage && picked.size > 0 && <button className="btn btn-sm btn-primary" onClick={() => void act(async () => { const r = await api<{ requeued: number }>("POST", `/orgs/${orgId}/modules/${moduleId}/webhook-calls/replay`, { ids: [...picked] }); return `${r.requeued} call${r.requeued === 1 ? "" : "s"} queued again.`; })}>Replay {picked.size} selected</button>}
        </div>
        {calls === null ? <span className="muted">Loading…</span> : calls.length === 0 ? <span className="muted text-[14px]">Nothing here.</span> : (
          <table className="w-full text-[13px]"><thead><tr className="text-left muted"><th /><th>When</th><th>Event</th><th>Status</th><th>Attempts</th><th>Last answer</th><th /></tr></thead>
            <tbody>{calls.map((c) => (
              <tr key={c.id} className="border-t border-[var(--border)]">
                <td><input type="checkbox" aria-label={`Select call ${c.id}`} checked={picked.has(c.id)} disabled={c.status === "pending"} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(c.id); else n.delete(c.id); setPicked(n); }} /></td>
                <td className="py-1.5">{when(c.created_at)}</td><td className="mono">{c.event}{c.sandbox && <span className="chip tone-info ml-1">sandbox</span>}</td>
                <td><span className={`chip ${c.status === "delivered" ? "tone-ok" : c.status === "failed" ? "tone-danger" : "tone-info"}`}>{c.status}</span>{c.replays > 0 && <span className="muted"> · replayed {c.replays}×</span>}</td>
                <td>{c.attempts}</td><td className="muted">{c.last_response}</td>
                <td><button className="btn btn-sm" onClick={() => void api<CallDetail>("GET", `/orgs/${orgId}/modules/${moduleId}/webhook-calls/${c.id}`).then(setOpen)}>Attempts</button></td>
              </tr>
            ))}</tbody></table>
        )}
        {open && (
          <div className="rounded-[14px] border border-[var(--border)] p-3 text-[13px]" style={{ background: "var(--surface)" }}>
            <div className="flex gap-2 items-center"><b className="flex-1">Call {open.id}: {open.event}</b><button className="btn btn-sm" onClick={() => setOpen(null)}>Close</button></div>
            <ol className="m-0 pl-5">{open.attempts.map((a, i) => <li key={i}>{a.http_status ? `HTTP ${a.http_status}` : a.response} in {a.ms} ms · {when(a.at)}</li>)}</ol>
            <pre className="mono text-[12px] whitespace-pre-wrap m-0 mt-2">{JSON.stringify(open.payload, null, 2)}</pre>
          </div>
        )}
      </section>
    </div>
  );
}

/* ───────────── SLA monitoring ───────────── */

interface Objective {
  id: string; module_id: string | null; module_slug: string | null; name: string; metric: string; target: number; threshold_seconds: number | null; window_minutes: number; min_samples: number; alert_emails: string[];
  state: "ok" | "breached" | "no_data"; state_since: string; last_value: number | null; last_samples: number | null; last_checked_at: string | null;
  compliance: { day: number | null; week: number | null; month: number | null } | null; series: { hour: string; value: number | null; breached: boolean }[]; incidents: { started_at: string; ended_at: string | null; worst: number | null }[];
}
const STATE = { ok: { tone: "tone-ok", label: "Meeting target" }, breached: { tone: "tone-danger", label: "Breached" }, no_data: { tone: "", label: "Not enough data" } };
const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${Number(v).toFixed(2)}%`);

function Sla({ mods }: { mods: MailModule[] }) {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const [data, setData] = useState<{ metrics: { id: string; label: string; needsThreshold: boolean }[]; objectives: Objective[] } | null>(null);
  const [f, setF] = useState({ name: "Sign-in codes handed over in 10 seconds", moduleId: "", metric: "handoff_time", target: 99, thresholdSeconds: 10, windowMinutes: 60, minSamples: 20, alertEmails: "" });
  const [err, setErr] = useState<ApiError | null>(null);
  const load = useCallback(async () => { try { setData(await api("GET", `/orgs/${orgId}/sla`)); } catch (x) { setErr(x as ApiError); } }, [orgId]);
  useEffect(() => { void load(); const t = setInterval(() => void load(), 60_000); return () => clearInterval(t); }, [load]);
  const needs = data?.metrics.find((m) => m.id === f.metric)?.needsThreshold;
  const create = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      await api("POST", `/orgs/${orgId}/sla`, { name: f.name, moduleId: f.moduleId || null, metric: f.metric, target: Number(f.target), thresholdSeconds: needs ? Number(f.thresholdSeconds) : null, windowMinutes: Number(f.windowMinutes), minSamples: Number(f.minSamples), alertEmails: f.alertEmails.split(/[\s,]+/).filter(Boolean) });
      notify("Objective added. It's checked every minute."); void load();
    } catch (x) { setErr(x as ApiError); }
  };
  const manage = can(org, "modules.manage");
  return (
    <div className="grid gap-5">
      <section className="grid gap-3" aria-label="Objectives">
        {data?.objectives.length === 0 && <div className="glass p-5 muted text-[14px]">No objectives yet. Add one below: SampMail measures it every minute from its own records and emails you when it&apos;s breached and when it recovers.</div>}
        {data?.objectives.map((o) => (
          <article key={o.id} className="glass p-5 grid gap-2" aria-label={o.name}>
            <div className="flex items-center gap-2 flex-wrap">
              <b className="text-[16px]">{o.name}</b><span className={`chip ${STATE[o.state].tone}`}>{STATE[o.state].label}</span>
              <span className="text-[13px] muted flex-1">{data.metrics.find((m) => m.id === o.metric)?.label}{o.threshold_seconds ? ` within ${o.threshold_seconds} s` : ""} · target {o.target}% over {o.window_minutes} min · {o.module_slug ?? "all senders"}</span>
              {manage && <button className="icon-btn" aria-label={`Remove ${o.name}`} onClick={() => window.confirm(`Remove “${o.name}”?`) && void api("DELETE", `/orgs/${orgId}/sla/${o.id}`).then(load)}><Trash2 size={14} /></button>}
            </div>
            <div className="grid sm:grid-cols-4 gap-2 text-[13px]">
              <div><div className="muted">Now</div><b className="text-[20px]">{pct(o.last_value)}</b><div className="faint">{o.last_samples ?? 0} samples · {when(o.last_checked_at)}</div></div>
              <div><div className="muted">Met, last 24 hours</div><b className="text-[20px]">{pct(o.compliance?.day)}</b></div>
              <div><div className="muted">Met, last 7 days</div><b className="text-[20px]">{pct(o.compliance?.week)}</b></div>
              <div><div className="muted">Met, last 30 days</div><b className="text-[20px]">{pct(o.compliance?.month)}</b></div>
            </div>
            {o.series.length > 0 && (
              <svg viewBox="0 0 288 40" width="100%" height="44" role="img" aria-label="Hourly values, last 24 hours" preserveAspectRatio="none">
                <line x1="0" x2={288} y1={40 - (o.target / 100) * 40} y2={40 - (o.target / 100) * 40} stroke="currentColor" strokeDasharray="3 3" opacity=".4" />
                {o.series.map((s, i) => <rect key={s.hour} x={(24 - o.series.length + i) * 12 + 1} width="10" y={40 - ((s.value ?? 0) / 100) * 40} height={((s.value ?? 0) / 100) * 40} fill={s.breached ? "var(--danger, #ff7185)" : "var(--ok, #00cfa6)"}><title>{new Date(s.hour).toLocaleTimeString()}: {pct(s.value)}</title></rect>)}
              </svg>
            )}
            {o.incidents.length > 0 && <details><summary className="cursor-pointer text-[13px]">Incidents ({o.incidents.length})</summary><ul className="m-0 pl-5 text-[13px]">{o.incidents.map((i) => <li key={i.started_at}>{when(i.started_at)} → {i.ended_at ? when(i.ended_at) : <b className="tone-danger">ongoing</b>} · worst {pct(i.worst)}</li>)}</ul></details>}
          </article>
        ))}
      </section>
      {manage && (
        <form onSubmit={create} className="glass p-5 grid gap-3" aria-label="Add an objective">
          <h2 className="text-[18px] font-bold m-0">Add an objective</h2>
          <div className="grid sm:grid-cols-2 gap-2">
            <label className="grid gap-1 text-[13px]">Name<input id="sla-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
            <label className="grid gap-1 text-[13px]">Sender<select id="sla-module" className="input" value={f.moduleId} onChange={(e) => setF({ ...f, moduleId: e.target.value })}><option value="">All senders</option>{mods.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
            <label className="grid gap-1 text-[13px] sm:col-span-2">Measure<select id="sla-metric" className="input" value={f.metric} onChange={(e) => setF({ ...f, metric: e.target.value })}>{data?.metrics.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label>
          </div>
          <div className="grid sm:grid-cols-5 gap-2">
            <label className="grid gap-1 text-[13px]">Target %<input id="sla-target" type="number" step="0.1" min={1} max={100} className="input" value={f.target} onChange={(e) => setF({ ...f, target: +e.target.value })} /></label>
            {needs && <label className="grid gap-1 text-[13px]">Within seconds<input id="sla-threshold" type="number" min={1} className="input" value={f.thresholdSeconds} onChange={(e) => setF({ ...f, thresholdSeconds: +e.target.value })} /></label>}
            <label className="grid gap-1 text-[13px]">Over minutes<input id="sla-window" type="number" min={5} className="input" value={f.windowMinutes} onChange={(e) => setF({ ...f, windowMinutes: +e.target.value })} /></label>
            <label className="grid gap-1 text-[13px]">Fewest samples<input id="sla-min" type="number" min={1} className="input" value={f.minSamples} onChange={(e) => setF({ ...f, minSamples: +e.target.value })} /></label>
            <label className="grid gap-1 text-[13px]">Alert emails<input id="sla-alerts" className="input" value={f.alertEmails} placeholder="oncall@…" onChange={(e) => setF({ ...f, alertEmails: e.target.value })} /></label>
          </div>
          <Alert err={err} />
          <button className="btn btn-primary justify-self-start">Add objective</button>
        </form>
      )}
    </div>
  );
}
