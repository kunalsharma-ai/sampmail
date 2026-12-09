"use client";

import { useState } from "react";
import { Ban, Boxes, Cloud, Cpu, Flag, Lock, Pause, Play, Send, Server, ShieldAlert, Users } from "lucide-react";
import { atLeast, useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveAdmin } from "./LiveAdmin";

type Platform = "cloud" | "core";

const SERVICES = [
  { name: "Postfix (outbound, 4 nodes)", state: "ok", detail: "Queue 3,952 · oldest 41 s" },
  { name: "Dovecot (IMAP/POP, 3 nodes)", state: "ok", detail: "18,204 connections" },
  { name: "Rspamd", state: "ok", detail: "p95 scan 38 ms" },
  { name: "ClamAV", state: "warn", detail: "Signatures 26 hours old. Update retrying." },
  { name: "PostgreSQL (primary + 2 replicas)", state: "ok", detail: "Replica lag 0.2 s" },
  { name: "AI inference (vLLM, 2 GPUs)", state: "ok", detail: "p95 1.9 s · 41% busy" },
];

const TENANTS = [
  { name: "Acme Retail Pvt Ltd", plan: "Business", boxes: 48, sent: "92 K", flag: "" },
  { name: "Northwind Logistics", plan: "Business", boxes: 130, sent: "410 K", flag: "" },
  { name: "quickdeals-mailer", plan: "Starter", boxes: 2, sent: "61 K", flag: "Complaint rate 0.9% (limit 0.3%). Sending paused automatically." },
  { name: "Shree Clinics", plan: "Starter", boxes: 12, sent: "4 K", flag: "" },
];

interface Mod { id: string; name: string; purpose: string; from: string; pool: string; rate: string; today: number; limit: number; on: boolean; kinds: string[] }
const MODULES: Mod[] = [
  { id: "samptrek", name: "Samptrek", purpose: "Survey project management", from: "projects@samptrek.com", pool: "core-tx", rate: "2,000/h", today: 3_120, limit: 20_000, on: true, kinds: ["Project alerts", "Quota reached", "Reports"] },
  { id: "supply360", name: "Supply360", purpose: "Panel supply and invitations", from: "surveys@supply360.example", pool: "core-bulk", rate: "20,000/h", today: 42_900, limit: 150_000, on: true, kinds: ["Survey invitations", "Reminders"] },
  { id: "mfr", name: "MyFrequentRewards", purpose: "Panellist rewards", from: "verify@myfrequentrewards.com", pool: "core-otp", rate: "10,000/h", today: 18_440, limit: 60_000, on: true, kinds: ["OTP", "Redemption receipts", "Points updates"] },
  { id: "t2o", name: "Turn2Opinion", purpose: "Consumer panel", from: "hello@turn2opinion.example", pool: "core-bulk", rate: "10,000/h", today: 9_870, limit: 80_000, on: true, kinds: ["Survey invitations", "OTP"] },
  { id: "mho", name: "MyHealthOpinions", purpose: "Healthcare panel", from: "studies@myhealthopinions.example", pool: "core-tx", rate: "2,000/h", today: 640, limit: 10_000, on: true, kinds: ["Study invitations", "Consent receipts"] },
  { id: "sampbidx", name: "SampBidX", purpose: "Bidding and RFQs", from: "bids@sampbidx.example", pool: "core-tx", rate: "1,000/h", today: 212, limit: 5_000, on: true, kinds: ["Bid alerts", "Award notices"] },
  { id: "sampforce", name: "SampForce", purpose: "Field workforce", from: "crew@sampforce.example", pool: "core-tx", rate: "1,000/h", today: 0, limit: 5_000, on: false, kinds: ["Shift alerts"] },
  { id: "talk2tax", name: "Talk2Tax", purpose: "Tax services", from: "notices@talk2tax.example", pool: "core-tx", rate: "1,000/h", today: 88, limit: 5_000, on: true, kinds: ["Filing reminders", "Receipts"] },
];
const OTHER_MODULES = ["SampleAudience", "Sampcode", "SampCrew", "MADP"];

export function Admin() {
  return LIVE ? <LiveAdmin /> : <DemoAdmin />;
}

