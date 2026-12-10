"use client";

import { useCallback, useEffect, useState } from "react";
import { Activity, CircleAlert, CircleCheck, Flame, Gauge, Info, PauseCircle, ShieldCheck, TriangleAlert } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError } from "@/lib/api";

/** Delivery intelligence: forecasts before sending, the self-healing guard's actions, and warm-up insights. */

const fmt = (n: number) => n.toLocaleString("en-IN");
const pct = (v: number | null, d = 1) => (v === null ? "–" : `${(v * 100).toFixed(d)}%`);
const when = (s: string) => new Date(s).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";

type Factor = { level: "good" | "info" | "warn" | "danger"; message: string; fix?: string };
interface Prediction {
  audience: number; sendable: number; suppressed: number; risk: "low" | "medium" | "high";
  expected: { bounces: number; bounceRate: number; accepted: number; complaintRisk: number };
  groups: { engaged: number; receivedBefore: number; neverEmailed: number; bouncedBefore: number; complainedBefore: number };
  factors: Factor[]; topDomains: { domain: string; count: number; historicBounceRate: number | null; history: number }[];
  pace: { perHour: number; days: number; hours: number }; basis: string;
}
const RISK = { low: ["Low risk", "tone-ok"], medium: ["Some risk", "tone-warn"], high: ["High risk", "tone-danger"] } as const;
const FICON = { good: CircleCheck, info: Info, warn: TriangleAlert, danger: CircleAlert };
const FTONE = { good: "tone-ok", info: "tone-info", warn: "tone-warn", danger: "tone-danger" };

/** The forecast for one campaign, shown before it's sent. */
export function Forecast({ campaignId, refreshKey }: { campaignId: string; refreshKey?: unknown }) {
  const { orgId } = useSession();
  const [p, setP] = useState<Prediction | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<Prediction>("GET", `/orgs/${orgId}/campaigns/${campaignId}/prediction`).then((x) => { setP(x); setErr(null); }).catch((e) => setErr(errText(e))); }, [orgId, campaignId, refreshKey]);
  if (err) return <div className="glass p-3 text-[13px] tone-warn">Forecast unavailable: {err}</div>;
  if (!p) return <div className="glass p-4 muted text-[14px]" role="status">Working out the forecast…</div>;
  const g = p.groups;
  const bar = [["Engaged", g.engaged, "var(--ok, #00CFA6)"], ["Emailed before", g.receivedBefore, "var(--accent)"], ["Never emailed", g.neverEmailed, "var(--warn, #E7C58B)"], ["Bounced before", g.bouncedBefore, "var(--danger)"]] as const;
  return (
    <section className="glass p-4 grid gap-3" aria-label="Delivery forecast">
      <div className="flex items-center gap-2 flex-wrap"><Gauge size={18} aria-hidden="true" /><b className="flex-1">Delivery forecast</b><span className={`chip ${RISK[p.risk][1]}`}>{RISK[p.risk][0]}</span></div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-[13px]">
        <div><div className="font-bold text-[18px]">{fmt(p.sendable)}</div><div className="faint">will be sent{p.suppressed ? ` (${fmt(p.suppressed)} suppressed)` : ""}</div></div>
        <div><div className="font-bold text-[18px]">≈ {fmt(p.expected.accepted)}</div><div className="faint">expected to be accepted</div></div>
        <div><div className={`font-bold text-[18px] ${p.expected.bounceRate >= 0.05 ? "tone-danger" : p.expected.bounceRate >= 0.02 ? "tone-warn" : "tone-ok"}`}>≈ {fmt(p.expected.bounces)} <span className="text-[12px] font-normal">({pct(p.expected.bounceRate)})</span></div><div className="faint">expected bounces</div></div>
        <div><div className="font-bold text-[18px]">{p.pace.days > 1 ? `${p.pace.days} days` : p.pace.hours > 1 ? `${p.pace.hours} hours` : "< 1 hour"}</div><div className="faint">to send at this sender's limits</div></div>
      </div>
      {p.sendable > 0 && <div>
        <div className="flex h-3 rounded-full overflow-hidden" role="img" aria-label={bar.map(([l, n]) => `${l}: ${n}`).join(", ")}>{bar.map(([l, n, c]) => n > 0 && <div key={l} style={{ width: `${(n / p.sendable) * 100}%`, background: c }} title={`${l}: ${n}`} />)}</div>
        <div className="flex gap-3 flex-wrap text-[12px] muted mt-1">{bar.map(([l, n, c]) => <span key={l} className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: c }} />{l} {fmt(n)}</span>)}</div>
      </div>}
      <ul className="list-none m-0 p-0 grid gap-1.5">{p.factors.map((f, i) => { const I = FICON[f.level]; return (
        <li key={i} className="flex gap-2 items-start text-[14px]"><I size={16} className={`shrink-0 mt-0.5 ${FTONE[f.level]}`} aria-label={f.level} /><span>{f.message}{f.fix && <span className="muted"> {f.fix}</span>}</span></li>); })}</ul>
      {p.topDomains.length > 0 && <details className="text-[13px]"><summary className="cursor-pointer muted">Mail providers in this send</summary>
        <table className="w-full mt-2"><thead><tr className="text-left faint text-[12px]"><th className="py-1">Provider</th><th>Recipients</th><th>Your past bounce rate there</th></tr></thead>
          <tbody>{p.topDomains.map((d) => <tr key={d.domain} className="border-t border-[var(--border)]"><td className="py-1">{d.domain}</td><td>{fmt(d.count)}</td><td>{d.history ? `${pct(d.historicBounceRate)} of ${fmt(d.history)}` : "no history"}</td></tr>)}</tbody></table></details>}
      <span className="text-[12px] faint">{p.basis}</span>
    </section>
  );
}

