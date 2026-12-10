"use client";

import { useMemo, useState } from "react";
import { Check, ChevronLeft, ChevronRight, CircleAlert, CircleX, Cloud, HardDrive, Loader2, Plus, Server, X } from "lucide-react";
import { atLeast, useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveServers } from "./LiveServers";

/* ---------------- topology visualisation ---------------- */

interface Node { id: string; label: string; sub: string; x: number; y: number; status: "ok" | "warn"; detail: string[] }
const NODES: Node[] = [
  { id: "net", label: "Internet", sub: "senders & receivers", x: 60, y: 150, status: "ok", detail: ["Inbound mail arrives on port 25", "Outbound mail leaves through IP pools"] },
  { id: "mx", label: "mx1 · Mumbai", sub: "Postfix inbound", x: 230, y: 70, status: "ok", detail: ["TLS 1.3, MTA-STS enforced", "Accepting 41 msg/min", "Certificate renews in 52 days"] },
  { id: "filter", label: "Filter", sub: "Rspamd + ClamAV", x: 400, y: 70, status: "ok", detail: ["Spam rejected today: 1,284", "Malware quarantined: 3", "Average scan 140 ms"] },
  { id: "store", label: "Mail storage", sub: "Dovecot", x: 570, y: 70, status: "ok", detail: ["38 mailboxes, 412 GB used of 2 TB", "IMAP sessions: 26", "Last backup 02:00, verified"] },
  { id: "apps", label: "Your apps", sub: "API & SMTP 587", x: 230, y: 230, status: "ok", detail: ["5 mail agents", "Authenticated submission only"] },
  { id: "queue", label: "Queues", sub: "otp · tx · batch", x: 400, y: 230, status: "warn", detail: ["otp-priority: 0 waiting", "transactional: 12 waiting", "survey-batch: 3,940 waiting (deferred by one provider)"] },
  { id: "pool", label: "IP pools", sub: "tx-pool-a · mkt-pool", x: 570, y: 230, status: "warn", detail: ["tx-pool-a: 2 IPs, 78% of warm-up limit", "mkt-pool: 3 IPs, warmed", "PTR records match for all IPs"] },
];
const EDGES: [string, string][] = [["net", "mx"], ["mx", "filter"], ["filter", "store"], ["apps", "queue"], ["queue", "pool"], ["pool", "net"]];

