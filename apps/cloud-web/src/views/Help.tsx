"use client";

import { useMemo, useState } from "react";
import { guides } from "@sampmail/sampguide";
import { Play, Search, Wrench } from "lucide-react";
import { useStore } from "@/lib/store";
import { tours } from "@/components/Tour";

// Smart Troubleshooter (section 24): SMTP codes in plain language.
const ERRORS = [
  { code: "550 5.1.1", what: "The recipient's address does not exist.", why: "A typo, or the person left that company.", temporary: false, you: "Check the spelling or ask the recipient for a current address.", we: "SampMail stops sending to this address and adds it to your suppression list so your reputation is protected." },
  { code: "421 4.7.0", what: "The receiving server asked us to slow down.", why: "Too many messages arrived at that provider in a short time.", temporary: true, you: "Nothing. This usually clears within an hour.", we: "SampMail retries automatically with increasing gaps for up to 72 hours." },
  { code: "550 5.7.26", what: "The receiver rejected the message because it failed authentication.", why: "SPF or DKIM is missing or wrong for your domain, and the domain's DMARC policy says reject.", temporary: false, you: "Open Domains and fix the checks marked Problem.", we: "SampMail pauses non-urgent sending from that domain and alerts your Domain Admin." },
  { code: "552 5.2.2", what: "The recipient's mailbox is full.", why: "They have run out of storage.", temporary: true, you: "Let them know another way, or try again later.", we: "SampMail retries for 24 hours, then reports a soft bounce." },
];

const FAQ = [
  ["What is SMTP?", "SMTP is the standard way email servers pass messages to each other. Your apps can use SampMail's SMTP details to send email, the same way an email program does."],
  ["Why are my emails not being delivered?", "Usually one of three things: the domain's SPF/DKIM checks are failing, the recipient address is wrong, or the receiver is temporarily limiting mail. Check Delivery Intelligence for the exact reason in plain language."],
  ["How do I send an OTP from my website?", "Create an OTP sender in Create New, copy its API key into your website's server settings, and call the send endpoint. OTP emails go through a fast, expiry-aware queue."],
  ["How can I increase my mailbox storage?", "An admin can change a mailbox's storage in Email Accounts, or add a storage add-on in Billing."],
];

export function Help() {
  const { openGuide, startTour } = useStore();
  const [q, setQ] = useState("");
  const [err, setErr] = useState(ERRORS[2]);
  const found = useMemo(() => {
    const l = q.trim().toLowerCase();
    if (!l) return guides;
    return guides.filter((g) => [g.title, g.what, g.why, g.example].join(" ").toLowerCase().includes(l));
  }, [q]);

  return (
    <div className="max-w-[1240px] mx-auto">
      <h1 className="text-[32px] font-extrabold">Help Centre</h1>
      <p className="muted mt-1">Guides, step-by-step tours and plain-language answers. Available from every screen.</p>

      <div className="glass mt-5 flex items-center gap-3 px-4" style={{ borderRadius: 18 }}>
        <Search size={18} className="muted" />
        <label htmlFor="help-q" className="sr-only">Search help</label>
        <input id="help-q" className="flex-1 bg-transparent border-0 outline-none h-14 text-[16px]" placeholder="Search features and guides, e.g. DKIM, alias, OTP" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      <section className="mt-8">
        <h2 className="text-[20px] font-bold mb-3">Show me how</h2>
        <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(250px,1fr))]">
          {tours.map((t) => (
            <button key={t.id} onClick={() => startTour(t.id)} className="glass lum-border card-lift p-4 text-left cursor-pointer flex items-center gap-3">
              <span className="dim-icon" style={{ width: 40, height: 40 }}><Play size={17} /></span>
              <span><b className="block">{t.title}</b><span className="text-[13px] muted">{t.steps.length} steps · pause or skip any time</span></span>
            </button>
          ))}
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-[20px] font-bold mb-3">Feature explorer</h2>
        {found.length === 0 && <p className="muted">No guide matches “{q}”. Try a simpler word, or ask support.</p>}
        <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(280px,1fr))]">
          {found.map((g) => (
            <button key={g.id} onClick={() => openGuide(g.id)} className="glass card-lift p-4 text-left cursor-pointer grid gap-2 content-start">
              <span className="flex items-center gap-2"><b className="flex-1">{g.title}</b><span className={`chip ${g.difficulty === "Easy" ? "tone-ok" : g.difficulty === "Moderate" ? "tone-info" : "tone-warn"}`}>{g.difficulty}</span></span>
              <span className="text-[14px] muted">{g.what}</span>
              <span className="text-[12px] faint">For: {g.who.split(".")[0]}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="mt-8 glass p-5">
        <div className="flex items-center gap-2"><Wrench size={18} className="tone-info" /><h2 className="text-[20px] font-bold">Smart Troubleshooter</h2></div>
        <p className="muted text-[14px] mt-1">Pick an error code you've seen. SampMail explains it in plain language.</p>
        <div className="flex gap-2 flex-wrap mt-3">
          {ERRORS.map((e) => <button key={e.code} className="chip cursor-pointer mono" aria-pressed={err.code === e.code} style={{ borderColor: err.code === e.code ? "var(--accent-2)" : undefined }} onClick={() => setErr(e)}>{e.code}</button>)}
        </div>
        <dl className="grid sm:grid-cols-2 gap-x-8 gap-y-3 mt-4 m-0">
          {[["What happened", err.what], ["Why it happened", err.why], ["Is it temporary?", err.temporary ? "Yes. It usually fixes itself." : "No. Something needs to change."], ["What you can do", err.you], ["What SampMail does automatically", err.we]].map(([k, v]) => (
            <div key={k}><dt className="text-[13px] font-semibold text-[var(--accent-2)]">{k}</dt><dd className="m-0">{v}</dd></div>
          ))}
        </dl>
      </section>

      <section className="mt-8">
        <h2 className="text-[20px] font-bold mb-3">Frequently asked questions</h2>
        <div className="grid gap-2">
          {FAQ.map(([qq, a]) => (
            <details key={qq} className="glass p-4" style={{ borderRadius: 16 }}>
              <summary className="font-semibold cursor-pointer">{qq}</summary>
              <p className="m-0 mt-2 muted">{a}</p>
            </details>
          ))}
        </div>
        <p className="text-[13px] faint mt-4">Coming later in the Help Centre: developer and API documentation, video tutorials, release notes, system status, support tickets and the private AI help assistant.</p>
      </section>
    </div>
  );
}
