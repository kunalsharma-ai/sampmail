"use client";

import { useMemo, useState } from "react";
import { Check, CircleAlert, CircleX, Clock, Download, RotateCcw, Search } from "lucide-react";
import { atLeast, useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveDelivery } from "./LiveDelivery";

type Outcome = "delivered" | "deferred" | "bounced" | "expired" | "suppressed";
interface Step { t: string; label: string; detail: string; state: "ok" | "warn" | "fail" | "wait" }
interface Msg {
  id: string; from: string; to: string; app: string; subject: string; outcome: Outcome; at: string;
  steps: Step[]; plain?: { what: string; why: string; temporary: boolean; you: string; we: string };
}

const MSGS: Msg[] = [
  {
    id: "msg_8f2a91", from: "verify@myfrequentrewards.com", to: "anita.r@gmail.com", app: "MFR OTP", subject: "Your verification code", outcome: "delivered", at: "17:52:14",
    steps: [
      { t: "17:52:12.804", label: "Submitted", detail: "REST API · idempotency key otp-7731-1765302732", state: "ok" },
      { t: "17:52:12.811", label: "Queued", detail: "otp-priority · position 1 · expires 17:57:12", state: "ok" },
      { t: "17:52:12.930", label: "Signed and scanned", detail: "DKIM sm1 · spam score 0.4 · no links flagged", state: "ok" },
      { t: "17:52:13.020", label: "Sending", detail: "tx-pool-a · 203.0.113.41 → gmail-smtp-in.l.google.com", state: "ok" },
      { t: "17:52:14.011", label: "Accepted by Gmail", detail: "250 2.0.0 OK 1765302734 — 1.2 s end to end", state: "ok" },
    ],
  },
  {
    id: "msg_8f2a90", from: "surveys@supply360.example", to: "ravi.m@yahoo.com", app: "Supply360 invitations", subject: "New survey: 15 minutes, 150 points", outcome: "deferred", at: "17:52:11",
    steps: [
      { t: "17:46:02", label: "Submitted", detail: "Batch API · batch b_1192 (42,900 messages)", state: "ok" },
      { t: "17:46:03", label: "Queued", detail: "survey-batch · paced at 20,000/hour", state: "ok" },
      { t: "17:47:10", label: "Deferred by Yahoo", detail: "421 4.7.0 [TSS04] Messages temporarily deferred due to unexpected volume", state: "warn" },
      { t: "17:52:11", label: "Retry 1 deferred", detail: "Same response. Next retry 18:02.", state: "warn" },
      { t: "18:02", label: "Retry 2 scheduled", detail: "Up to 8 retries over 24 hours, then reported as failed", state: "wait" },
    ],
    plain: { what: "Yahoo asked SampMail to slow down sending to its users.", why: "The Supply360 batch sent many invitations to Yahoo addresses in a short time.", temporary: true, you: "Nothing right now. If this happens often, lower the batch speed for this agent.", we: "Automatically slowed Yahoo traffic for this pool and retries every message for up to 24 hours." },
  },
  {
    id: "msg_8f2a8a", from: "surveys@supply360.example", to: "n.shah@company.in", app: "Supply360 invitations", subject: "New survey: 15 minutes, 150 points", outcome: "bounced", at: "17:51:58",
    steps: [
      { t: "17:46:02", label: "Submitted", detail: "Batch API · batch b_1192", state: "ok" },
      { t: "17:51:57", label: "Sending", detail: "mkt-pool → mx.company.in", state: "ok" },
      { t: "17:51:58", label: "Rejected", detail: "550 5.1.1 <n.shah@company.in>: Recipient address rejected: User unknown", state: "fail" },
      { t: "17:51:58", label: "Suppressed", detail: "Added to the suppression list for all Supply360 agents", state: "ok" },
    ],
    plain: { what: "This email address doesn't exist any more.", why: "The person has probably left company.in, or the address was mistyped when they joined the panel.", temporary: false, you: "Ask the panellist for a new address through another channel, or remove them from the panel.", we: "Stopped sending to this address so it doesn't harm your sending reputation, and told Supply360 by webhook." },
  },
  {
    id: "msg_8f2a85", from: "verify@myfrequentrewards.com", to: "p.kumar@gmail.com", app: "MFR OTP", subject: "Your verification code", outcome: "expired", at: "17:51:40",
    steps: [
      { t: "17:46:39", label: "Submitted", detail: "REST API · expires_in 300 s", state: "ok" },
      { t: "17:46:40", label: "Deferred", detail: "Gmail returned 451 4.3.0 temporary system problem", state: "warn" },
      { t: "17:51:39", label: "Expired", detail: "Code expired before it could be delivered. Not sent.", state: "fail" },
      { t: "17:51:40", label: "App notified", detail: "Webhook message.expired → 200 OK from myfrequentrewards.example", state: "ok" },
    ],
    plain: { what: "The one-time code wasn't delivered within its 5-minute life, so SampMail dropped it.", why: "Gmail had a brief problem accepting mail. Sending an out-of-date code would only confuse the user.", temporary: true, you: "Nothing. The app was told and can offer “Send a new code”.", we: "Discarded the stale code and reported it. Fresh codes go out normally." },
  },
  {
    id: "msg_8f2a7c", from: "news@myfrequentrewards.com", to: "j.doe@hotmail.com", app: "Campaign: Rewards reminder", subject: "You have 1,240 points waiting", outcome: "suppressed", at: "17:50:03",
    steps: [
      { t: "17:50:03", label: "Submitted", detail: "Campaign c2", state: "ok" },
      { t: "17:50:03", label: "Suppressed", detail: "Recipient unsubscribed on 14 Nov. Not sent.", state: "ok" },
    ],
    plain: { what: "Not sent, on purpose: this person unsubscribed.", why: "They clicked unsubscribe on 14 November.", temporary: false, you: "Nothing. Respecting unsubscribes is required by law.", we: "Skipped them automatically, and will for every future campaign." },
  },
];