function Topology() {
  const [sel, setSel] = useState<string>("queue");
  const node = NODES.find((n) => n.id === sel)!;
  const pos = (id: string) => NODES.find((n) => n.id === id)!;
  return (
    <div className="grid lg:grid-cols-[1fr_280px] gap-4">
      <div className="scroll-x">
        <svg viewBox="0 0 660 300" className="w-full min-w-[560px]" role="group" aria-label="Mail flow (choose a part to read about it): inbound from the internet through mx1, the filter and storage; outbound from your apps through queues and IP pools.">
          <defs>
            <linearGradient id="edge" x1="0" x2="1"><stop offset="0" stopColor="var(--accent-2)" stopOpacity=".2" /><stop offset="1" stopColor="var(--accent-2)" stopOpacity=".9" /></linearGradient>
          </defs>
          <text x="230" y="22" fontSize="12" fill="var(--ink-faint)">Receiving</text>
          <text x="230" y="290" fontSize="12" fill="var(--ink-faint)">Sending</text>
          {EDGES.map(([a, b]) => {
            const A = pos(a), B = pos(b);
            const path = a === "pool" ? `M${A.x} ${A.y + 26} C ${A.x} 300, ${B.x} 300, ${B.x} ${B.y + 26}` : `M${A.x + 58} ${A.y} L ${B.x - 58} ${B.y}`;
            return (
              <g key={a + b}>
                <path d={path} fill="none" stroke="url(#edge)" strokeWidth="2" />
                <path d={path} fill="none" stroke="var(--accent-2)" strokeWidth="2" strokeDasharray="4 14" className="sm-flow" />
              </g>
            );
          })}
          {NODES.map((n) => (
            <g key={n.id} transform={`translate(${n.x - 58} ${n.y - 26})`} className="cursor-pointer" role="button" tabIndex={0} aria-pressed={sel === n.id}
              onClick={() => setSel(n.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") setSel(n.id); }}>
              <rect width="116" height="52" rx="14" fill="var(--surface-solid)" stroke={sel === n.id ? "var(--accent-2)" : "var(--border)"} strokeWidth={sel === n.id ? 2 : 1} />
              <circle cx="14" cy="16" r="4.5" fill={n.status === "ok" ? "var(--ok)" : "var(--warn)"} className="dot-live" />
              <text x="24" y="20" fontSize="12" fontWeight="700" fill="var(--ink)">{n.label}</text>
              <text x="12" y="38" fontSize="10.5" fill="var(--ink-soft)">{n.sub}</text>
            </g>
          ))}
        </svg>
      </div>
      <aside className="glass p-4" aria-live="polite">
        <div className="flex items-center gap-2"><span className={`dot ${node.status === "ok" ? "tone-ok" : "tone-warn"}`} /><b>{node.label}</b></div>
        <div className="text-[13px] muted">{node.sub}</div>
        <ul className="m-0 mt-3 pl-5 text-[14px] grid gap-1">{node.detail.map((d) => <li key={d}>{d}</li>)}</ul>
        <p className="text-[12px] faint mt-3 mb-0">Select any part of the diagram to inspect it.</p>
      </aside>
    </div>
  );
}

/* ---------------- server creation wizard ---------------- */

const Q = ["Server type", "Hosting", "Purpose", "Users", "Volume", "Storage", "Domains", "Security", "Review", "Deploy"];

type Check = { label: string; result: "pass" | "warn" | "fail"; note: string };

function ServerWizard({ onClose }: { onClose: () => void }) {
  const { notify } = useStore();
  const [s, setS] = useState(0);
  const [f, setF] = useState({ type: "dedicated", host: "sampmail", region: "Mumbai", vpsIp: "", purpose: ["business"] as string[], users: 50, perDay: 20000, storage: 10, domains: ["frequentresearch.com"] as string[], policies: ["mfa", "tls", "dmarc"] as string[] });
  const [phase, setPhase] = useState<"idle" | "running" | "done">("idle");
  const [done, setDone] = useState(0);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const toggle = (k: "purpose" | "domains" | "policies", v: string) => set({ [k]: f[k].includes(v) ? f[k].filter((x) => x !== v) : [...f[k], v] } as Partial<typeof f>);

  const rec = useMemo(() => {
    const cpu = f.perDay > 200000 ? 16 : f.perDay > 50000 ? 8 : 4;
    const ram = cpu * 4;
    const disk = Math.ceil((f.users * f.storage * 1.3) / 100) * 100;
    const ips = f.purpose.includes("marketing") ? Math.max(2, Math.ceil(f.perDay / 100000)) + 1 : f.perDay > 100000 ? 2 : 1;
    const warmDays = f.perDay > 100000 ? 30 : f.perDay > 20000 ? 14 : 7;
    return { cpu, ram, disk, ips, warmDays };
  }, [f]);

  const checks: Check[] = f.host === "vps"
    ? [
        { label: "SSH access with the key you added", result: "pass", note: "Connected as sampmail-agent." },
        { label: "IP address belongs to this server", result: "pass", note: "203.0.113.24 answers on the expected key." },
        { label: "Outbound port 25 open", result: "fail", note: "Your hosting provider blocks outbound port 25. Ask them to unblock it, or choose SampMail hosting." },
        { label: "Reverse DNS (PTR) can be set", result: "warn", note: "PTR currently points to the provider's default name." },
        { label: "Resources available", result: "pass", note: `${rec.cpu} CPU / ${rec.ram} GB RAM found.` },
        { label: "DNS for selected domains", result: "pass", note: "MX, SPF and DKIM can be generated." },
      ]
    : [
        { label: "Region capacity", result: "pass", note: `${f.region} has capacity for ${rec.cpu} CPU / ${rec.ram} GB.` },
        { label: "Clean IP addresses reserved", result: "pass", note: `${rec.ips} IP(s), not on any major blocklist.` },
        { label: "Outbound port 25 open", result: "pass", note: "SampMail network allows SMTP." },
        { label: "Reverse DNS (PTR) can be set", result: "pass", note: "Will be set to mail.<your-domain>." },
        { label: "DNS for selected domains", result: "pass", note: "MX, SPF and DKIM can be generated." },
        { label: "Permissions", result: "pass", note: "You are an Infrastructure Admin." },
      ];
  const canDeploy = checks.every((c) => c.result !== "fail");

  const run = () => {
    setPhase("running"); setDone(0);
    checks.forEach((_, i) => window.setTimeout(() => { setDone(i + 1); if (i === checks.length - 1) setPhase("done"); }, 500 * (i + 1)));
  };

  const Opt = ({ on, onClick, title, desc, icon }: { on: boolean; onClick: () => void; title: string; desc: string; icon?: React.ReactNode }) => (
    <button role="radio" aria-checked={on} onClick={onClick} className="text-left p-4 rounded-[16px] border cursor-pointer flex gap-3"
      style={{ borderColor: on ? "var(--accent-2)" : "var(--border)", background: on ? "var(--surface-2)" : "var(--surface)" }}>
      {icon}<span><b className="block">{title}</b><span className="text-[13px] muted">{desc}</span></span>
    </button>
  );
  const Chk = ({ on, onClick, label }: { on: boolean; onClick: () => void; label: string }) => (
    <button aria-pressed={on} onClick={onClick} className="chip cursor-pointer" style={{ borderColor: on ? "var(--accent-2)" : undefined, padding: "6px 12px" }}>{on && <Check size={12} />}{label}</button>
  );

  return (
    <>
      <div className="scrim fade-in" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-labelledby="sv-title" className="glass glass-panel fade-in fixed z-[70] inset-x-3 top-[3vh] bottom-[3vh] mx-auto max-w-[820px] flex flex-col overflow-hidden">
        <header className="p-5 pb-3 flex items-center gap-3">
          <div className="dim-icon"><Server size={20} /></div>
          <div className="flex-1"><h2 id="sv-title" className="text-[21px] font-bold">Create a mail server</h2><div className="text-[13px] muted">Question {s + 1} of {Q.length}: {Q[s]}</div></div>
          <InfoButton id="mail-server" />
          <button className="icon-btn" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="px-5"><div className="h-1.5 rounded-full" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full transition-all" style={{ width: `${((s + 1) / Q.length) * 100}%`, background: "linear-gradient(90deg, var(--accent-2), var(--accent))" }} /></div></div>

        <div className="flex-1 overflow-y-auto p-5 grid gap-4 content-start">
          {s === 0 && (<><h3 className="text-[19px] font-bold">What type of mail server do you need?</h3>
            <div className="grid sm:grid-cols-2 gap-2" role="radiogroup">
              <Opt on={f.type === "dedicated"} onClick={() => set({ type: "dedicated" })} title="Dedicated" desc="Your own server and IP reputation." />
              <Opt on={f.type === "module"} onClick={() => set({ type: "module" })} title="Module-level instance" desc="One Sampledge module, e.g. Supply360, gets its own server." />
              <Opt on={f.type === "ha"} onClick={() => set({ type: "ha" })} title="High availability" desc="Two or more servers with failover." />
              <Opt on={f.type === "hybrid"} onClick={() => set({ type: "hybrid" })} title="Hybrid" desc="Some mailboxes on-premise, some in SampMail." />
            </div></>)}
          {s === 1 && (<><h3 className="text-[19px] font-bold">Where do you want to host it?</h3>
            <div className="grid gap-2" role="radiogroup">
              <Opt on={f.host === "sampmail"} onClick={() => set({ host: "sampmail" })} title="SampMail infrastructure" desc="We provide the machine, IPs and network. Easiest." icon={<Cloud size={20} className="tone-info shrink-0" />} />
              <Opt on={f.host === "vps"} onClick={() => set({ host: "vps" })} title="My own VPS or cloud server" desc="You give SampMail access; we install and manage the mail software." icon={<Server size={20} className="tone-info shrink-0" />} />
              <Opt on={f.host === "onprem"} onClick={() => set({ host: "onprem" })} title="My own physical server (on-premise)" desc="A secure agent connects your server to SampMail." icon={<HardDrive size={20} className="tone-info shrink-0" />} />
            </div>
            {f.host === "sampmail" && <div className="field"><label htmlFor="sv-region">Region</label><select id="sv-region" className="input" value={f.region} onChange={(e) => set({ region: e.target.value })}>{["Mumbai", "Singapore", "Frankfurt", "Virginia"].map((r) => <option key={r}>{r}</option>)}</select></div>}
            {f.host !== "sampmail" && <div className="field"><label htmlFor="sv-ip">Server IP address</label><input id="sv-ip" className="input mono" placeholder="203.0.113.24" value={f.vpsIp} onChange={(e) => set({ vpsIp: e.target.value })} /><div className="hint">The next screens check access, IP ownership and port 25 before anything is installed.</div></div>}
          </>)}
          {s === 2 && (<><h3 className="text-[19px] font-bold">What will the server be used for?</h3><p className="m-0 muted">Pick all that apply. Marketing mail gets separate IPs so it can never hurt your one-time codes.</p>
            <div className="flex gap-2 flex-wrap">{[["business", "Business email (mailboxes)"], ["transactional", "Transactional / OTP"], ["marketing", "Marketing & newsletters"], ["survey", "Survey invitations"]].map(([v, l]) => <Chk key={v} on={f.purpose.includes(v)} onClick={() => toggle("purpose", v)} label={l} />)}</div></>)}
          {s === 3 && (<><h3 className="text-[19px] font-bold">How many people will use it?</h3>
            <div className="field"><label htmlFor="sv-users">Mailbox users: <b>{f.users}</b></label><input id="sv-users" type="range" min={0} max={2000} step={10} value={f.users} onChange={(e) => set({ users: +e.target.value })} className="w-full accent-[var(--accent)]" /></div></>)}
          {s === 4 && (<><h3 className="text-[19px] font-bold">How many emails will you send per day?</h3>
            <div className="field"><label htmlFor="sv-vol">About <b>{f.perDay.toLocaleString("en-IN")}</b> per day</label><input id="sv-vol" type="range" min={1000} max={500000} step={1000} value={f.perDay} onChange={(e) => set({ perDay: +e.target.value })} className="w-full accent-[var(--accent)]" /><div className="hint">New IP addresses have to build trust gradually. Higher volume means a longer warm-up.</div></div></>)}
          {s === 5 && (<><h3 className="text-[19px] font-bold">How much storage per mailbox?</h3>
            <div className="tabs" role="radiogroup">{[5, 10, 25, 50, 100].map((g) => <button key={g} role="radio" aria-checked={f.storage === g} className="tab" onClick={() => set({ storage: g })}>{g} GB</button>)}</div>
            <div className="hint">Total with 30% headroom: about {Math.ceil((f.users * f.storage * 1.3) / 100) * 100} GB.</div></>)}
          {s === 6 && (<><h3 className="text-[19px] font-bold">Which domains will be connected?</h3>
            <div className="flex gap-2 flex-wrap">{["frequentresearch.com", "myfrequentrewards.com", "turn2opinion.com", "supply360.example"].map((d) => <Chk key={d} on={f.domains.includes(d)} onClick={() => toggle("domains", d)} label={d} />)}</div>
            {f.domains.length === 0 && <div className="error-text">Choose at least one domain.</div>}</>)}
          {s === 7 && (<><h3 className="text-[19px] font-bold">Which security policies are required?</h3>
            <div className="flex gap-2 flex-wrap">{[["mfa", "MFA for all users"], ["tls", "Require TLS (MTA-STS)"], ["dmarc", "Enforce DMARC"], ["av", "Attachment scanning"], ["geo", "Block sign-in outside India"], ["dlp", "Data-loss prevention"]].map(([v, l]) => <Chk key={v} on={f.policies.includes(v)} onClick={() => toggle("policies", v)} label={l} />)}</div>
            {!f.policies.includes("mfa") && <div role="alert" className="p-3 rounded-[12px] border tone-warn text-[14px]" style={{ borderColor: "currentColor" }}><b>Security warning:</b> without MFA, one leaked password exposes a whole mailbox.</div>}</>)}
          {s === 8 && (<><h3 className="text-[19px] font-bold">Recommended configuration</h3>
            <dl className="grid sm:grid-cols-3 gap-4 m-0">
              {[["Compute", `${rec.cpu} vCPU, ${rec.ram} GB RAM`], ["Storage", `${rec.disk} GB encrypted`], ["IP addresses", `${rec.ips} (${f.purpose.includes("marketing") ? "transactional and marketing pools kept separate" : "transactional pool"})`], ["Software", "Postfix, Dovecot, Rspamd, ClamAV"], ["Warm-up", `${rec.warmDays} days to full volume`], ["Backups", "Nightly, 30-day retention, restore-tested weekly"]].map(([k, v]) => <div key={k}><dt className="text-[13px] muted">{k}</dt><dd className="m-0 font-semibold">{v}</dd></div>)}
            </dl>
            <div className="glass p-4" style={{ borderRadius: 16 }}><b>Impact preview</b><ul className="m-0 mt-2 pl-5 text-[14px] grid gap-1"><li>No existing mailboxes move until you approve a migration.</li><li>DNS for {f.domains.join(", ") || "no domains"} will need new records; SampMail shows each one.</li><li>Rollback: the server can be removed before any mail is routed to it.</li></ul></div></>)}
          {s === 9 && (<><h3 className="text-[19px] font-bold">Check, then deploy</h3>
            <div className="p-3 rounded-[12px] border tone-warn text-[14px]" style={{ borderColor: "currentColor" }}>Prototype: these checks are simulated. Real validation and provisioning arrive in Phase 3.</div>
            <ul className="list-none p-0 m-0 grid gap-2">
              {checks.map((c, i) => {
                const shown = phase !== "idle" && done > i;
                return (
                  <li key={c.label} className="flex gap-3 p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
                    {!shown ? (phase === "running" && done === i ? <Loader2 size={18} className="animate-spin tone-info shrink-0" /> : <span className="w-[18px] h-[18px] rounded-full border border-[var(--border)] shrink-0" />)
                      : c.result === "pass" ? <Check size={18} className="tone-ok shrink-0" /> : c.result === "warn" ? <CircleAlert size={18} className="tone-warn shrink-0" /> : <CircleX size={18} className="tone-danger shrink-0" />}
                    <span><b className="block text-[14px]">{c.label}</b>{shown && <span className="text-[13px] muted">{c.note}</span>}</span>
                  </li>
                );
              })}
            </ul>
            {phase === "done" && (canDeploy
              ? <div className="p-3 rounded-[12px] tone-ok font-semibold" style={{ background: "color-mix(in srgb, var(--ok) 10%, transparent)" }}>All checks passed. In the real product, Deploy installs and tests the server, and it only shows as running once a test email goes both ways.</div>
              : <div role="alert" className="p-3 rounded-[12px] tone-danger" style={{ background: "color-mix(in srgb, var(--danger) 10%, transparent)" }}><b>Deployment blocked.</b> Fix the failed check above, then run the checks again. SampMail never marks a server as deployed when a check fails.</div>)}
          </>)}
        </div>

        <footer className="p-4 border-t border-[var(--border)] flex items-center gap-2">
          <button className="btn" disabled={s === 0 || phase === "running"} onClick={() => { setS(s - 1); setPhase("idle"); }}><ChevronLeft size={16} /> Back</button>
          <span className="flex-1" />
          {s < 9 && <button className="btn btn-primary" disabled={s === 6 && f.domains.length === 0} onClick={() => setS(s + 1)}>Continue <ChevronRight size={16} /></button>}
          {s === 9 && phase !== "done" && <button className="btn btn-primary" disabled={phase === "running"} onClick={run}>Run checks</button>}
          {s === 9 && phase === "done" && (canDeploy
            ? <button className="btn btn-primary" onClick={() => { notify("Prototype: nothing was deployed. Real deployment arrives in Phase 3."); onClose(); }}>Deploy</button>
            : <button className="btn" onClick={() => { setS(1); setPhase("idle"); }}>Change hosting</button>)}
        </footer>
      </div>
    </>
  );
}

function DemoServers() {
  const { prefs } = useStore();
  const [wiz, setWiz] = useState(false);
  const expert = atLeast(prefs.mode, "expert");
  const servers = [
    { name: "mx1", where: "SampMail · Mumbai", role: "Inbound + mailboxes", status: "Running", tone: "tone-ok", cpu: 34, disk: 21 },
    { name: "mx2", where: "SampMail · Singapore", role: "Standby (failover)", status: "Running", tone: "tone-ok", cpu: 8, disk: 21 },
    { name: "tx-1", where: "SampMail · Mumbai", role: "Transactional sending", status: "Busy", tone: "tone-warn", cpu: 78, disk: 12 },
  ];
  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Mail Servers</h1><InfoButton id="mail-server" /><SimBadge />
        <span className="flex-1" />
        <button className="btn btn-primary" data-tour="sv-create" onClick={() => setWiz(true)}><Plus size={16} /> Create mail server</button>
      </div>
      <p className="muted mt-1 max-w-[760px]">The servers that receive, filter, store and send your email, and how mail flows between them right now.</p>

      <section data-tour="sv-flow" className="glass p-5 mt-5"><h2 className="text-[18px] font-bold mb-3">Live mail flow</h2><Topology /></section>

      <section className="mt-6 grid gap-3 grid-cols-[repeat(auto-fill,minmax(280px,1fr))]">
        {servers.map((v) => (
          <article key={v.name} className="glass lum-border p-4 grid gap-3 content-start">
            <div className="flex items-center gap-2"><span className={`dot dot-live ${v.tone}`} /><b className="flex-1">{v.name}</b><span className={`chip ${v.tone}`}>{v.status}</span></div>
            <div className="text-[13px] muted">{v.where} · {v.role}</div>
            {[["CPU", v.cpu], ["Disk", v.disk]].map(([k, n]) => (
              <div key={k as string} className="text-[13px]"><div className="flex justify-between"><span className="muted">{k}</span><span>{n}%</span></div>
                <div className="h-1.5 rounded-full mt-1" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${n}%`, background: (n as number) > 70 ? "var(--warn)" : "var(--ok)" }} /></div></div>
            ))}
            {expert && <div className="text-[12px] mono faint">postfix 3.9 · dovecot 2.4 · rspamd 3.11 · config v42</div>}
          </article>
        ))}
      </section>
      {wiz && <ServerWizard onClose={() => setWiz(false)} />}
    </div>
  );
}

export function Servers() {
  return LIVE ? <LiveServers /> : <DemoServers />;
}
