"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CircleAlert, RefreshCw, TriangleAlert } from "lucide-react";
import { useStore } from "@/lib/store";
import { useSession } from "@/lib/session";
import { api, ApiError, type MailModule } from "@/lib/api";
import { InfoButton } from "@/components/InfoButton";
import { SenderHealth } from "./DeliveryHealth";

/** Live delivery report, built only from SampMail's own records of what it handed over and what came back. */

interface Day { day: string; handed_over: number; bounced: number; complained: number; failed: number }
interface DomainRow { domain: string; made: number; handed_over: number; bounced: number; complained: number; waiting: number }
interface Report {
  days: number; maxDays?: number; tz: string; handedOver: number; enoughData: boolean;
  totals: { made: number; accepted: number; bounced: number; complained: number; failed: number; waiting: number; suppressed: number; cancelled: number };
  rates: { bounce: number | null; complaint: number | null };
  daily: Day[]; byDomain: DomainRow[]; reasons: { code: string; n: number; example: string | null }[];
  sources: { source: "campaigns" | "automation" | "transactional"; n: number }[];
  suppressions: Record<string, number>; warnings: { level: "warn" | "danger"; message: string }[];
}

const fmt = (n: number) => n.toLocaleString("en-IN");
const pct = (v: number | null, digits = 2) => (v === null ? "—" : `${(v * 100).toFixed(digits)}%`);
const errText = (e: unknown) => (e as ApiError).message ?? "Something went wrong.";
const SOURCE = { campaigns: "Campaigns", automation: "Automation", transactional: "Apps (transactional)" };
const SUPPRESSION = { hard_bounce: "Address doesn't exist", complaint: "Marked as spam", unsubscribe: "Unsubscribed", manual: "Added by your team" } as Record<string, string>;

/** Plain-language meaning of the enhanced status codes receiving servers send most often (RFC 3463 and provider docs). */
function meaning(code: string): string {
  const known: Record<string, string> = {
    "5.1.1": "The address doesn't exist. It has been suppressed so it won't be tried again.",
    "5.1.10": "The address doesn't exist (Microsoft). Suppressed.",
    "5.4.1": "The receiving server has no such recipient.",
    "5.2.1": "The mailbox is disabled.",
    "5.2.2": "The mailbox is full.",
    "5.7.1": "Refused by the receiver's policy: often a blocked sender, IP or content.",
    "5.7.26": "Failed sender authentication (SPF, DKIM or DMARC). Check the domain's DNS.",
    "5.7.27": "Failed SPF for the sending domain. Check the domain's DNS.",
    "5.7.606": "Microsoft has blocked the sending IP. The hosting team must request delisting.",
  };
  if (known[code]) return known[code];
  if (code.startsWith("4.")) return "A temporary problem. SampMail retried until the message expired.";
  if (code.startsWith("5.1.")) return "A problem with the address.";
  if (code.startsWith("5.7.")) return "Refused for a security or policy reason.";
  if (code === "other") return "The receiving server gave no standard code.";
  return "Refused by the receiving server.";
}

/** Same lines as the server's warnings: nothing below 100 handed over. */
const tone = (r: Report, v: number | null, warn: number, danger: number) => (!r.enoughData || v === null ? "" : v >= danger ? "tone-danger" : v >= warn ? "tone-warn" : "tone-ok");

function allDays(daily: Day[], days: number, tz: string): Day[] {
  const byDay = new Map(daily.map((d) => [d.day, d]));
  const out: Day[] = [];
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  for (let i = days - 1; i >= 0; i--) {
    const k = f.format(new Date(Date.now() - i * 86_400_000));
    out.push(byDay.get(k) ?? { day: k, handed_over: 0, bounced: 0, complained: 0, failed: 0 });
  }
  return out;
}

function DailyChart({ days }: { days: Day[] }) {
  const max = Math.max(1, ...days.map((d) => d.handed_over + d.failed));
  const W = 720, H = 160, gap = 2, bw = Math.max(2, (W - gap * days.length) / days.length);
  const label = (s: string) => new Date(`${s}T12:00:00Z`).toLocaleDateString([], { day: "numeric", month: "short", timeZone: "UTC" });
  return (
    <figure className="m-0">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-[170px] block" role="img" aria-label={`Emails handed over per day. Busiest day: ${fmt(max)}.`}>
        <line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} stroke="var(--border)" vectorEffect="non-scaling-stroke" />
        {days.map((d, i) => {
          const x = i * (bw + gap), total = d.handed_over + d.failed, bad = d.bounced + d.failed + d.complained;
          const h = (total / max) * (H - 4), hb = (bad / max) * (H - 4);
          return (
            <g key={d.day}>
              <title>{`${label(d.day)}: ${fmt(d.handed_over)} handed over, ${fmt(d.bounced)} bounced, ${fmt(d.failed)} failed, ${fmt(d.complained)} spam reports`}</title>
              <rect x={x} y={H - h} width={bw} height={Math.max(h - hb, 0)} rx="2" fill="var(--accent)" opacity={total ? 0.85 : 0} />
              {hb > 0 && <rect x={x} y={H - hb} width={bw} height={hb} rx="1" fill="var(--danger)" />}
              {total === 0 && <rect x={x} y={H - 2} width={bw} height="2" fill="var(--surface-2)" />}
            </g>
          );
        })}
      </svg>
      <div className="flex justify-between text-[12px] faint mt-1">{[0, Math.floor(days.length / 2), days.length - 1].filter((v, i, a) => a.indexOf(v) === i).map((i) => <span key={i}>{label(days[i].day)}</span>)}</div>
      <figcaption className="flex gap-4 text-[12px] muted mt-1">
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm" style={{ background: "var(--accent)" }} /> Handed over</span>
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm" style={{ background: "var(--danger)" }} /> Bounced, failed or reported as spam</span>
      </figcaption>
    </figure>
  );
}