const OUT: Record<Outcome, { label: string; tone: string; Icon: typeof Check }> = {
  delivered: { label: "Accepted", tone: "tone-ok", Icon: Check },
  deferred: { label: "Retrying", tone: "tone-warn", Icon: Clock },
  bounced: { label: "Bounced", tone: "tone-danger", Icon: CircleX },
  expired: { label: "Expired", tone: "tone-info", Icon: CircleAlert },
  suppressed: { label: "Not sent (suppressed)", tone: "", Icon: CircleAlert },
};

const PROVIDERS = [
  { name: "Gmail", share: 61, accepted: 99.1, p50: "1.1 s", note: "" },
  { name: "Outlook / Hotmail", share: 14, accepted: 98.4, p50: "1.6 s", note: "" },
  { name: "Yahoo", share: 9, accepted: 91.7, p50: "4.8 s", note: "Deferring the Supply360 batch" },
  { name: "Rediffmail", share: 5, accepted: 97.9, p50: "2.2 s", note: "" },
  { name: "Company domains", share: 11, accepted: 96.0, p50: "2.9 s", note: "Most bounces are old addresses" },
];

const FUNNEL: [string, number, string][] = [
  ["Submitted", 68420, ""], ["Queued now", 3952, "tone-info"], ["Accepted", 66091, "tone-ok"], ["Retrying", 1204, "tone-warn"],
  ["Hard bounces", 703, "tone-danger"], ["Soft bounces", 318, "tone-warn"], ["Suppressed", 1890, ""], ["Expired OTPs", 41, "tone-info"], ["Complaints", 6, "tone-danger"],
];

export function Delivery() {
  return LIVE ? <LiveDelivery /> : <DemoDelivery />;
}

