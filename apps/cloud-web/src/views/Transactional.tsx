"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, Eye, EyeOff, Plus, Search, X, Zap } from "lucide-react";
import { atLeast, useStore } from "@/lib/store";
import { demoAgents, demoEvents, demoHourly, eventTone, type MailAgent } from "@/lib/demo-transactional";
import { demoDomains } from "@/lib/demo-data";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveModules } from "./LiveModules";

const fmt = (n: number) => n.toLocaleString("en-IN");

function VolumeChart() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  const H = 180, pad = { l: 44, r: 8, t: 10, b: 24 };
  const max = Math.max(...demoHourly.map((d) => d.accepted + d.deferred + d.bounced));
  const top = Math.ceil(max / 1000) * 1000;
  const bw = (w - pad.l - pad.r) / 24;
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / top);
  const narrow = w < 520;
  return (
    <div ref={ref} className="relative w-full" style={{ height: H }}>
      <svg width={w} height={H} role="img" aria-label="Emails per hour over the last 24 hours: accepted, deferred and bounced">
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={pad.l} x2={w - pad.r} y1={y(top * f)} y2={y(top * f)} stroke="var(--border)" />
            <text x={pad.l - 6} y={y(top * f) + 4} textAnchor="end" fontSize="11" fill="var(--ink-faint)">{fmt(top * f)}</text>
          </g>
        ))}
        {demoHourly.map((d, i) => {
          const x = pad.l + i * bw + bw * 0.18, bwi = bw * 0.64;
          const a = y(d.accepted), df = y(d.accepted + d.deferred), b = y(d.accepted + d.deferred + d.bounced);
          return (
            <g key={d.h}>
              <rect x={x} y={a} width={bwi} height={H - pad.b - a} rx="2" fill="var(--accent)" opacity=".9"><title>{`${d.h}:00 accepted ${fmt(d.accepted)}, deferred ${d.deferred}, bounced ${d.bounced}`}</title></rect>
              <rect x={x} y={df} width={bwi} height={a - df} fill="var(--warn)" />
              <rect x={x} y={b} width={bwi} height={df - b} fill="var(--danger)" />
              {(!narrow ? d.h % 3 === 0 : d.h % 6 === 0) && <text x={x + bwi / 2} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--ink-faint)">{`${d.h}:00`}</text>}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

const randKey = (prefix: string, n = 28) => {
  const c = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const a = new Uint32Array(n); crypto.getRandomValues(a);
  return prefix + Array.from(a, (x) => c[x % c.length]).join("");
};

const AGENT_STEPS = ["Application", "Sender", "Limits & webhooks", "Credentials", "Connect"];

function AgentWizard({ onClose, onCreate }: { onClose: () => void; onCreate: (a: MailAgent) => void }) {
  const { notify, prefs } = useStore();
  const expert = atLeast(prefs.mode, "expert");
  const [step, setStep] = useState(0);
  const [touched, setTouched] = useState(false);
  const [f, setF] = useState({ app: "", name: "", kind: "otp", local: "no-reply", domain: demoDomains[0].name, replyTo: "", limit: 5000, ttl: 5, webhook: "", mode: "test" as "test" | "production", ipAllow: "" });
  const [keys] = useState(() => ({ api: randKey("sm_test_"), smtpUser: randKey("smtp_", 10), smtpPass: randKey("", 24), secret: randKey("whsec_", 24) }));
  const [reveal, setReveal] = useState(false);
  const [lang, setLang] = useState<"curl" | "node" | "smtp">("curl");
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));

  const errs: Record<string, string> = {};
  if (!f.app.trim()) errs.app = "Which application will send these emails?";
  if (!f.name.trim()) errs.name = "Give the agent a name you'll recognise.";
  if (!/^[a-z0-9._-]+$/.test(f.local)) errs.local = "Use lowercase letters, numbers, dots or hyphens.";
  if (f.webhook && !/^https:\/\/[^\s]+$/.test(f.webhook)) errs.webhook = "Webhooks must use https://";
  const stepKeys: Record<number, string[]> = { 0: ["app", "name"], 1: ["local"], 2: ["webhook"] };
  const blocked = (stepKeys[step] ?? []).some((k) => errs[k]);
  const E = ({ k }: { k: string }) => (touched && errs[k] ? <div className="error-text" role="alert">{errs[k]}</div> : null);
  const sender = `${f.local}@${f.domain}`;

  const copy = async (t: string) => { try { await navigator.clipboard.writeText(t); notify("Copied"); } catch { notify("Copy is not available here. Select the text instead."); } };

  const snippet = {
    curl: `curl https://api.sampmail.example/v1/messages \\
  -H "Authorization: Bearer ${reveal ? keys.api : "sm_test_••••••••"}" \\
  -H "Idempotency-Key: otp-7731-$(date +%s)" \\
  -H "Content-Type: application/json" \\
  -d '{
    "from": "${sender}",
    "to": ["user@example.com"],
    "template": "otp-verification",
    "data": { "code": "482913", "minutes": ${f.ttl} },
    "expires_in": ${f.ttl * 60}
  }'`,
    node: `import { SampMail } from "@sampmail/sdk";

const sm = new SampMail(process.env.SAMPMAIL_API_KEY);

await sm.messages.send({
  from: "${sender}",
  to: ["user@example.com"],
  template: "otp-verification",
  data: { code: "482913", minutes: ${f.ttl} },
  expiresIn: ${f.ttl * 60},
  idempotencyKey: \`otp-\${userId}-\${attempt}\`,
});`,
    smtp: `Host:      smtp.sampmail.example
Port:      587 (STARTTLS) or 465 (TLS)
Username:  ${keys.smtpUser}
Password:  ${reveal ? keys.smtpPass : "••••••••••••"}
From:      ${sender}`,
  };

  const finish = () => {
    onCreate({ id: "ag_new_" + Date.now(), name: f.name, app: f.app, sender, mode: f.mode, sent24h: 0, accepted: 0, bounced: 0, p95ms: 0, status: "healthy", queue: f.kind === "otp" ? "otp-priority" : "transactional" });
    notify("Prototype: agent added to this page only. Real agents and keys arrive in Phase 5.");
    onClose();
  };

  return (
    <>
      <div className="scrim fade-in" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-labelledby="ag-title" className="glass glass-panel fade-in fixed z-[70] inset-x-3 top-[4vh] bottom-[4vh] mx-auto max-w-[760px] flex flex-col overflow-hidden">
        <header className="p-5 pb-3 flex items-center gap-3">
          <div className="dim-icon" style={{ ["--c1" as string]: "#E7C58B", ["--c2" as string]: "#FF7185" }}><Zap size={20} /></div>
          <div className="flex-1"><h2 id="ag-title" className="text-[21px] font-bold">Create a mail agent</h2><div className="text-[13px] muted">Lets one application send emails through SampMail.</div></div>
          <InfoButton id="transactional" />
          <button className="icon-btn" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </header>
        <ol className="list-none m-0 px-5 flex gap-1.5 scroll-x pb-1" aria-label="Progress">
          {AGENT_STEPS.map((s, i) => (
            <li key={s} aria-current={i === step ? "step" : undefined} className="shrink-0 px-3 h-8 rounded-full text-[12px] font-semibold border flex items-center gap-1.5"
              style={{ borderColor: i === step ? "var(--accent-2)" : "var(--border)", color: i <= step ? "var(--ink)" : "var(--ink-faint)" }}>
              {i < step ? <Check size={12} className="tone-ok" /> : i + 1} {s}
            </li>
          ))}
        </ol>

        <div className="flex-1 overflow-y-auto p-5 grid gap-5 content-start">
          {step === 0 && (
            <>
              <div className="field"><label htmlFor="ag-app">Application</label><input id="ag-app" className="input" placeholder="MyFrequentRewards" value={f.app} onChange={(e) => set({ app: e.target.value, name: f.name || "" })} /><E k="app" /></div>
              <div className="field"><label htmlFor="ag-name">Agent name</label><input id="ag-name" className="input" placeholder="MFR OTP" value={f.name} onChange={(e) => set({ name: e.target.value })} /><div className="hint">One agent per kind of email keeps reports and limits clear.</div><E k="name" /></div>
              <fieldset className="border-0 p-0 m-0"><legend className="text-[13px] font-semibold muted mb-2">What will it send?</legend>
                <div className="grid sm:grid-cols-3 gap-2" role="radiogroup">
                  {[["otp", "One-time codes", "Fast queue, expires if late"], ["account", "Account emails", "Welcome, password reset, alerts"], ["billing", "Invoices & receipts", "Attachments, longer retention"]].map(([id, l, d]) => (
                    <button key={id} role="radio" aria-checked={f.kind === id} onClick={() => set({ kind: id })} className="text-left p-3 rounded-[14px] border cursor-pointer"
                      style={{ borderColor: f.kind === id ? "var(--accent-2)" : "var(--border)", background: f.kind === id ? "var(--surface-2)" : "var(--surface)" }}>
                      <b className="block text-[14px]">{l}</b><span className="text-[12px] muted">{d}</span>
                    </button>
                  ))}
                </div>
              </fieldset>
              <div className="p-3 rounded-[12px] text-[14px]" style={{ background: "color-mix(in srgb, var(--warn) 10%, transparent)" }}>Transactional agents may only send messages a person needs about their own account or action. Promotions go through Campaigns, on separate IP addresses.</div>
            </>
          )}
          {step === 1 && (
            <>
              <div className="field"><label htmlFor="ag-local">Send from</label>
                <div className="flex items-center gap-2 flex-wrap">
                  <input id="ag-local" className="input flex-1 min-w-[140px]" value={f.local} onChange={(e) => set({ local: e.target.value.toLowerCase().trim() })} />
                  <span className="muted">@</span>
                  <select className="input flex-1 min-w-[180px]" aria-label="Domain" value={f.domain} onChange={(e) => set({ domain: e.target.value })}>
                    {demoDomains.map((d) => <option key={d.name} value={d.name} disabled={d.health < 60}>{d.name}{d.health < 60 ? " (fix DNS first)" : ""}</option>)}
                  </select>
                </div>
                <E k="local" />
              </div>
              <div className="field"><label htmlFor="ag-reply">Reply-to address (optional)</label><input id="ag-reply" className="input" placeholder="support@…" value={f.replyTo} onChange={(e) => set({ replyTo: e.target.value })} /><div className="hint">Where replies go if someone answers an automatic email.</div></div>
            </>
          )}
          {step === 2 && (
            <>
              <div className="field"><label htmlFor="ag-limit">Daily sending limit: <b>{fmt(f.limit)}</b></label><input id="ag-limit" type="range" min={500} max={100000} step={500} value={f.limit} onChange={(e) => set({ limit: +e.target.value })} className="w-full accent-[var(--accent)]" /><div className="hint">Stops runaway loops in your app from sending thousands of emails by mistake.</div></div>
              {f.kind === "otp" && <div className="field"><label htmlFor="ag-ttl">Codes expire after: <b>{f.ttl} minutes</b></label><input id="ag-ttl" type="range" min={1} max={15} value={f.ttl} onChange={(e) => set({ ttl: +e.target.value })} className="w-full accent-[var(--accent)]" /><div className="hint">If a code can't be delivered in time, SampMail drops it and tells your app, instead of delivering a useless code.</div></div>}
              <div className="field"><label htmlFor="ag-wh">Delivery webhook URL (optional)</label><input id="ag-wh" className="input" placeholder="https://yourapp.com/hooks/sampmail" value={f.webhook} onChange={(e) => set({ webhook: e.target.value })} /><div className="hint">SampMail tells your app when each email is delivered, bounced or expired. Every call is signed.</div><E k="webhook" /></div>
              {expert && <div className="field"><label htmlFor="ag-ip">IP allowlist (Expert)</label><input id="ag-ip" className="input mono" placeholder="203.0.113.10/32, 198.51.100.0/24" value={f.ipAllow} onChange={(e) => set({ ipAllow: e.target.value })} /><div className="hint">Only these server addresses may use the credentials.</div></div>}
              <fieldset className="border-0 p-0 m-0"><legend className="text-[13px] font-semibold muted mb-2">Mode</legend>
                <div className="tabs" role="radiogroup">{(["test", "production"] as const).map((m) => <button key={m} role="radio" aria-checked={f.mode === m} aria-selected={f.mode === m} className="tab" onClick={() => set({ mode: m })}>{m === "test" ? "Test (sandbox, nothing delivered)" : "Production"}</button>)}</div>
              </fieldset>
            </>
          )}
          {step === 3 && (
            <>
              <div className="p-3 rounded-[12px] border tone-warn text-[14px]" style={{ borderColor: "currentColor" }}>These are sample values generated in your browser. They do not work anywhere. Real keys are shown once, at creation, in Phase 5.</div>
              {[["API key", reveal ? keys.api : "sm_test_" + "•".repeat(20), keys.api], ["SMTP username", keys.smtpUser, keys.smtpUser], ["SMTP password", reveal ? keys.smtpPass : "•".repeat(20), keys.smtpPass], ["Webhook signing secret", reveal ? keys.secret : "whsec_" + "•".repeat(18), keys.secret]].map(([k, shown, real]) => (
                <div key={k} className="field"><label>{k}</label>
                  <div className="flex gap-2"><code className="input mono flex items-center overflow-x-auto whitespace-nowrap">{shown}</code><button className="btn" onClick={() => copy(real)} aria-label={`Copy ${k}`}><Copy size={15} /></button></div>
                </div>
              ))}
              <button className="btn btn-sm btn-ghost justify-self-start" onClick={() => setReveal(!reveal)}>{reveal ? <EyeOff size={14} /> : <Eye size={14} />} {reveal ? "Hide" : "Reveal"} values</button>
              <div className="hint">Store these in your server's secret settings. Never put them in website or mobile app code that users can see.</div>
            </>
          )}
          {step === 4 && (
            <>
              <p className="m-0 muted">Pick how your application connects. Every API request takes an <b>Idempotency-Key</b>, so a retry never sends the same email twice.</p>
              <div className="tabs" role="tablist">{(["curl", "node", "smtp"] as const).map((l) => <button key={l} role="tab" aria-selected={lang === l} className="tab" onClick={() => setLang(l)}>{l === "curl" ? "REST (curl)" : l === "node" ? "Node.js SDK" : "SMTP"}</button>)}</div>
              <div className="relative">
                <pre className="mono m-0 p-4 rounded-[14px] overflow-x-auto text-[12.5px] leading-relaxed" style={{ background: "color-mix(in srgb, var(--surface-solid) 80%, black)", border: "1px solid var(--border)" }}>{snippet[lang]}</pre>
                <button className="btn btn-sm absolute top-2 right-2" onClick={() => copy(snippet[lang])}><Copy size={13} /> Copy</button>
              </div>
              <p className="text-[12px] faint m-0">The API host and SDK are the Phase 5 design. They are not live yet.</p>
            </>
          )}
        </div>

        <footer className="p-4 border-t border-[var(--border)] flex items-center gap-2">
          <button className="btn" disabled={step === 0} onClick={() => setStep(step - 1)}><ChevronLeft size={16} /> Back</button>
          <span className="flex-1" />
          {step < AGENT_STEPS.length - 1
            ? <button className="btn btn-primary" onClick={() => { if (blocked) { setTouched(true); return; } setTouched(false); setStep(step + 1); }}>Continue <ChevronRight size={16} /></button>
            : <button className="btn btn-primary" onClick={finish}><Check size={16} /> Finish</button>}
        </footer>
      </div>
    </>
  );
}

function DemoTransactional() {
  const { prefs } = useStore();
  const pro = atLeast(prefs.mode, "professional");
  const expert = atLeast(prefs.mode, "expert");
  const [agents, setAgents] = useState(demoAgents);
  const [wizard, setWizard] = useState(false);
  const [q, setQ] = useState("");
  const totals = useMemo(() => {
    const sent = agents.reduce((s, a) => s + a.sent24h, 0);
    const weighted = (k: "accepted" | "bounced") => agents.reduce((s, a) => s + a[k] * a.sent24h, 0) / Math.max(sent, 1);
    return { sent, accepted: weighted("accepted"), bounced: weighted("bounced") };
  }, [agents]);
  const events = demoEvents.filter((e) => !q || [e.id, e.to, e.agent, e.event].join(" ").toLowerCase().includes(q.toLowerCase()));

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Transactional Emails</h1><InfoButton id="transactional" /><SimBadge />
        <span className="flex-1" />
        <button className="btn btn-primary" data-tour="tx-create" onClick={() => setWizard(true)}><Plus size={16} /> Create mail agent</button>
      </div>
      <p className="muted mt-1 max-w-[760px]">Automatic emails your applications send: one-time codes, password resets, receipts and alerts. Each application gets its own mail agent, credentials and limits.</p>

      <div className="grid gap-3 mt-5 grid-cols-2 lg:grid-cols-4">
        {[["Sent in 24 hours", fmt(totals.sent), ""], ["Accepted by receivers", totals.accepted.toFixed(1) + "%", "tone-ok"], ["Bounced", totals.bounced.toFixed(1) + "%", totals.bounced > 2 ? "tone-danger" : ""], ["OTP delivery, 95th percentile", "1.8 s", "tone-info"]].map(([l, v, t]) => (
          <div key={l} className="glass p-4"><div className={`display text-[28px] font-extrabold ${t}`}>{v}</div><div className="text-[13px] muted">{l}</div></div>
        ))}
      </div>
      <p className="text-[12px] faint mt-2">“Accepted” means the receiving server took the message. It does not guarantee the inbox rather than spam.</p>

      <section className="glass p-5 mt-4">
        <div className="flex items-center gap-3 flex-wrap mb-2">
          <h2 className="text-[18px] font-bold flex-1">Emails per hour</h2>
          <span className="flex items-center gap-3 text-[12px] muted">
            <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: "var(--accent)" }} />Accepted</span>
            <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: "var(--warn)" }} />Deferred</span>
            <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: "var(--danger)" }} />Bounced</span>
          </span>
        </div>
        <VolumeChart />
        <p className="text-[13px] muted mt-2 mb-0">The 18:00 spike is the Supply360 survey batch. Its deferrals came from one provider slowing intake; SampMail retried them automatically.</p>
      </section>

      <section className="mt-6">
        <h2 className="text-[20px] font-bold mb-3">Mail agents</h2>
        <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(300px,1fr))]">
          {agents.map((a) => (
            <article key={a.id} className="glass lum-border p-4 grid gap-3 content-start">
              <div className="flex items-start gap-2">
                <div className="flex-1"><b className="block">{a.name}</b><span className="text-[13px] muted">{a.app}</span></div>
                <span className={`chip ${a.mode === "test" ? "tone-info" : ""}`}>{a.mode === "test" ? "Test mode" : "Production"}</span>
              </div>
              <div className="text-[13px] mono muted break-all">{a.sender}</div>
              <div className="grid grid-cols-3 gap-2 text-[13px]">
                <div><div className="font-bold text-[16px]">{fmt(a.sent24h)}</div><div className="faint">sent 24h</div></div>
                <div><div className="font-bold text-[16px] tone-ok">{a.sent24h ? a.accepted + "%" : "—"}</div><div className="faint">accepted</div></div>
                <div><div className={`font-bold text-[16px] ${a.bounced > 2 ? "tone-danger" : ""}`}>{a.sent24h ? a.bounced + "%" : "—"}</div><div className="faint">bounced</div></div>
              </div>
              {a.status === "attention" && <div className="text-[13px] p-2 rounded-[10px]" style={{ background: "color-mix(in srgb, var(--warn) 12%, transparent)" }}>Bounces are above 2%. Most are old panellist addresses; cleaning the list protects your reputation.</div>}
              {expert && <div className="text-[12px] mono faint">id {a.id} · queue {a.queue} · p95 {(a.p95ms / 1000).toFixed(1)}s</div>}
            </article>
          ))}
        </div>
      </section>

      {pro && (
        <section className="glass p-5 mt-6">
          <div className="flex items-center gap-3 flex-wrap mb-3">
            <h2 className="text-[18px] font-bold flex-1">Live delivery events</h2>
            <div className="flex items-center gap-2 px-3 h-10 rounded-[12px] border border-[var(--border)] min-w-[240px]">
              <Search size={15} className="muted" />
              <input className="bg-transparent border-0 outline-none flex-1 text-[14px]" placeholder="Message ID, recipient, agent" aria-label="Search events" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
          </div>
          <ul className="list-none m-0 p-0 grid gap-1.5">
            {events.map((e) => (
              <li key={e.id} className="grid gap-x-3 gap-y-0.5 p-2.5 rounded-[12px] text-[14px] sm:grid-cols-[78px_100px_1fr]" style={{ background: "var(--surface)" }}>
                <span className="mono faint">{e.t}</span>
                <span className={`chip ${eventTone[e.event]} justify-self-start`}><span className="dot" />{e.event}</span>
                <span><b>{e.to}</b> <span className="muted">· {e.agent}</span>{expert && <span className="mono faint"> · {e.id}</span>}<span className="block text-[13px] muted">{e.detail}</span></span>
              </li>
            ))}
            {events.length === 0 && <li className="muted p-3">No events match “{q}”.</li>}
          </ul>
        </section>
      )}

      {wizard && <AgentWizard onClose={() => setWizard(false)} onCreate={(a) => setAgents((x) => [a, ...x])} />}
    </div>
  );
}

export function Transactional() {
  return LIVE ? <LiveModules /> : <DemoTransactional />;
}
