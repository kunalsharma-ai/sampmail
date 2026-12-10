"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, KeyRound, Loader2, Send, ShieldCheck } from "lucide-react";
import { useStore } from "@/lib/store";
import { demoDomains } from "@/lib/demo-data";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { WIZARD_PRESET_KEY } from "./CreateMenu";

const TYPES = [
  { id: "individual", label: "A person", desc: "priya@company.com" },
  { id: "department", label: "A department", desc: "marketing@company.com" },
  { id: "shared", label: "A shared inbox", desc: "support@company.com, used by a team" },
  { id: "support", label: "Customer support", desc: "Shared, with assignment" },
  { id: "sales", label: "Sales", desc: "Shared sales enquiries" },
  { id: "hr", label: "HR", desc: "Restricted to HR" },
  { id: "finance", label: "Finance", desc: "Restricted to Finance" },
  { id: "service", label: "Service mailbox", desc: "Read by a system, not a person" },
  { id: "temporary", label: "Temporary project", desc: "Closes on a date you choose" },
];

const STEPS = ["Type", "Name", "Domain", "Storage & access", "Sign-in", "Extras", "Review", "Create", "Connect", "Test"];
const TAKEN = ["admin", "info", "kunal", "sales", "support", "hr", "postmaster", "abuse"];
const LOCAL_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

interface Form {
  type: string; name: string; local: string; domain: string; storage: number; members: string;
  auth: "invite" | "password"; password: string; mfa: boolean; aliases: string; forward: string; groups: string[]; expires: string;
}

const strength = (p: string) => {
  let s = 0;
  if (p.length >= 12) s++; if (p.length >= 16) s++; if (/[A-Z]/.test(p) && /[a-z]/.test(p)) s++; if (/\d/.test(p)) s++; if (/[^A-Za-z0-9]/.test(p)) s++;
  return s;
};
const genPassword = () => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";
  const a = new Uint32Array(18); crypto.getRandomValues(a);
  return Array.from(a, (n) => chars[n % chars.length]).join("");
};

