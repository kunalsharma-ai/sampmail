"use client";

import { useState } from "react";
import { ChevronDown, Copy, Plus, RefreshCw } from "lucide-react";
import { atLeast, useStore } from "@/lib/store";
import { demoDomains, type CheckStatus } from "@/lib/demo-data";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveDomains } from "./LiveDomains";

const STATUS: Record<CheckStatus, { label: string; tone: string }> = {
  pass: { label: "Working", tone: "tone-ok" },
  warn: { label: "Needs attention", tone: "tone-warn" },
  fail: { label: "Problem", tone: "tone-danger" },
  pending: { label: "Waiting for you", tone: "tone-info" },
};

export const PLAIN: Record<string, string> = {
  ownership: "Proves you own this domain.",
  mx: "Tells the world to deliver your incoming mail to SampMail.",
  mta_sts: "Makes other mail servers use encryption when they deliver to you, so nobody can read or change mail on the way.",
  tls_rpt: "Other mail servers send daily reports of any trouble connecting to you securely.",
  spf: "Lists who may send email for your domain.",
  dkim: "Signs your emails so receivers can trust them.",
  dmarc: "Tells receivers what to do with fake emails using your name.",
};

const TROUBLE: Record<string, string> = {
  spf: "We found two SPF records on this domain. Receivers treat that as an error, so SPF fails. Merge them into the single record below and delete the old one. SampMail will re-check automatically every 10 minutes.",
  dkim: "The DKIM record is not visible yet. DNS changes can take up to an hour to appear. If it has been longer, check the host name is exactly sm1._domainkey.",
  dmarc: "DMARC is in monitoring mode. That is safe, but it doesn't stop spoofing yet. After two weeks of clean reports, move to quarantine.",
};

export const GUIDE: Record<string, string | undefined> = { spf: "spf", dkim: "dkim", dmarc: "dmarc", ownership: "domain", mx: "domain" };

export function Ring({ value }: { value: number }) {
  const r = 30, c = 2 * Math.PI * r, color = value >= 85 ? "var(--ok)" : value >= 60 ? "var(--warn)" : "var(--danger)";
  return (
    <svg width="76" height="76" viewBox="0 0 76 76" role="img" aria-label={`Health ${value} out of 100`}>
      <circle cx="38" cy="38" r={r} fill="none" stroke="var(--surface-2)" strokeWidth="7" />
      <circle cx="38" cy="38" r={r} fill="none" stroke={color} strokeWidth="7" strokeLinecap="round" strokeDasharray={`${(value / 100) * c} ${c}`} transform="rotate(-90 38 38)" />
      <text x="38" y="43" textAnchor="middle" fontSize="18" fontWeight="800" fill="var(--ink)" fontFamily="var(--font-display)">{value}</text>
    </svg>
  );
}