function DemoAdmin() {
  const { prefs, notify } = useStore();
  const expert = atLeast(prefs.mode, "expert");
  const [platform, setPlatform] = useState<Platform>("core");
  const [mods, setMods] = useState(MODULES);
  const [sel, setSel] = useState("supply360");
  const m = mods.find((x) => x.id === sel)!;
  const toggle = (id: string) => {
    setMods(mods.map((x) => (x.id === id ? { ...x, on: !x.on } : x)));
    const t = mods.find((x) => x.id === id)!;
    notify(t.on ? `${t.name} sending paused (preview only). Queued mail is held, not dropped.` : `${t.name} sending resumed (preview only).`);
  };

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Super Admin</h1><InfoButton id="super-admin" /><SimBadge />
        <span className="flex-1" />
        <div className="tabs" role="radiogroup" aria-label="Platform">
          <button role="radio" aria-checked={platform === "cloud"} aria-selected={platform === "cloud"} className="tab flex items-center gap-1.5" onClick={() => setPlatform("cloud")}><Cloud size={14} /> SampMail Cloud</button>
          <button role="radio" aria-checked={platform === "core"} aria-selected={platform === "core"} className="tab flex items-center gap-1.5" onClick={() => setPlatform("core")}><Lock size={14} /> SampMail Core</button>
        </div>
      </div>
      <p className="muted mt-1 max-w-[820px]">
        {platform === "cloud"
          ? "The commercial platform: every customer organisation, platform health, and abuse control. Staff can't read customer mail from here."
          : "Frequent Research's private platform for Sampledge modules. Separate servers, IPs, database and keys from Cloud; nothing is shared."}
      </p>

      <div className="glass p-3 mt-4 flex items-center gap-2 text-[13px]" style={{ borderColor: "var(--warn)" }}>
        <ShieldAlert size={16} className="tone-warn" /> Super admin actions need MFA within the last 15 minutes and are written to the audit log with your name.
      </div>

      {platform === "cloud" && (
        <div className="grid gap-4 mt-4">
          <div className="grid gap-3 grid-cols-2 lg:grid-cols-4">
            {[["Organisations", "1,284", Users], ["Mailboxes", "38,911", Boxes], ["Sent today", "4.2 M", Send], ["Mail servers", "11", Server]].map(([l, v, I]) => { const Icon = I as typeof Users; return (
              <div key={l as string} className="glass p-4"><Icon size={18} className="muted" /><div className="display text-[26px] font-extrabold mt-1">{v as string}</div><div className="text-[13px] muted">{l as string}</div></div>
            ); })}
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <section className="glass p-5">
              <h2 className="text-[18px] font-bold mb-3 flex items-center gap-2"><Cpu size={18} /> Platform health</h2>
              <ul className="list-none p-0 m-0 grid gap-1.5">
                {SERVICES.map((s) => (
                  <li key={s.name} className="flex items-start gap-2 p-2.5 rounded-[10px]" style={{ background: "var(--surface)" }}>
                    <span className={`dot mt-1.5 ${s.state === "ok" ? "tone-ok" : "tone-warn"}`} style={{ background: "currentColor" }} />
                    <div className="flex-1"><div className="text-[14px] font-semibold">{s.name}</div><div className="text-[12px] muted">{s.detail}</div></div>
                  </li>
                ))}
              </ul>
            </section>
            <section className="glass p-5">
              <h2 className="text-[18px] font-bold mb-3 flex items-center gap-2"><Flag size={18} /> Organisations</h2>
              <ul className="list-none p-0 m-0 grid gap-1.5">
                {TENANTS.map((t) => (
                  <li key={t.name} className="p-2.5 rounded-[10px] grid gap-1" style={{ background: "var(--surface)", border: t.flag ? "1px solid var(--danger)" : "1px solid transparent" }}>
                    <div className="flex items-center gap-2 flex-wrap"><b className="text-[14px] flex-1">{t.name}</b><span className="text-[12px] muted">{t.plan} · {t.boxes} mailboxes · {t.sent} sent this month</span></div>
                    {t.flag && (
                      <div className="flex gap-2 items-center flex-wrap"><span className="text-[13px] tone-danger flex-1">{t.flag}</span>
                        <button className="btn btn-sm" onClick={() => notify("Prototype: the abuse review workflow arrives in Phase 8.")}>Review</button>
                        <button className="btn btn-sm btn-ghost" onClick={() => notify("Suspension needs a second admin to approve (preview only).")}><Ban size={14} /> Suspend</button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </div>
      )}

      {platform === "core" && (
        <div className="grid gap-4 mt-4">
          <section className="glass p-5">
            <div className="flex items-center gap-2 flex-wrap mb-3">
              <h2 className="text-[18px] font-bold flex-1">Module mailer</h2><InfoButton id="module-mailer" />
              <span className="text-[13px] muted">One sending gateway for every Sampledge module, each with its own identity and limits.</span>
            </div>
            <div className="grid gap-4 lg:grid-cols-[minmax(0,420px)_1fr]">
              <ul className="list-none p-0 m-0 grid gap-1">
                {mods.map((x) => (
                  <li key={x.id}><button onClick={() => setSel(x.id)} aria-current={sel === x.id ? "true" : undefined} className="w-full text-left p-3 rounded-[12px] border-0 cursor-pointer grid gap-1" style={{ background: sel === x.id ? "var(--surface-2)" : "var(--surface)" }}>
                    <span className="flex items-center gap-2"><span className={`dot ${x.on ? "dot-live" : ""}`} style={{ background: x.on ? "var(--ok)" : "var(--warn)" }} /><b className="flex-1 text-[14px]">{x.name}</b><span className="text-[12px] muted">{x.today.toLocaleString("en-IN")} today</span></span>
                    <span className="h-1 rounded-full block" style={{ background: "var(--surface-2)" }}><span className="h-full rounded-full block" style={{ width: `${Math.min(100, (x.today / x.limit) * 100)}%`, background: "var(--accent)" }} /></span>
                  </button></li>
                ))}
                <li className="text-[12px] faint p-2">Not connected yet: {OTHER_MODULES.join(", ")}.</li>
              </ul>
              <div className="grid gap-3 content-start" aria-live="polite">
                <div className="flex items-start gap-3 flex-wrap">
                  <div className="flex-1"><h3 className="text-[20px] font-bold">{m.name}</h3><div className="text-[13px] muted">{m.purpose}</div></div>
                  <span className={`chip ${m.on ? "tone-ok" : "tone-warn"}`}><span className="dot" />{m.on ? "Sending" : "Paused"}</span>
                </div>
                <div className="grid gap-2 sm:grid-cols-2 text-[14px]">
                  {[["Sends as", m.from], ["Daily limit", `${m.today.toLocaleString("en-IN")} of ${m.limit.toLocaleString("en-IN")}`], ["Speed limit", m.rate], ["Server pool", m.pool]].map(([k, v]) => (
                    <div key={k} className="p-3 rounded-[12px]" style={{ background: "var(--surface)" }}><div className="text-[12px] muted">{k}</div><div className="font-semibold break-all">{v}</div></div>
                  ))}
                </div>
                <div><div className="text-[13px] muted mb-1">Allowed email types</div><div className="flex gap-1.5 flex-wrap">{m.kinds.map((k) => <span key={k} className="chip">{k}</span>)}</div></div>
                {expert && (
                  <pre className="mono text-[12px] p-3 rounded-[12px] overflow-x-auto m-0" style={{ background: "var(--surface)" }}>{`POST https://core-mail.internal/v1/modules/${m.id}/send
Authorization: Bearer smc_${m.id}_••••••••
{ "template": "${m.kinds[0].toLowerCase().replace(/\s+/g, "-")}", "to": "user@example.com",
  "vars": { ... }, "idempotency_key": "..." }`}</pre>
                )}
                <div className="flex gap-2 flex-wrap">
                  <button className="btn btn-sm" onClick={() => toggle(m.id)}>{m.on ? <><Pause size={14} /> Pause sending</> : <><Play size={14} /> Resume sending</>}</button>
                  <button className="btn btn-sm" onClick={() => notify(`Prototype: a test send from ${m.name} goes only to your own address. Arrives in Phase 5.`)}><Send size={14} /> Send test to me</button>
                </div>
                <p className="text-[12px] faint">Pausing holds queued mail instead of dropping it. OTP modules keep their 5-minute expiry, so held codes are discarded, not sent late.</p>
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