export function EmailWizard() {
  const { go, openGuide, startTour, notify } = useStore();
  const [step, setStep] = useState(0);
  const [touched, setTouched] = useState(false);
  const [provision, setProvision] = useState<number>(-1);
  const [f, setF] = useState<Form>({ type: "individual", name: "", local: "", domain: demoDomains[0].name, storage: 25, members: "", auth: "invite", password: "", mfa: true, aliases: "", forward: "", groups: [], expires: "" });
  const set = (p: Partial<Form>) => setF((prev) => ({ ...prev, ...p }));

  useEffect(() => {
    try {
      const preset = sessionStorage.getItem(WIZARD_PRESET_KEY);
      if (preset) { set({ type: preset }); setStep(1); sessionStorage.removeItem(WIZARD_PRESET_KEY); }
    } catch { /* ignore */ }
  }, []);

  const shared = ["shared", "support", "sales", "hr", "finance"].includes(f.type);
  const address = `${f.local || "name"}@${f.domain}`;

  const errors = useMemo(() => {
    const e: Record<string, string> = {};
    if (!f.name.trim()) e.name = "Enter a display name, such as Priya Sharma or Support Team.";
    if (!f.local) e.local = "Choose the part before the @.";
    else if (!LOCAL_RE.test(f.local)) e.local = "Use lowercase letters, numbers, dots, hyphens or underscores. Start and end with a letter or number.";
    else if (TAKEN.includes(f.local)) e.local = `${f.local}@${f.domain} already exists. Try another, or add it as an alias.`;
    if (f.auth === "password" && strength(f.password) < 4) e.password = "Use at least 12 characters with upper and lower case, a number and a symbol. Or press Generate.";
    if (f.type === "temporary" && !f.expires) e.expires = "Choose when this mailbox should close.";
    return e;
  }, [f]);

  const stepErrors: Record<number, string[]> = { 1: ["name", "local"], 4: ["password"], 5: ["expires"] };
  const blocked = (stepErrors[step] ?? []).some((k) => errors[k]);

  const next = () => {
    if (blocked) { setTouched(true); return; }
    setTouched(false);
    setStep((s) => Math.min(s + 1, STEPS.length - 1));
  };

  // Step 8: simulated provisioning. Clearly labelled; Phase 3 replaces it with the real provisioning API.
  useEffect(() => {
    if (step !== 7) return;
    setProvision(0);
    const timers = [0, 1, 2, 3].map((i) => window.setTimeout(() => setProvision(i + 1), 650 * (i + 1)));
    return () => timers.forEach(clearTimeout);
  }, [step]);

  const copy = async (text: string) => { try { await navigator.clipboard.writeText(text); notify("Copied"); } catch { notify("Copy is not available here. Select the text instead."); } };

  const Err = ({ k }: { k: string }) => (touched && errors[k] ? <div className="error-text" role="alert">{errors[k]}</div> : null);

  return (
    <div className="max-w-[980px] mx-auto">
      <button className="btn btn-sm btn-ghost mb-2" onClick={() => go("create")}><ChevronLeft size={15} /> Create New</button>
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[30px] font-extrabold">Create an email account</h1>
        <InfoButton id="create-email" />
        <SimBadge />
      </div>

      {/* step indicator */}
      <ol data-tour="wizard-steps" className="list-none p-0 m-0 mt-5 flex gap-1.5 scroll-x pb-1" aria-label="Progress" tabIndex={0}>
        {STEPS.map((s, i) => (
          <li key={s} aria-current={i === step ? "step" : undefined} className="flex items-center gap-2 shrink-0 px-3 h-9 rounded-full text-[13px] font-semibold border"
            style={{ borderColor: i === step ? "var(--accent-2)" : "var(--border)", background: i === step ? "var(--surface-2)" : "transparent", color: i <= step ? "var(--ink)" : "var(--ink-faint)" }}>
            <span className="grid place-items-center w-5 h-5 rounded-full text-[11px]" style={{ background: i < step ? "var(--ok)" : "var(--surface-2)", color: i < step ? "#001A14" : undefined }}>{i < step ? <Check size={12} /> : i + 1}</span>
            {s}
          </li>
        ))}
      </ol>

      <section data-tour="wizard-body" className="glass lum-border mt-4 p-5 sm:p-7 min-h-[360px]" aria-live="polite">
        {step === 0 && (
          <>
            <h2 className="text-[21px] font-bold">Who is this email address for?</h2>
            <p className="muted mt-1">Each choice creates a real mailbox. Need an extra address for an existing inbox instead? Use an alias.</p>
            <div className="grid gap-2.5 mt-5 grid-cols-[repeat(auto-fill,minmax(220px,1fr))]" role="radiogroup">
              {TYPES.map((t) => (
                <button key={t.id} role="radio" aria-checked={f.type === t.id} onClick={() => set({ type: t.id })}
                  className="text-left p-4 rounded-[16px] border cursor-pointer"
                  style={{ borderColor: f.type === t.id ? "var(--accent-2)" : "var(--border)", background: f.type === t.id ? "var(--surface-2)" : "var(--surface)" }}>
                  <div className="font-bold">{t.label}</div><div className="text-[13px] muted">{t.desc}</div>
                </button>
              ))}
            </div>
          </>
        )}

        {step === 1 && (
          <div className="grid gap-5 max-w-[560px]">
            <h2 className="text-[21px] font-bold">What should it be called?</h2>
            <div className="field">
              <label htmlFor="w-name">Display name</label>
              <input id="w-name" className="input" value={f.name} placeholder={shared ? "Support Team" : "Priya Sharma"}
                onChange={(e) => { const name = e.target.value; set({ name, local: f.local || "" }); }}
                onBlur={() => { if (!f.local && f.name) set({ local: f.name.trim().toLowerCase().replace(/\s+/g, ".").replace(/[^a-z0-9._-]/g, "") }); }} />
              <div className="hint">People see this name next to your emails.</div>
              <Err k="name" />
            </div>
            <div className="field">
              <label htmlFor="w-local">Email address</label>
              <div className="flex items-center gap-2">
                <input id="w-local" className="input" value={f.local} placeholder="priya.sharma" onChange={(e) => set({ local: e.target.value.toLowerCase().trim() })} aria-describedby="w-local-hint" />
                <span className="muted whitespace-nowrap">@{f.domain}</span>
              </div>
              <div id="w-local-hint" className="hint">You pick the domain in the next step.</div>
              <Err k="local" />
            </div>
          </div>
        )}

        {step === 2 && (
          <>
            <div className="flex items-center gap-2"><h2 className="text-[21px] font-bold">Which domain?</h2><InfoButton id="domain" /></div>
            <p className="muted mt-1">Only domains that pass every check can have new mailboxes.</p>
            <div className="grid gap-2.5 mt-5" role="radiogroup">
              {demoDomains.map((d) => {
                const ok = d.checks.every((c) => c.status === "pass" || c.status === "warn");
                return (
                  <button key={d.name} role="radio" aria-checked={f.domain === d.name} disabled={!ok} onClick={() => set({ domain: d.name })}
                    className="text-left p-4 rounded-[16px] border flex items-center gap-3 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                    style={{ borderColor: f.domain === d.name ? "var(--accent-2)" : "var(--border)", background: f.domain === d.name ? "var(--surface-2)" : "var(--surface)" }}>
                    <span className={`dot ${ok ? "tone-ok" : "tone-danger"}`} />
                    <span className="flex-1"><b>{d.name}</b>{d.primary && <span className="chip ml-2">Primary</span>}
                      <span className="block text-[13px] muted">{ok ? `Verified · health ${d.health}/100` : "Not ready: SPF and DKIM still need fixing"}</span></span>
                    {!ok && <span className="btn btn-sm" onClick={(e) => { e.stopPropagation(); go("domains"); }}>Fix domain</span>}
                  </button>
                );
              })}
            </div>
          </>
        )}

        {step === 3 && (
          <div className="grid gap-6 max-w-[620px]">
            <h2 className="text-[21px] font-bold">Storage and access</h2>
            <div className="field">
              <label htmlFor="w-storage">Mailbox storage: <b>{f.storage} GB</b></label>
              <input id="w-storage" type="range" min={5} max={100} step={5} value={f.storage} onChange={(e) => set({ storage: +e.target.value })} className="w-full accent-[var(--accent)]" />
              <div className="hint">25 GB holds roughly 5 years of typical business email. You can change it later.</div>
            </div>
            {shared ? (
              <div className="field">
                <label htmlFor="w-members">Who can open this inbox?</label>
                <input id="w-members" className="input" value={f.members} placeholder="rahul@…, meera@…" onChange={(e) => set({ members: e.target.value })} />
                <div className="hint">Each person keeps their own sign-in. Nobody shares a password.</div>
              </div>
            ) : (
              <div className="hint">Only the owner can open this mailbox. Delegation can be added later.</div>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="grid gap-5 max-w-[620px]">
            <h2 className="text-[21px] font-bold">How will they sign in?</h2>
            <div className="grid gap-2.5" role="radiogroup">
              {([["invite", "Send an invitation", "They set their own password from a secure link (recommended)."], ["password", "Set a password now", "You give the password to them securely."]] as const).map(([id, label, desc]) => (
                <button key={id} role="radio" aria-checked={f.auth === id} onClick={() => set({ auth: id })} className="text-left p-4 rounded-[16px] border cursor-pointer"
                  style={{ borderColor: f.auth === id ? "var(--accent-2)" : "var(--border)", background: f.auth === id ? "var(--surface-2)" : "var(--surface)" }}>
                  <b>{label}</b><div className="text-[13px] muted">{desc}</div>
                </button>
              ))}
            </div>
            {f.auth === "password" && (
              <div className="field">
                <label htmlFor="w-pass">Password</label>
                <div className="flex gap-2">
                  <input id="w-pass" className="input mono" value={f.password} onChange={(e) => set({ password: e.target.value })} autoComplete="new-password" />
                  <button className="btn" onClick={() => set({ password: genPassword() })}><KeyRound size={15} /> Generate</button>
                </div>
                <div className="flex gap-1 mt-1" aria-label={`Strength ${strength(f.password)} of 5`}>{[0, 1, 2, 3, 4].map((i) => <span key={i} className="h-1.5 flex-1 rounded-full" style={{ background: i < strength(f.password) ? (strength(f.password) >= 4 ? "var(--ok)" : "var(--warn)") : "var(--surface-2)" }} />)}</div>
                <Err k="password" />
              </div>
            )}
            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={f.mfa} onChange={(e) => set({ mfa: e.target.checked })} className="mt-1 w-5 h-5 accent-[var(--accent)]" />
              <span><b>Require multi-factor sign-in</b><span className="block text-[13px] muted">A code from their phone as well as the password.</span></span>
            </label>
            {!f.mfa && <div role="alert" className="p-3 rounded-[12px] border tone-warn" style={{ borderColor: "currentColor" }}><b>Security warning:</b> without multi-factor sign-in, a stolen password gives full access to this mailbox.</div>}
          </div>
        )}

        {step === 5 && (
          <div className="grid gap-5 max-w-[620px]">
            <h2 className="text-[21px] font-bold">Optional extras</h2>
            <div className="field"><label htmlFor="w-alias">Extra addresses (aliases)</label><input id="w-alias" className="input" value={f.aliases} placeholder="careers, jobs" onChange={(e) => set({ aliases: e.target.value })} /><div className="hint">Comma-separated. Mail to these also arrives here.</div></div>
            <div className="field"><label htmlFor="w-fwd">Forward a copy to</label><input id="w-fwd" className="input" value={f.forward} placeholder="Leave empty for no forwarding" onChange={(e) => set({ forward: e.target.value })} /></div>
            <fieldset className="border-0 p-0 m-0"><legend className="text-[13px] font-semibold muted mb-2">Add to groups</legend>
              <div className="flex gap-2 flex-wrap">{["all-staff", "research-team", "panel-ops"].map((g) => (
                <button key={g} className="chip cursor-pointer" aria-pressed={f.groups.includes(g)} style={{ borderColor: f.groups.includes(g) ? "var(--accent-2)" : undefined }}
                  onClick={() => set({ groups: f.groups.includes(g) ? f.groups.filter((x) => x !== g) : [...f.groups, g] })}>{f.groups.includes(g) && <Check size={12} />}{g}@</button>
              ))}</div>
            </fieldset>
            {f.type === "temporary" && <div className="field"><label htmlFor="w-exp">Close this mailbox on</label><input id="w-exp" type="date" className="input" value={f.expires} onChange={(e) => set({ expires: e.target.value })} /><Err k="expires" /></div>}
          </div>
        )}

        {step === 6 && (
          <div className="grid gap-5">
            <h2 className="text-[21px] font-bold">Review before creating</h2>
            <dl className="grid sm:grid-cols-2 gap-x-8 gap-y-3 m-0">
              {[["Address", address], ["Display name", f.name], ["Type", TYPES.find((t) => t.id === f.type)?.label ?? f.type], ["Storage", `${f.storage} GB`],
                ["Sign-in", f.auth === "invite" ? "Invitation link" : "Password set by admin"], ["Multi-factor", f.mfa ? "Required" : "Not required"],
                ["Aliases", f.aliases || "None"], ["Forwarding", f.forward || "None"], ["Groups", f.groups.join(", ") || "None"]].map(([k, v]) => (
                <div key={k}><dt className="text-[13px] muted">{k}</dt><dd className="m-0 font-semibold break-all">{v}</dd></div>
              ))}
            </dl>
            <div className="glass p-4" style={{ borderRadius: 16 }}>
              <div className="font-bold flex items-center gap-2"><ShieldCheck size={16} className="tone-info" /> Impact preview</div>
              <ul className="m-0 mt-2 pl-5 text-[14px] grid gap-1">
                <li>Uses 1 mailbox licence and {f.storage} GB of your storage pool.</li>
                <li>No other users or applications are affected. Email delivery is not interrupted.</li>
                <li>Rollback: the mailbox can be suspended or deleted afterwards. The action is recorded in the audit log.</li>
              </ul>
            </div>
          </div>
        )}

        {step === 7 && (
          <div className="grid gap-4 max-w-[560px]">
            <h2 className="text-[21px] font-bold">Creating {address}</h2>
            <div className="p-3 rounded-[12px] border tone-warn text-[14px]" style={{ borderColor: "currentColor" }}>Prototype: this is a simulation. No mailbox is created. Real provisioning arrives in Phase 3.</div>
            <ol className="list-none p-0 m-0 grid gap-3">
              {["Reserving the address", "Creating mailbox storage", "Setting sign-in and security", "Running a delivery self-test"].map((s, i) => (
                <li key={s} className="flex items-center gap-3">
                  {provision > i ? <Check size={18} className="tone-ok" /> : provision === i ? <Loader2 size={18} className="animate-spin tone-info" /> : <span className="w-[18px] h-[18px] rounded-full border border-[var(--border)]" />}
                  <span className={provision > i ? "" : "muted"}>{s}</span>
                </li>
              ))}
            </ol>
            {provision >= 4 && <div className="tone-ok font-semibold">Simulation complete.</div>}
          </div>
        )}

        {step === 8 && (
          <div className="grid gap-4">
            <h2 className="text-[21px] font-bold">How to open this mailbox</h2>
            <p className="muted">Easiest: open SampMail webmail. For phone or Outlook, use these settings.</p>
            <div className="scroll-x">
              <table className="w-full text-[14px] border-collapse">
                <thead><tr className="text-left muted"><th className="py-2 pr-4">Setting</th><th className="py-2 pr-4">Incoming (IMAP)</th><th className="py-2">Outgoing (SMTP)</th></tr></thead>
                <tbody>
                  {[["Server", "imap.sampmail.example", "smtp.sampmail.example"], ["Port", "993", "587"], ["Security", "SSL/TLS", "STARTTLS"], ["Username", address, address]].map(([k, a, b]) => (
                    <tr key={k} className="border-t border-[var(--border)]"><td className="py-2 pr-4 muted">{k}</td><td className="py-2 pr-4 mono">{a}</td><td className="py-2 mono">{b}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div><button className="btn btn-sm" onClick={() => copy(`IMAP imap.sampmail.example:993 SSL/TLS\nSMTP smtp.sampmail.example:587 STARTTLS\nUser ${address}`)}><Copy size={14} /> Copy settings</button></div>
            <p className="text-[12px] faint">Host names are placeholders until the Phase 3 mail servers exist.</p>
          </div>
        )}

        {step === 9 && (
          <div className="grid gap-4 max-w-[600px]">
            <h2 className="text-[21px] font-bold">Try it out</h2>
            <p className="muted">Send a test message, or take a short tour of the inbox.</p>
            <div className="flex gap-2 flex-wrap">
              <button className="btn btn-primary" onClick={() => notify("Prototype: test emails are sent once real mail servers exist (Phase 3).")}><Send size={16} /> Send a test email</button>
              <button className="btn" onClick={() => go("inbox")}>Open the inbox</button>
              <button className="btn btn-ghost" onClick={() => { setStep(0); set({ name: "", local: "" }); }}>Create another</button>
            </div>
          </div>
        )}
      </section>

      <div className="flex items-center justify-between mt-4 gap-2">
        <button className="btn" disabled={step === 0 || step === 7} onClick={() => setStep(step - 1)}><ChevronLeft size={16} /> Back</button>
        <div className="flex gap-2">
          {step === 0 && <button className="btn btn-ghost" onClick={() => startTour("first-email")}>Show me how</button>}
          {step < STEPS.length - 1 && (
            <button data-tour="wizard-next" className="btn btn-primary" disabled={step === 7 && provision < 4} onClick={next}>
              {step === 6 ? "Create account" : "Continue"} <ChevronRight size={16} />
            </button>
          )}
          {step === STEPS.length - 1 && <button className="btn btn-primary" onClick={() => go("home")}>Done</button>}
        </div>
      </div>
      <p className="text-[12px] faint mt-3">Need many accounts at once? Bulk creation from CSV or Excel arrives with real provisioning in Phase 3. <button className="underline bg-transparent border-0 p-0 cursor-pointer faint" onClick={() => openGuide("create-email")}>Learn more</button></p>
    </div>
  );
}
