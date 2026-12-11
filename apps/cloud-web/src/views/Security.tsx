"use client";

import { useState } from "react";
import { Check, Fingerprint, KeyRound, LogOut, Monitor, ScrollText, ShieldAlert, ShieldCheck, Smartphone, Timer, Trash2, TriangleAlert } from "lucide-react";
import { atLeast, useStore } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { LiveCompliance } from "./LiveCompliance";
import { LiveThreats } from "./LiveThreats";
import { LiveBackups } from "./LiveBackups";
import { LiveCopilot } from "./LiveCopilot";

type Tab = "overview" | "signin" | "sessions" | "audit" | "retention" | "quarantine";

const TABS: [Tab, string][] = [
  ["overview", "Overview"], ["signin", "Sign-in and MFA"], ["sessions", "Sessions"], ["audit", "Audit log"], ["retention", "Retention"], ["quarantine", "Quarantine"],
];

const CHECKS = [
  { ok: true, label: "MFA is required for every admin", fix: "" },
  { ok: false, label: "14 of 212 users have no MFA yet", fix: "Send a reminder, or require MFA from a set date." },
  { ok: true, label: "Passkeys are allowed", fix: "" },
  { ok: false, label: "Single sign-on is not connected", fix: "Connect your company's SAML or OpenID identity provider." },
  { ok: true, label: "Outgoing virus and spam scanning is on", fix: "" },
  { ok: true, label: "Admin actions are audit-logged and can't be edited", fix: "" },
  { ok: false, label: "2 API keys haven't been used for 90 days", fix: "Revoke unused keys in the Developer Centre." },
];

const SESSIONS = [
  { id: "s1", device: "Chrome on Windows", Icon: Monitor, place: "Gurugram, IN", ip: "49.36.x.x", last: "Now (this device)", current: true, risk: "" },
  { id: "s2", device: "SampMail on Android", Icon: Smartphone, place: "Gurugram, IN", ip: "106.51.x.x", last: "12 minutes ago", current: false, risk: "" },
  { id: "s3", device: "Thunderbird (IMAP)", Icon: Monitor, place: "Noida, IN", ip: "122.161.x.x", last: "2 hours ago", current: false, risk: "" },
  { id: "s4", device: "Firefox on Linux", Icon: Monitor, place: "Frankfurt, DE", ip: "185.220.x.x", last: "Yesterday 23:14", current: false, risk: "New country and an anonymising network. Sign-in passed MFA." },
];

const AUDIT = [
  { t: "17:58:02", who: "kunal@frequentresearch.com", what: "Created mailbox", target: "ops@samptrek.com", via: "Web", sev: "" },
  { t: "17:41:19", who: "api:mfr-otp-prod", what: "Rotated API key", target: "key …7f21", via: "API", sev: "" },
  { t: "16:20:47", who: "priya@frequentresearch.com", what: "Changed DMARC policy", target: "myfrequentrewards.com: none → quarantine", via: "Web", sev: "info" },
  { t: "15:03:10", who: "system", what: "Blocked sign-in", target: "admin@frequentresearch.com · 6 wrong passwords", via: "Policy", sev: "warn" },
  { t: "11:12:55", who: "ai:support-assistant", what: "Drafted reply (not sent, waiting for approval)", target: "ticket #4411", via: "AI", sev: "" },
  { t: "09:30:01", who: "rahul@frequentresearch.com", what: "Exported mailbox", target: "hr@frequentresearch.com · approved by Kunal", via: "Web", sev: "warn" },
];

const QUARANTINE = [
  { id: "q1", from: "invoice-update@paypa1-secure.co", to: "accounts@frequentresearch.com", subject: "Your account is on hold", why: "Looks like a well-known brand but isn't (lookalike domain) and fails SPF.", score: 18.2, kind: "Phishing" },
  { id: "q2", from: "hr@frequentresearch.com.ru", to: "all-staff@frequentresearch.com", subject: "Salary revision letter.docm", why: "Attachment contains macros. Sender pretends to be your own domain.", score: 22.7, kind: "Malware risk" },
  { id: "q3", from: "newsletter@supplier-news.example", to: "kunal@frequentresearch.com", subject: "Weekly market report", why: "Bulk mail that scored just over the spam threshold. Probably safe.", score: 6.4, kind: "Spam" },
];