interface Sender {
  id: string; name: string; fromEmail: string; paused: boolean; healthy: boolean; advice: string[];
  warmup: { enabled: boolean; day: number; cap: number | null; sentLast24h: number; room: number | null; done: boolean; schedule: number[] };
  last7Days: { handed: number; bounced: number; complained: number; deferrals: number; bounceRate: number | null; complaintRate: number | null };
  daily: { day: string; bulk: number; bounced: number; complained: number }[];
}
interface Health {
  senders: Sender[]; throttles: { module_id: string; module_name: string; domain: string; until: string; reason: string }[];
  held: { id: string; name: string; held_at: string; held_reason: string }[];
  actions: { kind: string; detail: string; at: string }[];
}
const ACTION: Record<string, string> = { campaign_held: "Held a campaign", automation_paused: "Paused an automation", domain_slowed: "Slowed a domain", resumed: "Resumed", throttle_cleared: "Slow-down ended" };

function WarmupChart({ s }: { s: Sender }) {
  const days = 14, W = 280, H = 70;
  const byDay = new Map(s.daily.map((d) => [d.day, d]));
  const series = Array.from({ length: days }, (_, i) => { const k = new Date(Date.now() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10); return byDay.get(k)?.bulk ?? 0; });
  const max = Math.max(1, ...series, s.warmup.enabled && s.warmup.cap ? s.warmup.cap : 0);
  const bw = W / days - 3;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[70px]" role="img" aria-label={`Bulk emails per day, last ${days} days: ${series.join(", ")}`}>
      {s.warmup.enabled && s.warmup.cap && <><line x1="0" x2={W} y1={H - (s.warmup.cap / max) * H} y2={H - (s.warmup.cap / max) * H} stroke="var(--accent-2)" strokeDasharray="4 3" /><title>Today's cap: {s.warmup.cap}</title></>}
      {series.map((v, i) => <rect key={i} x={i * (bw + 3)} y={H - (v / max) * H} width={bw} height={Math.max((v / max) * H, v ? 2 : 1)} rx="2" fill={v ? "var(--accent)" : "var(--surface-2)"} />)}
    </svg>
  );
}