function DemoDomains() {
  const { prefs, notify } = useStore();
  const expert = atLeast(prefs.mode, "expert");
  const [sel, setSel] = useState(demoDomains[1].name);
  const [open, setOpen] = useState<string | null>("spf");
  const [newDomain, setNewDomain] = useState("");
  const [checking, setChecking] = useState(false);
  const d = demoDomains.find((x) => x.name === sel)!;

  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); notify("Record copied"); } catch { notify("Copy is not available here. Select the text instead."); } };
  const verify = () => { setChecking(true); setTimeout(() => { setChecking(false); notify("Prototype: checked simulated records. Real DNS lookups arrive in Phase 3."); }, 1100); };
  const addDomain = (e: React.FormEvent) => {
    e.preventDefault();
    const v = newDomain.trim().toLowerCase();
    if (!/^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/.test(v)) { notify("That doesn't look like a domain. Try something like yourcompany.com."); return; }
    notify(`Prototype: ${v} would now show its ownership record. Adding domains is built in Phase 3.`);
    setNewDomain("");
  };

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><h1 className="text-[32px] font-extrabold">Domains</h1><InfoButton id="domain" /><SimBadge /></div>
      <p className="muted mt-1">Your domains and whether email for them is set up correctly. SampMail never changes your DNS without your explicit permission.</p>

      <form onSubmit={addDomain} data-tour="domain-add" className="glass p-3 mt-5 flex gap-2 flex-wrap items-center" style={{ borderRadius: 18 }}>
        <label htmlFor="new-domain" className="sr-only">Domain to add</label>
        <input id="new-domain" className="input flex-1 min-w-[200px]" placeholder="yourcompany.com" value={newDomain} onChange={(e) => setNewDomain(e.target.value)} />
        <button className="btn btn-primary" type="submit"><Plus size={16} /> Add domain</button>
      </form>

      <div className="grid lg:grid-cols-[320px_1fr] gap-4 mt-4">
        <div className="grid gap-3 content-start" data-tour="domain-health">
          {demoDomains.map((x) => (
            <button key={x.name} onClick={() => setSel(x.name)} className="glass lum-border p-4 flex items-center gap-3 text-left cursor-pointer"
              style={{ borderColor: sel === x.name ? "var(--accent-2)" : undefined }} aria-pressed={sel === x.name}>
              <Ring value={x.health} />
              <span className="flex-1"><b className="block break-all">{x.name}</b>
                <span className="text-[13px] muted">{x.checks.filter((c) => c.status === "pass").length} of {x.checks.length} checks working</span>
                {x.primary && <span className="chip mt-1">Primary</span>}</span>
            </button>
          ))}
        </div>

        <section className="glass p-4 sm:p-5" data-tour="domain-checks">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-[20px] font-bold flex-1 break-all">{d.name}</h2>
            <button className="btn btn-sm" onClick={verify} disabled={checking}><RefreshCw size={14} className={checking ? "animate-spin" : ""} /> {checking ? "Checking…" : "Verify all"}</button>
          </div>
          <ul className="list-none p-0 m-0 mt-3 grid gap-2">
            {d.checks.map((c) => {
              const s = STATUS[c.status];
              const isOpen = open === c.id || expert;
              return (
                <li key={c.id} className="rounded-[16px] border border-[var(--border)]" style={{ background: "var(--surface)" }}>
                  <div className="flex items-center">
                    <button className="flex-1 min-w-0 flex items-center gap-3 p-3 text-left bg-transparent border-0 cursor-pointer" aria-expanded={isOpen} onClick={() => setOpen(open === c.id ? null : c.id)}>
                      <span className={`dot ${s.tone}`} />
                      <span className="flex-1"><b>{c.label}</b><span className="block text-[13px] muted">{PLAIN[c.id]}</span></span>
                      <span className={`chip ${s.tone}`}>{s.label}</span>
                      {!expert && <ChevronDown size={16} className="muted" style={{ transform: isOpen ? "rotate(180deg)" : undefined }} />}
                    </button>
                    {GUIDE[c.id] && <span className="pr-3"><InfoButton id={GUIDE[c.id]!} /></span>}
                  </div>
                  {isOpen && (
                    <div className="px-3 pb-3 grid gap-3">
                      {c.status !== "pass" && TROUBLE[c.id] && (
                        <div className="p-3 rounded-[12px] text-[14px]" style={{ background: "color-mix(in srgb, var(--warn) 10%, transparent)" }}>
                          <b>What happened and what to do: </b>{TROUBLE[c.id]}
                        </div>
                      )}
                      <div className="scroll-x">
                        <table className="w-full text-[13px] border-collapse">
                          <thead><tr className="text-left muted"><th className="pr-3 py-1">Type</th><th className="pr-3 py-1">Host</th><th className="py-1">Value</th></tr></thead>
                          <tbody><tr><td className="pr-3 py-1 mono">{c.record.type}</td><td className="pr-3 py-1 mono">{c.record.host}</td><td className="py-1 mono break-all">{c.record.value}</td></tr></tbody>
                        </table>
                      </div>
                      <div className="flex gap-2 flex-wrap">
                        <button className="btn btn-sm" onClick={() => copy(c.record.value)}><Copy size={13} /> Copy record</button>
                        <button className="btn btn-sm btn-ghost" onClick={verify}>Verify</button>
                        <a className="btn btn-sm btn-ghost" href="#help">Installation instructions</a>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </div>
  );
}

/** Real data when connected to the Core API; labelled simulated data otherwise. */
export function Domains() {
  return LIVE ? <LiveDomains /> : <DemoDomains />;
}