function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
      className="relative w-11 h-6 rounded-full border-0 cursor-pointer shrink-0" style={{ background: on ? "var(--accent)" : "var(--surface-2)" }}>
      <span className="absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all" style={{ left: on ? 22 : 2 }} />
    </button>
  );
}

export function Security() {
  if (LIVE) return <LiveSecurityPage />;
  return <DemoSecurity />;
}

type LiveTab = "overview" | "quarantine" | "rules" | "lookalikes" | "keys" | "backups" | "compliance" | "copilot";
const LIVE_TABS: [LiveTab, string][] = [["overview", "Threats"], ["copilot", "Security copilot"], ["quarantine", "Quarantine"], ["rules", "Protection rules"], ["lookalikes", "Lookalike domains"], ["keys", "Encryption keys"], ["backups", "Backups and recovery"], ["compliance", "Retention and eDiscovery"]];

function LiveSecurityPage() {
  const [tab, setTab] = useState<LiveTab>("overview");
  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap"><h1 className="text-[32px] font-extrabold">Security</h1><InfoButton id="security" /></div>
      <p className="muted mt-1 max-w-[780px]">Lookalike and impersonation protection, attachment checks and held mail, who holds your encryption key, and retention, legal holds, eDiscovery and privacy requests. Two-step sign-in, sessions, single sign-on and provisioning are in Settings.</p>
      <div className="tabs mt-5 scroll-x" role="tablist" aria-label="Security sections">
        {LIVE_TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === "compliance" ? <LiveCompliance /> : tab === "copilot" ? <LiveCopilot /> : tab === "backups" ? <LiveBackups /> : <LiveThreats tab={tab} />}
    </div>
  );
}