export function LiveDelivery() {
  const { orgId } = useSession();
  const { go } = useStore();
  const tz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", []);
  const [days, setDays] = useState(30);
  const [moduleId, setModuleId] = useState("");
  const [modules, setModules] = useState<MailModule[]>([]);
  const [r, setR] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { api<MailModule[]>("GET", `/orgs/${orgId}/modules`).then(setModules).catch(() => setModules([])); }, [orgId]);
  const load = useCallback(async () => {
    setBusy(true);
    try {
      const q = new URLSearchParams({ days: String(days), tz, ...(moduleId ? { moduleId } : {}) });
      setR(await api<Report>("GET", `/orgs/${orgId}/reports/delivery?${q}`)); setErr(null);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  }, [orgId, days, moduleId, tz]);
  useEffect(() => { void load(); }, [load]);

  const series = useMemo(() => (r ? allDays(r.daily, r.days, r.tz) : []), [r]);
  const t = r?.totals;
  const tiles: [string, string, string, string?][] = t ? [
    ["Emails made", fmt(t.made), ""],
    ["Handed over", fmt(r!.handedOver), "tone-ok", "The relay accepted them for delivery"],
    ["Bounce rate", pct(r!.rates.bounce), tone(r!, r!.rates.bounce, 0.02, 0.05), "Bounced or failed, of all attempted"],
    ["Spam reports", pct(r!.rates.complaint), tone(r!, r!.rates.complaint, 0.001, 0.003), "Keep under 0.1%"],
    ["Waiting", fmt(t.waiting), t.waiting ? "tone-warn" : "", "Queued or being retried"],
    ["Not sent on purpose", fmt(t.suppressed + t.cancelled), "", "Suppressed or cancelled"],
  ] : [];

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Delivery Intelligence</h1><InfoButton id="delivery" />
        <span className="chip tone-ok"><span className="dot" /> Live</span>
      </div>
      <p className="muted mt-1 max-w-[780px]">What happened to your emails, from SampMail's own records. “Handed over” means SampMail's mail relay accepted the email for delivery. Bounces and spam reports come back later from receiving servers. Whether an email lands in the inbox or spam is decided by the receiver. Below: each sender's health and warm-up, and what SampMail's self-healing checks did.</p>

      <SenderHealth />

      <div className="flex gap-2 flex-wrap items-end mt-5">
        <div className="field grid gap-1"><label htmlFor="rep-days">Period</label>
          <select id="rep-days" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={1}>Last 24 hours</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90} disabled={!!r?.maxDays && r.maxDays < 90}>Last 90 days</option><option value={365} disabled={!!r?.maxDays && r.maxDays < 365}>Last 12 months</option>
          </select>{r?.maxDays && r.maxDays < 365 ? <span className="text-[12px] faint">Your plan keeps {r.maxDays} days of history.</span> : null}</div>
        <div className="field grid gap-1"><label htmlFor="rep-mod">Sender</label>
          <select id="rep-mod" value={moduleId} onChange={(e) => setModuleId(e.target.value)}>
            <option value="">All senders</option>{modules.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select></div>
        <button className="btn" onClick={() => void load()} disabled={busy} aria-label="Refresh"><RefreshCw size={16} className={busy ? "animate-spin" : ""} /></button>
        <span className="text-[12px] faint self-center">Days in {tz}</span>
      </div>

      {err && <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>}
      {r && t && (
        <>
          {r.warnings.length > 0 && (
            <div className="grid gap-2 mt-4" role="status">
              {r.warnings.map((w, i) => (
                <div key={i} className={`glass p-4 flex gap-3 items-start ${w.level === "danger" ? "tone-danger" : "tone-warn"}`}>
                  {w.level === "danger" ? <CircleAlert size={18} className="shrink-0 mt-0.5" /> : <TriangleAlert size={18} className="shrink-0 mt-0.5" />}<span className="text-[14px]">{w.message}</span>
                </div>
              ))}
            </div>
          )}

          <section className="glass p-4 mt-4 grid gap-2 grid-cols-2 md:grid-cols-3 xl:grid-cols-6" aria-label="Totals">
            {tiles.map(([l, v, tone, hint]) => (
              <div key={l} className="px-4 py-3 rounded-[14px]" style={{ background: "var(--surface)" }} title={hint}>
                <div className={`display text-[22px] font-extrabold ${tone}`}>{v}</div><div className="text-[12px] muted">{l}</div>
                {hint && <div className="text-[11px] faint mt-0.5">{hint}</div>}
              </div>
            ))}
          </section>
          {!r.enoughData && t.made > 0 && <p className="text-[13px] faint mt-2">Fewer than 100 emails handed over in this period, so rates can swing a lot and no warnings are raised yet.</p>}

          {t.made === 0 ? (
            <section className="glass p-6 mt-4 text-center grid gap-2 justify-items-center">
              <b>No emails in this period.</b>
              <span className="muted text-[14px] max-w-[520px]">Once your apps, campaigns or automations send, their outcomes show here. To look up one email, open its sender in Transactional Emails.</span>
              <button className="btn btn-sm" onClick={() => go("transactional")}>Open Transactional Emails</button>
            </section>
          ) : (
            <>
              <section className="glass p-5 mt-4">
                <h2 className="text-[18px] font-bold mb-3">Per day</h2>
                <DailyChart days={series} />
              </section>

              <div className="grid gap-4 mt-4 lg:grid-cols-[1fr_minmax(0,380px)]">
                <section className="glass p-5">
                  <h2 className="text-[18px] font-bold mb-3">By receiving domain</h2>
                  <div className="scroll-x">
                    <table className="w-full text-[14px] border-collapse min-w-[520px]">
                      <thead><tr className="text-left muted text-[13px]"><th className="py-2 pr-3 font-semibold">Domain</th><th className="py-2 pr-3 font-semibold text-right">Emails</th><th className="py-2 pr-3 font-semibold">Handed over</th><th className="py-2 pr-3 font-semibold text-right">Bounced</th><th className="py-2 pr-3 font-semibold text-right">Spam</th><th className="py-2 font-semibold text-right">Waiting</th></tr></thead>
                      <tbody>
                        {r.byDomain.map((d) => { const share = d.made ? d.handed_over / d.made : 0; return (
                          <tr key={d.domain} className="border-t border-[var(--border)]">
                            <td className="py-2.5 pr-3 font-semibold break-all">{d.domain}</td>
                            <td className="py-2.5 pr-3 text-right">{fmt(d.made)}</td>
                            <td className="py-2.5 pr-3 min-w-[150px]"><div className="flex items-center gap-2"><div className="flex-1 h-1.5 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${share * 100}%`, background: share < 0.95 ? "var(--warn)" : "var(--ok)" }} /></div><span className="w-12 text-right">{pct(share, 0)}</span></div></td>
                            <td className={`py-2.5 pr-3 text-right ${d.bounced ? "tone-danger" : ""}`}>{fmt(d.bounced)}</td>
                            <td className={`py-2.5 pr-3 text-right ${d.complained ? "tone-danger" : ""}`}>{fmt(d.complained)}</td>
                            <td className="py-2.5 text-right">{fmt(d.waiting)}</td>
                          </tr>
                        ); })}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-[12px] faint mt-2">Top 15 domains by volume. Messages to a domain with low hand-over may be throttled; they're retried automatically.</p>
                </section>

                <div className="grid gap-4 content-start">
                  <section className="glass p-5">
                    <h2 className="text-[18px] font-bold mb-3">Where emails came from</h2>
                    <ul className="list-none m-0 p-0 grid gap-2">
                      {r.sources.map((s) => (
                        <li key={s.source} className="flex justify-between text-[14px]"><span>{SOURCE[s.source]}</span><b>{fmt(s.n)}</b></li>
                      ))}
                    </ul>
                  </section>
                  <section className="glass p-5">
                    <h2 className="text-[18px] font-bold mb-1">Never emailed again</h2>
                    <p className="text-[12px] faint mb-3">Your suppression list, all time. These addresses are skipped automatically.</p>
                    {Object.keys(r.suppressions).length === 0 ? <p className="muted text-[14px]">Nobody yet.</p> : (
                      <ul className="list-none m-0 p-0 grid gap-2">
                        {Object.entries(r.suppressions).map(([k, n]) => <li key={k} className="flex justify-between text-[14px]"><span>{SUPPRESSION[k] ?? k}</span><b>{fmt(n)}</b></li>)}
                      </ul>
                    )}
                  </section>
                </div>
              </div>

              <section className="glass p-5 mt-4">
                <h2 className="text-[18px] font-bold mb-3">Why emails bounced or failed</h2>
                {r.reasons.length === 0 ? <p className="muted text-[14px]">No bounces or failures in this period.</p> : (
                  <ul className="list-none m-0 p-0 grid gap-3">
                    {r.reasons.map((x) => (
                      <li key={x.code} className="grid gap-1 sm:grid-cols-[110px_70px_1fr] items-baseline border-t border-[var(--border)] pt-3 first:border-0 first:pt-0">
                        <span className="mono font-semibold">{x.code === "other" ? "No code" : x.code}</span>
                        <b>{fmt(x.n)}</b>
                        <div><div className="text-[14px]">{meaning(x.code)}</div>{x.example && <div className="text-[12px] faint mono break-all mt-0.5">e.g. {x.example}</div>}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}