function DemoDelivery() {
  const { prefs, notify } = useStore();
  const expert = atLeast(prefs.mode, "expert");
  const [q, setQ] = useState("");
  const [sel, setSel] = useState("msg_8f2a90");
  const list = useMemo(() => MSGS.filter((m) => !q || [m.id, m.from, m.to, m.app, m.subject].join(" ").toLowerCase().includes(q.toLowerCase())), [q]);
  const m = MSGS.find((x) => x.id === sel) ?? list[0];

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Delivery Intelligence</h1><InfoButton id="delivery" /><SimBadge />
        <span className="flex-1" />
        <button className="btn" onClick={() => notify("Prototype: report export arrives in Phase 5. Scheduled reports too.")}><Download size={15} /> Export report</button>
      </div>
      <p className="muted mt-1 max-w-[780px]">Follow any email from your app to the receiving server, and see why something didn't arrive in plain language. “Accepted” means the receiving server took it; whether it lands in the inbox or spam is decided by the receiver.</p>

      <section className="glass p-4 mt-5 scroll-x" aria-label="Last 24 hours">
        <div className="flex gap-2 min-w-max">
          {FUNNEL.map(([l, v, t]) => (
            <div key={l} className="px-4 py-2 rounded-[14px] min-w-[118px]" style={{ background: "var(--surface)" }}>
              <div className={`display text-[22px] font-extrabold ${t}`}>{v.toLocaleString("en-IN")}</div><div className="text-[12px] muted whitespace-nowrap">{l}</div>
            </div>
          ))}
        </div>
      </section>

      <div className="grid gap-4 mt-4 lg:grid-cols-[minmax(0,400px)_1fr]">
        <section className="glass p-3 grid gap-2 content-start">
          <div className="flex items-center gap-2 px-3 h-11 rounded-[12px] border border-[var(--border)]">
            <Search size={16} className="muted" />
            <input className="bg-transparent border-0 outline-none flex-1 text-[15px]" placeholder="Message ID, sender, recipient or app" aria-label="Search messages" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <ul className="list-none m-0 p-0 grid gap-1">
            {list.map((x) => { const o = OUT[x.outcome]; return (
              <li key={x.id}><button onClick={() => setSel(x.id)} aria-current={sel === x.id ? "true" : undefined} className="w-full text-left p-3 rounded-[12px] border-0 cursor-pointer grid gap-0.5" style={{ background: sel === x.id ? "var(--surface-2)" : "transparent" }}>
                <span className="flex items-center gap-2"><o.Icon size={15} className={o.tone} /><b className="flex-1 truncate text-[14px]">{x.to}</b><span className="text-[12px] faint">{x.at}</span></span>
                <span className="text-[13px] muted truncate">{x.app} · {x.subject}</span>
              </button></li>
            ); })}
            {list.length === 0 && <li className="p-3 muted text-[14px]">No messages match “{q}”. Try the full message ID from your app's logs.</li>}
          </ul>
        </section>

        {m && (
          <section className="glass p-5 grid gap-4 content-start" aria-live="polite">
            <div className="flex items-start gap-3 flex-wrap">
              <div className="flex-1"><h2 className="text-[20px] font-bold">{m.subject}</h2><div className="text-[13px] muted break-all">{m.from} → {m.to} · {m.app}{expert ? ` · ${m.id}` : ""}</div></div>
              <span className={`chip ${OUT[m.outcome].tone}`}><span className="dot" />{OUT[m.outcome].label}</span>
            </div>

            {m.plain && (
              <div className="p-4 rounded-[16px] grid gap-2 sm:grid-cols-2" style={{ background: "color-mix(in srgb, var(--accent-2) 8%, transparent)", border: "1px solid var(--border)" }}>
                {[["What happened", m.plain.what], ["Why", m.plain.why], ["Is it temporary?", m.plain.temporary ? "Yes, it should resolve by itself." : "No, something needs to change."], ["What you can do", m.plain.you], ["What SampMail did", m.plain.we]].map(([k, v]) => (
                  <div key={k}><div className="text-[13px] font-semibold text-[var(--accent-2)]">{k}</div><div className="text-[14px]">{v}</div></div>
                ))}
              </div>
            )}

            <ol className="list-none p-0 m-0 relative" aria-label="Message timeline">
              {m.steps.map((s, i) => (
                <li key={i} className="grid grid-cols-[22px_1fr] gap-3 pb-4 relative">
                  {i < m.steps.length - 1 && <span className="absolute left-[10px] top-6 bottom-0 w-0.5" style={{ background: "var(--border)" }} aria-hidden="true" />}
                  <span className="w-[22px] h-[22px] rounded-full grid place-items-center z-10" style={{ background: s.state === "ok" ? "var(--ok)" : s.state === "warn" ? "var(--warn)" : s.state === "fail" ? "var(--danger)" : "var(--surface-2)", color: "#081018" }}>
                    {s.state === "ok" ? <Check size={13} /> : s.state === "wait" ? <Clock size={12} color="var(--ink)" /> : "!"}
                  </span>
                  <div><div className="flex gap-2 flex-wrap items-baseline"><b className="text-[14px]">{s.label}</b><span className="mono faint text-[12px]">{s.t}</span></div><div className={`text-[13px] muted ${expert ? "mono" : ""}`}>{s.detail}</div></div>
                </li>
              ))}
            </ol>

            {(m.outcome === "deferred" || m.outcome === "expired") && (
              <div className="flex gap-2 flex-wrap">
                <button className="btn btn-sm" onClick={() => notify("Prototype: retry requests need Developer or Admin permission and are audit-logged. Arrives in Phase 5.")}><RotateCcw size={14} /> Retry now</button>
                <span className="text-[12px] faint self-center">Retries are limited and logged so they can't be used to spam.</span>
              </div>
            )}
          </section>
        )}
      </div>

      <section className="glass p-5 mt-4">
        <h2 className="text-[18px] font-bold mb-3">By receiving provider (24 hours)</h2>
        <div className="scroll-x">
          <table className="w-full text-[14px] border-collapse min-w-[560px]">
            <thead><tr className="text-left muted text-[13px]"><th className="py-2 pr-3 font-semibold">Provider</th><th className="py-2 pr-3 font-semibold text-right">Share</th><th className="py-2 pr-3 font-semibold">Accepted</th><th className="py-2 pr-3 font-semibold text-right">Median time</th><th className="py-2 font-semibold">Note</th></tr></thead>
            <tbody>
              {PROVIDERS.map((p) => (
                <tr key={p.name} className="border-t border-[var(--border)]">
                  <td className="py-2.5 pr-3 font-semibold">{p.name}</td>
                  <td className="py-2.5 pr-3 text-right">{p.share}%</td>
                  <td className="py-2.5 pr-3 min-w-[160px]"><div className="flex items-center gap-2"><div className="flex-1 h-1.5 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${p.accepted}%`, background: p.accepted < 95 ? "var(--warn)" : "var(--ok)" }} /></div><span className="w-12 text-right">{p.accepted}%</span></div></td>
                  <td className="py-2.5 pr-3 text-right whitespace-nowrap">{p.p50}</td>
                  <td className="py-2.5 muted text-[13px]">{p.note || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
