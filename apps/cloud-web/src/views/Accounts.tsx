"use client";

import { useMemo, useState } from "react";
import { Ban, Download, FileUp, KeyRound, Plus, RotateCcw, Search, Upload, Users, X } from "lucide-react";
import { atLeast, useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveAccounts } from "./LiveAccounts";

type Status = "Active" | "Suspended" | "Invited";
interface Box { addr: string; name: string; type: "Person" | "Shared" | "Alias"; dept: string; used: number; quota: number; mfa: boolean; status: Status; last: string; delegates?: string[] }

const BOXES: Box[] = [
  { addr: "kunal@frequentresearch.com", name: "Kunal Sharma", type: "Person", dept: "Leadership", used: 18.4, quota: 50, mfa: true, status: "Active", last: "Now" },
  { addr: "priya@frequentresearch.com", name: "Priya Nair", type: "Person", dept: "IT", used: 6.1, quota: 25, mfa: true, status: "Active", last: "5 min ago" },
  { addr: "rahul@frequentresearch.com", name: "Rahul Verma", type: "Person", dept: "Operations", used: 23.7, quota: 25, mfa: false, status: "Active", last: "1 h ago" },
  { addr: "support@myfrequentrewards.com", name: "MFR Support", type: "Shared", dept: "Panel support", used: 31.2, quota: 100, mfa: true, status: "Active", last: "Now", delegates: ["Anita", "Joseph", "Asha (AI)"] },
  { addr: "bids@frequentresearch.com", name: "Bids", type: "Shared", dept: "Sales", used: 9.8, quota: 50, mfa: true, status: "Active", last: "20 min ago", delegates: ["Kunal", "Vikram (AI)"] },
  { addr: "careers@frequentresearch.com", name: "Careers", type: "Alias", dept: "HR", used: 0, quota: 0, mfa: true, status: "Active", last: "—" },
  { addr: "amit.old@frequentresearch.com", name: "Amit Joshi (left)", type: "Person", dept: "Field", used: 12.0, quota: 25, mfa: true, status: "Suspended", last: "3 weeks ago" },
  { addr: "neha@frequentresearch.com", name: "Neha Gupta", type: "Person", dept: "Research", used: 0, quota: 25, mfa: false, status: "Invited", last: "Not signed in yet" },
];

const CSV_SAMPLE = [
  { name: "Ritika Singh", addr: "ritika@frequentresearch.com", dept: "Research", ok: true, note: "" },
  { name: "Arjun Mehta", addr: "arjun@frequentresearch.com", dept: "Sales", ok: true, note: "" },
  { name: "Priya Nair", addr: "priya@frequentresearch.com", dept: "IT", ok: false, note: "Already exists. Will be skipped." },
  { name: "Sana Khan", addr: "sana@frequentresarch.com", dept: "HR", ok: false, note: "Domain frequentresarch.com isn't connected. Typo?" },
];