/** Senders' health and warm-up, slowed-down domains, held campaigns and what the guard did. */
export function SenderHealth() {
  const { orgId, org } = useSession();
  const { notify } = useStore();
  const canManage = ["owner", "admin", "developer"].includes(org?.role ?? "");
  const [h, setH] = useState<Health | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => { try { setH(await api<Health>("GET", `/orgs/${orgId}/reports/health`)); setErr(null); } catch (e) { setErr(errText(e)); } }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>, done: string) => { try { await fn(); notify(done); await load(); } catch (e) { setErr(errText(e)); } };
  if (err) return <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>;
  if (!h) return null;
  return (
    <div className="grid gap-4 mt-4">
      {h.held.map((k) => (
        <div key={k.id} role="alert" className="glass p-4 flex gap-3 items-start tone-danger">
          <PauseCircle size={18} className="shrink-0 mt-0.5" />
          <div className="flex-1 text-[14px]"><b>“{k.name}” is on hold.</b> {k.held_reason} Its waiting emails are parked. Clean the list, then let it carry on, or cancel it under Campaigns.</div>
          <button className="btn btn-sm" onClick={() => act(() => api("POST", `/orgs/${orgId}/campaigns/${k.id}/resume`), `“${k.name}” carries on.`)}>Let it carry on</button>
        </div>))}
      <section className="glass p-5 grid gap-4" aria-label="Senders and warm-up">
        <div className="flex items-center gap-2"><Flame size={18} aria-hidden="true" /><b className="text-[17px] flex-1">Senders and warm-up</b></div>
        {h.senders.length === 0 && <span className="muted text-[14px]">No senders yet.</span>}
        <div className="grid md:grid-cols-2 gap-3">{h.senders.map((s) => (
          <div key={s.id} className="rounded-[14px] p-4 grid gap-2" style={{ background: "var(--surface)" }}>
            <div className="flex items-center gap-2 flex-wrap"><b className="flex-1 break-words">{s.name}</b>
              <span className={`chip ${s.healthy ? "tone-ok" : "tone-warn"}`}>{s.healthy ? <ShieldCheck size={12} /> : <TriangleAlert size={12} />} {s.healthy ? "Healthy" : "Needs attention"}</span></div>
            <span className="text-[12px] muted break-all">{s.fromEmail}{s.paused ? " · paused" : ""}</span>
            <WarmupChart s={s} />
            <div className="grid grid-cols-3 gap-2 text-[12px]">
              <div><b className="text-[14px]">{s.warmup.enabled && s.warmup.cap !== null ? `${fmt(s.warmup.sentLast24h)} / ${fmt(s.warmup.cap)}` : fmt(s.warmup.sentLast24h)}</b><div className="faint">bulk, last 24 h</div></div>
              <div><b className="text-[14px]">{pct(s.last7Days.bounceRate)}</b><div className="faint">bounces, 7 days</div></div>
              <div><b className="text-[14px]">{pct(s.last7Days.complaintRate, 2)}</b><div className="faint">spam reports, 7 days</div></div>
            </div>
            <ul className="m-0 pl-4 text-[13px] grid gap-0.5">{s.advice.map((a) => <li key={a}>{a}</li>)}</ul>
            {canManage && <label className="flex gap-2 items-center text-[14px]"><input type="checkbox" aria-label={`Warm-up for ${s.name}`} checked={s.warmup.enabled} onChange={(e) => act(() => api("POST", `/orgs/${orgId}/modules/${s.id}/warmup`, { enabled: e.target.checked }), e.target.checked ? `Warm-up on for ${s.name}.` : `Warm-up off for ${s.name}.`)} />
              Warm-up: raise campaign and automation volume gradually ({s.warmup.schedule.slice(0, 4).map(fmt).join(", ")} … a day)</label>}
          </div>))}</div>
      </section>
      <section className="glass p-5 grid gap-3" aria-label="Self-healing">
        <div className="flex items-center gap-2"><Activity size={18} aria-hidden="true" /><b className="text-[17px] flex-1">Self-healing</b></div>
        <span className="text-[13px] muted">SampMail checks every minute. It holds a campaign if more than 8% of its first 100 emails bounce or 0.3% are marked as spam, pauses an automation that keeps bouncing, and skips a mail provider for an hour when it refuses a quarter of a sender's bulk mail. Transactional emails (codes, receipts) are never held.</span>
        {h.throttles.length > 0 && <div className="grid gap-1">{h.throttles.map((t) => (
          <div key={t.module_id + t.domain} className="flex gap-2 items-center flex-wrap text-[14px]"><span className="chip tone-warn">Slowed</span><b>{t.domain}</b><span className="muted">for {t.module_name} until {when(t.until)}: {t.reason}</span>
            {canManage && <button className="btn btn-sm" onClick={() => act(() => api("DELETE", `/orgs/${orgId}/modules/${t.module_id}/throttles/${encodeURIComponent(t.domain)}`), `Sending to ${t.domain} again.`)}>End now</button>}</div>))}</div>}
        {h.actions.length === 0 ? <span className="text-[14px] tone-ok">Nothing needed fixing.</span> : (
          <ol className="m-0 pl-5 grid gap-1 text-[14px]">{h.actions.slice(0, 12).map((a, i) => <li key={i}><span className="faint text-[12px]">{when(a.at)}</span> <b>{ACTION[a.kind] ?? a.kind}:</b> {a.detail}</li>)}</ol>)}
      </section>
    </div>
  );
}