function DemoSecurity() {
  const { prefs, notify } = useStore();
  const expert = atLeast(prefs.mode, "expert");
  const [tab, setTab] = useState<Tab>("overview");
  const [pol, setPol] = useState({ mfaAll: true, passkeys: true, sms: false, newCountry: true, ipAllow: false });
  const [sessions, setSessions] = useState(SESSIONS);
  const [q, setQ] = useState(QUARANTINE);
  const [ret, setRet] = useState({ mail: "7 years", trash: "30 days", logs: "1 year", hold: false });
  const score = CHECKS.filter((c) => c.ok).length;

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Security</h1><InfoButton id="security" /><SimBadge />
      </div>
      <p className="muted mt-1 max-w-[780px]">Who can sign in, how, from where, and what they did. These settings apply to everyone in Frequent Research. SampMail doesn't claim any certification until an independent assessment has been done.</p>

      <div className="tabs mt-5 scroll-x" role="tablist" aria-label="Security sections">
        {TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{l}</button>)}
      </div>

      {tab === "overview" && (
        <div className="grid gap-4 mt-4 lg:grid-cols-[320px_1fr]">
          <section className="glass p-5 grid gap-3 content-start justify-items-center text-center">
            <div className="relative w-36 h-36 rounded-full grid place-items-center" style={{ background: `conic-gradient(var(--accent-2) ${(score / CHECKS.length) * 360}deg, var(--surface-2) 0)` }}>
              <div className="w-28 h-28 rounded-full grid place-items-center" style={{ background: "var(--surface-solid)" }}>
                <div><div className="display text-[34px] font-extrabold">{score}/{CHECKS.length}</div><div className="text-[12px] muted">checks passed</div></div>
              </div>
            </div>
            <p className="text-[14px] muted">Good, with three things to tidy up. Fixing them closes the most common ways accounts get taken over.</p>
          </section>
          <section className="glass p-5">
            <h2 className="text-[18px] font-bold mb-3">Security checklist</h2>
            <ul className="list-none p-0 m-0 grid gap-2">
              {CHECKS.map((c) => (
                <li key={c.label} className="flex gap-3 items-start p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
                  {c.ok ? <Check size={18} className="tone-ok mt-0.5" /> : <TriangleAlert size={18} className="tone-warn mt-0.5" />}
                  <div className="flex-1"><div className="text-[14px] font-semibold">{c.label}</div>{c.fix && <div className="text-[13px] muted">{c.fix}</div>}</div>
                  {!c.ok && <button className="btn btn-sm" onClick={() => notify("Prototype: fixes are wired up in Phase 2 (security build).")}>Fix</button>}
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}

      {tab === "signin" && (
        <div className="grid gap-4 mt-4 lg:grid-cols-2">
          <section className="glass p-5 grid gap-3 content-start">
            <h2 className="text-[18px] font-bold flex items-center gap-2"><KeyRound size={18} /> How people sign in</h2>
            {([
              ["mfaAll", "Require MFA for everyone", "An authenticator app or passkey on top of the password. Admins always need it."],
              ["passkeys", "Allow passkeys", "Sign in with fingerprint, face or device PIN. Can't be phished."],
              ["sms", "Allow SMS codes as a fallback", "Easier for some users, but SIM-swap attacks can steal SMS codes."],
              ["newCountry", "Ask again from a new country", "Extra check when someone signs in from a country they haven't used before."],
              ["ipAllow", "Admins only from office networks", "Admin pages only open from IP ranges you list."],
            ] as const).map(([k, l, d]) => (
              <div key={k} className="flex gap-3 items-start p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
                <div className="flex-1"><div className="text-[14px] font-semibold">{l}</div><div className="text-[13px] muted">{d}</div>{k === "sms" && pol.sms && <div className="text-[13px] tone-warn mt-1">Less secure than an authenticator app or passkey.</div>}</div>
                <Switch on={pol[k]} label={l} onChange={(v) => { setPol({ ...pol, [k]: v }); notify("Saved in this preview only. Policy changes are audit-logged."); }} />
              </div>
            ))}
          </section>
          <section className="glass p-5 grid gap-3 content-start">
            <h2 className="text-[18px] font-bold flex items-center gap-2"><Fingerprint size={18} /> Single sign-on</h2>
            <p className="text-[14px] muted">Let people use their existing company login (Microsoft Entra ID, Google Workspace, Okta, Keycloak or any SAML 2.0 / OpenID Connect provider). Passwords then live in one place.</p>
            <div className="p-3 rounded-[12px] text-[14px]" style={{ background: "var(--surface)" }}><b>Status:</b> <span className="tone-warn">Not connected</span></div>
            {expert && (
              <div className="grid gap-2 text-[13px] mono p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
                <div>ACS URL: https://login.sampmail.example/saml/acs/frequent-research</div>
                <div>Entity ID: urn:sampmail:frequent-research</div>
                <div>SCIM: https://login.sampmail.example/scim/v2 (provisioning)</div>
              </div>
            )}
            <button className="btn btn-primary justify-self-start" onClick={() => notify("Prototype: SSO setup arrives in Phase 2.")}>Connect identity provider</button>
          </section>
        </div>
      )}

      {tab === "sessions" && (
        <section className="glass p-5 mt-4 grid gap-2">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            <h2 className="text-[18px] font-bold flex-1">Where you're signed in</h2>
            <button className="btn btn-sm" onClick={() => { setSessions(sessions.filter((s) => s.current)); notify("Signed out everywhere else (preview only)."); }}><LogOut size={14} /> Sign out everywhere else</button>
          </div>
          {sessions.map((s) => (
            <div key={s.id} className="flex gap-3 items-start p-3 rounded-[12px] flex-wrap" style={{ background: "var(--surface)", border: s.risk ? "1px solid var(--warn)" : "1px solid transparent" }}>
              <s.Icon size={20} className="mt-0.5" />
              <div className="flex-1 min-w-[200px]">
                <div className="text-[14px] font-semibold">{s.device}{s.current && <span className="chip tone-ok ml-2">This device</span>}</div>
                <div className="text-[13px] muted">{s.place}{expert ? ` · ${s.ip}` : ""} · {s.last}</div>
                {s.risk && <div className="text-[13px] tone-warn mt-1 flex gap-1.5 items-start"><ShieldAlert size={14} className="mt-0.5" />{s.risk} If this wasn't you, sign it out and change your password.</div>}
              </div>
              {!s.current && <button className="btn btn-sm" onClick={() => { setSessions(sessions.filter((x) => x.id !== s.id)); notify(`Signed out ${s.device} (preview only).`); }}>Sign out</button>}
            </div>
          ))}
        </section>
      )}

      {tab === "audit" && (
        <section className="glass p-5 mt-4">
          <div className="flex items-center gap-2 flex-wrap mb-3">
            <h2 className="text-[18px] font-bold flex-1 flex items-center gap-2"><ScrollText size={18} /> Audit log</h2>
            <span className="text-[13px] muted">Append-only. Nobody, including SampMail staff, can edit or delete entries.</span>
          </div>
          <div className="scroll-x">
            <table className="w-full text-[14px] border-collapse min-w-[640px]">
              <thead><tr className="text-left muted text-[13px]"><th className="py-2 pr-3 font-semibold">Time</th><th className="py-2 pr-3 font-semibold">Who</th><th className="py-2 pr-3 font-semibold">Action</th><th className="py-2 pr-3 font-semibold">Target</th>{expert && <th className="py-2 font-semibold">Via</th>}</tr></thead>
              <tbody>
                {AUDIT.map((a) => (
                  <tr key={a.t} className="border-t border-[var(--border)]">
                    <td className="py-2.5 pr-3 mono text-[13px] whitespace-nowrap">{a.t}</td>
                    <td className="py-2.5 pr-3 break-all">{a.who}</td>
                    <td className={`py-2.5 pr-3 font-semibold ${a.sev === "warn" ? "tone-warn" : a.sev === "info" ? "tone-info" : ""}`}>{a.what}</td>
                    <td className="py-2.5 pr-3 muted">{a.target}</td>
                    {expert && <td className="py-2.5"><span className="chip">{a.via}</span></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {tab === "retention" && (
        <section className="glass p-5 mt-4 grid gap-3 max-w-[760px]">
          <h2 className="text-[18px] font-bold flex items-center gap-2"><Timer size={18} /> How long things are kept</h2>
          {([["mail", "Email in mailboxes", ["1 year", "3 years", "7 years", "Forever"]], ["trash", "Deleted items (recoverable)", ["7 days", "30 days", "90 days"]], ["logs", "Delivery and audit logs", ["90 days", "1 year", "3 years"]]] as const).map(([k, l, opts]) => (
            <div key={k} className="flex gap-3 items-center flex-wrap p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
              <div className="flex-1 min-w-[180px] text-[14px] font-semibold">{l}</div>
              <div className="tabs" role="radiogroup" aria-label={l}>{opts.map((o) => <button key={o} role="radio" aria-checked={ret[k] === o} className="tab" onClick={() => setRet({ ...ret, [k]: o })}>{o}</button>)}</div>
            </div>
          ))}
          <div className="flex gap-3 items-start p-3 rounded-[12px]" style={{ background: "var(--surface)" }}>
            <div className="flex-1"><div className="text-[14px] font-semibold">Legal hold</div><div className="text-[13px] muted">Keeps everything for chosen mailboxes, even if users delete it. Use only on legal advice.</div></div>
            <Switch on={ret.hold} label="Legal hold" onChange={(v) => setRet({ ...ret, hold: v })} />
          </div>
          <p className="text-[13px] faint">Check retention periods against your own legal obligations (for example the DPDP Act 2023 and tax record rules). SampMail applies what you choose; it doesn't give legal advice.</p>
        </section>
      )}

      {tab === "quarantine" && (
        <section className="glass p-5 mt-4 grid gap-2">
          <h2 className="text-[18px] font-bold flex items-center gap-2"><ShieldCheck size={18} /> Held for review ({q.length})</h2>
          <p className="text-[14px] muted mb-1">Incoming email that Rspamd and ClamAV flagged. Users can't see these until an admin releases them.</p>
          {q.map((m) => (
            <div key={m.id} className="p-3 rounded-[12px] grid gap-1" style={{ background: "var(--surface)" }}>
              <div className="flex gap-2 items-center flex-wrap"><span className={`chip ${m.kind === "Spam" ? "" : "tone-danger"}`}>{m.kind}</span><b className="text-[14px] flex-1">{m.subject}</b>{expert && <span className="mono text-[12px] faint">score {m.score}</span>}</div>
              <div className="text-[13px] muted break-all">{m.from} → {m.to}</div>
              <div className="text-[13px]">{m.why}</div>
              <div className="flex gap-2 mt-1">
                <button className="btn btn-sm" onClick={() => { setQ(q.filter((x) => x.id !== m.id)); notify(m.kind === "Spam" ? "Released to the inbox (preview only)." : "Released with a warning banner (preview only). Logged."); }}>Release</button>
                <button className="btn btn-sm btn-ghost" onClick={() => { setQ(q.filter((x) => x.id !== m.id)); notify("Deleted and the sender blocked (preview only)."); }}><Trash2 size={14} /> Delete and block</button>
              </div>
            </div>
          ))}
          {q.length === 0 && <p className="muted text-[14px]">Nothing waiting. Good.</p>}
        </section>
      )}
    </div>
  );
}
