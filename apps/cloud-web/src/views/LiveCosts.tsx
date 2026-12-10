"use client";

import { useEffect, useState } from "react";
import { CircleAlert, Info, PiggyBank, TrendingUp } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { useStore, type Route } from "@/lib/store";

interface Insight { id: string; tone: "save" | "warn" | "info"; title: string; detail: string; saveMinor: number | null; route: string | null }
interface Costs {
  product: "cloud" | "core";
  plan: null | { name: string; seats: number; cycle: string; currency: string; ratePerSeat: number | null; monthly: number | null; addons: { name: string; quantity: number; monthly: number }[]; addonsMonthly: number; total: number | null; status: string };
  window: { start: string; end: string; elapsed: number };
  usage: { sends: number; projectedSends: number | null; includedSends: number | null; bounced: number; suppressed: number; ai: number; aiIncluded: number | null; mailboxes: number; idleMailboxes: number };
  perThousand: number | null;
  byModule: { name: string; slug: string | null; sends: number; bounced: number; share: number; costShare: number | null }[];
  months: { month: string; sends: number; invoiced: number }[];
  insights: Insight[];
  possibleSavingMinor: number;
}

const fmt = (minor: number, cur: string) => (cur === "USD" ? `US$${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `₹${(minor / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);
const n = (x: number) => x.toLocaleString("en-IN");
const TONE = { save: { c: "#00CFA6", icon: PiggyBank }, warn: { c: "#FF7185", icon: CircleAlert }, info: { c: "#00CFE8", icon: Info } } as const;
const COLOURS = ["#315CF5", "#00CFE8", "#875CFF", "#00CFA6", "#E7C58B", "#FF7185"];

/** Cost intelligence: spend, usage against the plan, cost by application, and savings with their arithmetic. */
export function CostsTab() {
  const { orgId } = useSession();
  const { go } = useStore();
  const [c, setC] = useState<Costs | null>(null); const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (orgId) api<Costs>("GET", `/orgs/${orgId}/costs`).then(setC).catch((e: ApiError) => setErr(e.message)); }, [orgId]);
  if (err) return <div role="alert" className="glass p-4 mt-4 tone-danger">{err}</div>;
  if (!c) return <p className="muted mt-4">Working out your costs…</p>;
  const cur = c.plan?.currency ?? "INR";
  const maxMonth = Math.max(1, ...c.months.map((m) => m.sends));
  const bar = (used: number, of: number | null, projected?: number | null) => {
    if (!of) return <div className="muted text-[13px]">No limit on your plan</div>;
    const pct = Math.min(100, (used / of) * 100), proj = projected ? Math.min(100, (projected / of) * 100) : null;
    return (
      <div className="h-3 rounded-full bg-white/10 relative overflow-hidden" role="img" aria-label={`${n(used)} of ${n(of)}${projected ? `, heading for ${n(projected)}` : ""}`}>
        {proj != null && <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${proj}%`, background: projected! > of ? "#FF718555" : "#ffffff22" }} />}
        <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${pct}%`, background: "linear-gradient(90deg,#315CF5,#00CFE8)" }} />
      </div>);
  };
  return (
    <div className="grid gap-3 mt-4" data-testid="costs">
      <div className="grid md:grid-cols-3 gap-3">
        <section className="glass p-5 grid gap-1 content-start">
          <span className="muted text-[13px]">You pay each month</span>
          <strong className="text-[30px] font-extrabold">{c.plan?.total != null ? fmt(c.plan.total, cur) : c.plan ? "By agreement" : "No subscription"}</strong>
          {c.plan && <span className="text-[13px] muted">{c.plan.name}, {c.plan.seats} seats{c.plan.ratePerSeat != null ? ` × ${fmt(c.plan.ratePerSeat, cur)}` : ""} ({c.plan.cycle}){c.plan.addonsMonthly ? ` + add-ons ${fmt(c.plan.addonsMonthly, cur)}` : ""}, before tax</span>}
          {c.perThousand != null && <span className="text-[13px]">About <strong>{fmt(c.perThousand, cur)}</strong> per 1,000 emails at this month&rsquo;s pace</span>}
        </section>
        <section className="glass p-5 grid gap-2 content-start">
          <span className="muted text-[13px]">Emails this month ({c.window.elapsed}% through)</span>
          <strong className="text-[22px]">{n(c.usage.sends)}{c.usage.includedSends ? <span className="muted text-[15px] font-normal"> of {n(c.usage.includedSends)}</span> : null}</strong>
          {bar(c.usage.sends, c.usage.includedSends, c.usage.projectedSends)}
          {c.usage.projectedSends != null && <span className="text-[13px] muted"><TrendingUp size={13} className="inline" /> Heading for about {n(c.usage.projectedSends)} by {new Date(c.window.end).toLocaleDateString()}</span>}
        </section>
        <section className="glass p-5 grid gap-2 content-start">
          <span className="muted text-[13px]">AI actions this month</span>
          <strong className="text-[22px]">{n(c.usage.ai)}{c.usage.aiIncluded ? <span className="muted text-[15px] font-normal"> of {n(c.usage.aiIncluded)}</span> : null}</strong>
          {bar(c.usage.ai, c.usage.aiIncluded)}
          <span className="text-[13px] muted">{n(c.usage.mailboxes)} mailbox{c.usage.mailboxes === 1 ? "" : "es"}{c.plan ? ` on ${c.plan.seats} paid seats` : ""}</span>
        </section>
      </div>

      <section className="glass p-5 grid gap-2" aria-label="Suggestions">
        <div className="flex items-center gap-2 flex-wrap"><h2 className="text-[18px] font-bold m-0 flex-1">Suggestions</h2>
          {c.possibleSavingMinor > 0 && <span className="chip tone-ok font-bold">Could save {fmt(c.possibleSavingMinor, cur)} a month</span>}</div>
        <ul className="list-none m-0 p-0 grid gap-2">{c.insights.map((i) => { const T = TONE[i.tone]; return (
          <li key={i.id} className="glass p-3 flex gap-3 items-start" style={{ borderColor: `${T.c}55` }}>
            <T.icon size={20} style={{ color: T.c }} className="shrink-0 mt-0.5" aria-hidden="true" />
            <div className="flex-1"><div className="font-bold">{i.title}{i.saveMinor ? <span className="ml-2 text-[13px]" style={{ color: T.c }}>save {fmt(i.saveMinor, cur)}/month</span> : null}</div><div className="text-[14px] muted">{i.detail}</div></div>
            {i.route && <button className="btn btn-sm" onClick={() => go(i.route as Route)}>Open</button>}
          </li>); })}</ul>
      </section>

      <div className="grid md:grid-cols-2 gap-3">
        <section className="glass p-5" aria-label="Cost by application">
          <h2 className="text-[18px] font-bold m-0">Where the money goes</h2>
          <p className="muted text-[13px] mt-1 mb-3">Emails by application this month{c.plan?.total != null ? ", with your monthly cost shared by each one's part" : ""}.</p>
          {c.byModule.length === 0 ? <p className="muted m-0">No emails sent by applications this month.</p> : (
            <>
              <div className="flex h-4 rounded-full overflow-hidden mb-3" aria-hidden="true">{c.byModule.map((m, i) => <div key={m.name} style={{ width: `${m.share}%`, background: COLOURS[i % COLOURS.length] }} />)}</div>
              <table className="w-full text-[14px]"><thead><tr className="text-left muted"><th className="font-semibold py-1">Application</th><th className="font-semibold">Emails</th><th className="font-semibold">Share</th>{c.plan?.total != null && <th className="font-semibold">Cost share</th>}</tr></thead>
                <tbody>{c.byModule.map((m, i) => <tr key={m.name} className="border-t border-white/10"><td className="py-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full mr-2" style={{ background: COLOURS[i % COLOURS.length] }} />{m.name}{m.bounced ? <span className="muted text-[12px]"> · {n(m.bounced)} bounced</span> : null}</td><td>{n(m.sends)}</td><td>{m.share}%</td>{c.plan?.total != null && <td>{m.costShare != null ? fmt(m.costShare, cur) : "—"}</td>}</tr>)}</tbody></table>
            </>)}
        </section>
        <section className="glass p-5" aria-label="Last six months">
          <h2 className="text-[18px] font-bold m-0">Last six months</h2>
          <p className="muted text-[13px] mt-1 mb-3">Emails sent, and invoices issued (with tax).</p>
          <div className="flex items-end gap-3 h-[150px]">{c.months.map((m) => (
            <div key={m.month} className="flex-1 grid gap-1 justify-items-center content-end h-full">
              <span className="text-[11px] muted">{m.sends ? n(m.sends) : ""}</span>
              <div className="w-full rounded-t-[8px]" style={{ height: `${Math.max(2, (m.sends / maxMonth) * 100)}px`, background: "linear-gradient(180deg,#00CFE8,#315CF5)" }} title={`${m.month}: ${n(m.sends)} emails`} />
              <span className="text-[12px]">{new Date(`${m.month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "short" })}</span>
              <span className="text-[11px] muted">{m.invoiced ? fmt(m.invoiced, cur) : "—"}</span>
            </div>))}</div>
        </section>
      </div>
    </div>
  );
}