function DemoAccounts() {
  const { prefs, notify, go } = useStore();
  const expert = atLeast(prefs.mode, "expert");
  const [boxes, setBoxes] = useState(BOXES);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<"all" | Status | "nomfa">("all");
  const [picked, setPicked] = useState<string[]>([]);
  const [bulk, setBulk] = useState(false);

  const list = useMemo(() => boxes.filter((b) =>
    (filter === "all" || (filter === "nomfa" ? !b.mfa && b.status !== "Suspended" : b.status === filter)) &&
    (!q || `${b.addr} ${b.name} ${b.dept}`.toLowerCase().includes(q.toLowerCase()))), [boxes, q, filter]);

  const setStatus = (addrs: string[], status: Status) => {
    setBoxes(boxes.map((b) => (addrs.includes(b.addr) ? { ...b, status } : b)));
    setPicked([]);
    notify(status === "Suspended" ? `Suspended ${addrs.length} (preview only). Mail is kept and still received; sign-in is blocked.` : `Restored ${addrs.length} (preview only).`);
  };
  const toggle = (a: string) => setPicked(picked.includes(a) ? picked.filter((x) => x !== a) : [...picked, a]);

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Email Accounts</h1><InfoButton id="create-email" /><SimBadge />
        <span className="flex-1" />
        <button className="btn" onClick={() => setBulk(true)}><Upload size={15} /> Bulk create from CSV</button>
        <button className="btn btn-primary" onClick={() => go("create-email")}><Plus size={16} /> Create email account</button>
      </div>
      <p className="muted mt-1 max-w-[780px]">Everyone's mailboxes, shared mailboxes and aliases in one list. Suspending blocks sign-in but keeps all mail, so nothing is lost when someone leaves.</p>

      <div className="grid gap-3 mt-5 grid-cols-2 lg:grid-cols-4">
        {[["Mailboxes", boxes.filter((b) => b.type !== "Alias").length], ["Shared", boxes.filter((b) => b.type === "Shared").length], ["Without MFA", boxes.filter((b) => !b.mfa && b.status !== "Suspended").length], ["Storage used", `${boxes.reduce((s, b) => s + b.used, 0).toFixed(1)} GB`]].map(([l, v]) => (
          <div key={l as string} className="glass p-4"><div className={`display text-[24px] font-extrabold ${l === "Without MFA" && v ? "tone-warn" : ""}`}>{v}</div><div className="text-[13px] muted">{l}</div></div>
        ))}
      </div>

      <section className="glass p-4 mt-4">
        <div className="flex gap-2 flex-wrap items-center mb-3">
          <div className="flex items-center gap-2 px-3 h-11 rounded-[12px] border border-[var(--border)] flex-1 min-w-[220px]">
            <Search size={16} className="muted" />
            <input className="bg-transparent border-0 outline-none flex-1 text-[15px]" placeholder="Search by name, address or department" aria-label="Search accounts" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="tabs scroll-x" role="radiogroup" aria-label="Filter">
            {([["all", "All"], ["Active", "Active"], ["Suspended", "Suspended"], ["Invited", "Invited"], ["nomfa", "No MFA"]] as const).map(([k, l]) => <button key={k} role="radio" aria-checked={filter === k} aria-selected={filter === k} className="tab" onClick={() => setFilter(k)}>{l}</button>)}
          </div>
        </div>

        {picked.length > 0 && (
          <div className="flex gap-2 flex-wrap items-center p-2 mb-2 rounded-[12px]" style={{ background: "var(--surface-2)" }}>
            <b className="text-[14px] px-2">{picked.length} selected</b>
            <button className="btn btn-sm" onClick={() => setStatus(picked, "Suspended")}><Ban size={14} /> Suspend</button>
            <button className="btn btn-sm" onClick={() => setStatus(picked, "Active")}><RotateCcw size={14} /> Restore</button>
            <button className="btn btn-sm" onClick={() => notify("Prototype: password resets send a secure link to the user's recovery address.")}><KeyRound size={14} /> Reset password</button>
            <button className="btn btn-sm btn-ghost" onClick={() => setPicked([])}>Clear</button>
          </div>
        )}

        <div className="scroll-x">
          <table className="w-full text-[14px] border-collapse min-w-[760px]">
            <thead><tr className="text-left muted text-[13px]">
              <th className="py-2 pr-2 w-8"><span className="sr-only">Select</span></th><th className="py-2 pr-3 font-semibold">Account</th><th className="py-2 pr-3 font-semibold">Type</th><th className="py-2 pr-3 font-semibold">Storage</th><th className="py-2 pr-3 font-semibold">MFA</th><th className="py-2 pr-3 font-semibold">Status</th>{expert && <th className="py-2 font-semibold">Last sign-in</th>}
            </tr></thead>
            <tbody>
              {list.map((b) => { const pct = b.quota ? Math.round((b.used / b.quota) * 100) : 0; return (
                <tr key={b.addr} className="border-t border-[var(--border)]">
                  <td className="py-2.5 pr-2"><input type="checkbox" aria-label={`Select ${b.addr}`} checked={picked.includes(b.addr)} onChange={() => toggle(b.addr)} /></td>
                  <td className="py-2.5 pr-3"><div className="font-semibold">{b.name}</div><div className="text-[12px] muted">{b.addr} · {b.dept}</div>{b.delegates && <div className="text-[12px] faint flex items-center gap-1"><Users size={12} /> {b.delegates.join(", ")}</div>}</td>
                  <td className="py-2.5 pr-3"><span className="chip">{b.type}</span></td>
                  <td className="py-2.5 pr-3 min-w-[150px]">{b.quota ? <><div className="h-1.5 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${pct}%`, background: pct > 90 ? "var(--danger)" : pct > 75 ? "var(--warn)" : "var(--accent)" }} /></div><div className={`text-[12px] mt-0.5 ${pct > 90 ? "tone-danger" : "muted"}`}>{b.used} of {b.quota} GB{pct > 90 ? " · nearly full" : ""}</div></> : <span className="text-[12px] faint">Forwards only</span>}</td>
                  <td className="py-2.5 pr-3">{b.mfa ? <span className="tone-ok text-[13px]">On</span> : <span className="tone-warn text-[13px]">Off</span>}</td>
                  <td className="py-2.5 pr-3"><span className={`chip ${b.status === "Active" ? "tone-ok" : b.status === "Suspended" ? "tone-danger" : "tone-info"}`}>{b.status}</span></td>
                  {expert && <td className="py-2.5 text-[13px] muted whitespace-nowrap">{b.last}</td>}
                </tr>
              ); })}
              {list.length === 0 && <tr><td colSpan={7} className="py-6 text-center muted">No accounts match. Try a different filter or search.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      {bulk && (
        <>
          <div className="scrim fade-in" onClick={() => setBulk(false)} />
          <div role="dialog" aria-modal="true" aria-label="Bulk create accounts" className="glass glass-panel fade-in fixed z-[70] inset-x-3 top-[6vh] mx-auto max-w-[760px] p-5 grid gap-3 max-h-[88vh] overflow-y-auto">
            <div className="flex items-center"><h2 className="text-[20px] font-bold flex-1">Bulk create from CSV</h2><button className="icon-btn" aria-label="Close" onClick={() => setBulk(false)}><X size={18} /></button></div>
            <p className="text-[14px] muted m-0">Upload a CSV with name, email address and department. We check every row before anything is created.</p>
            <div className="flex gap-2 flex-wrap">
              <button className="btn btn-sm"><FileUp size={14} /> new-joiners-dec.csv (sample)</button>
              <button className="btn btn-sm btn-ghost" onClick={() => notify("Prototype: template download arrives in Phase 3.")}><Download size={14} /> Download CSV template</button>
            </div>
            <div className="grid gap-1.5">
              {CSV_SAMPLE.map((r) => (
                <div key={r.addr} className="flex gap-3 items-start p-2.5 rounded-[10px] text-[14px]" style={{ background: "var(--surface)", border: r.ok ? "1px solid transparent" : "1px solid var(--warn)" }}>
                  <span className={r.ok ? "tone-ok" : "tone-warn"}>{r.ok ? "✓" : "!"}</span>
                  <div className="flex-1"><b>{r.name}</b> · {r.addr} · {r.dept}{r.note && <div className="text-[13px] tone-warn">{r.note}</div>}</div>
                </div>
              ))}
            </div>
            <p className="text-[13px] muted m-0">2 accounts will be created with MFA required and a one-time welcome link. 2 rows need attention and will be skipped.</p>
            <div className="flex gap-2"><button className="btn btn-primary" onClick={() => { setBulk(false); notify("Prototype: no accounts were created. Bulk creation arrives in Phase 3."); }}>Create 2 accounts</button><button className="btn" onClick={() => setBulk(false)}>Cancel</button></div>
          </div>
        </>
      )}
    </div>
  );
}

export function Accounts() {
  return LIVE ? <LiveAccounts /> : <DemoAccounts />;
}
