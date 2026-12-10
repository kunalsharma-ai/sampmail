"use client";

import { useEffect, useState } from "react";
import { ArrowRight, Bot, Check, ChevronLeft, Globe, Lock, Mail, Megaphone, Server, ShieldCheck, Sparkles, Workflow, Zap } from "lucide-react";
import { useStore } from "@/lib/store";
import { api, LIVE } from "@/lib/api";
import { approx, money, type Currency, type Local, type Pricing } from "@/lib/money";

const PRODUCTS = [
  { icon: Mail, title: "Business email", desc: "Professional mailboxes on your own domain, with calendar, contacts and shared inboxes." },
  { icon: Zap, title: "Transactional email", desc: "One-time codes, receipts and alerts from your apps, through a fast, expiry-aware queue." },
  { icon: Megaphone, title: "Campaigns", desc: "Permission-based newsletters with consent, unsubscribes and send-time handled for you." },
  { icon: Workflow, title: "Automation", desc: "Describe a routine in plain words and let it run, with approvals where they matter." },
  { icon: Bot, title: "Private AI employees", desc: "AI that drafts and sorts email inside your limits, running on our own servers, never a third party's." },
  { icon: Server, title: "Your own mail servers", desc: "Dedicated servers in our cloud, on your VPS or in your data centre, set up by a guided wizard." },
];

/**
 * The approved price list (2026-12-10): one US$ price worldwide, rupees in India.
 * Yearly prices per user a month; paying monthly costs about 20% more. When the site runs against the API,
 * GET /pricing replaces these with the live list (Super Admin can change it) and the visitor's country from their IP.
 */
const PLANS = [
  { id: "starter", name: "Starter", usd: [199, 239], inr: [6900, 7900], for: "Small teams getting a professional address", features: ["10 GB mailbox", "Custom domain", "Webmail, calendar, contacts", "Private AI writing help", "Guided setup and email support"] },
  { id: "business", name: "Business", usd: [499, 599], inr: [14900, 17900], featured: true, for: "Growing companies that send from their apps", features: ["30 GB mailbox", "Shared inboxes", "App and campaign email: 10,000 a month", "Campaigns, automation, Template Studio", "Single sign-on"] },
  { id: "pro", name: "Pro", usd: [899, 1079], inr: [29900, 34900], for: "Teams that send at volume", features: ["50 GB mailbox", "App and campaign email: 50,000 a month", "Delivery reports", "Everything in Business", "Priority support"] },
  { id: "enterprise", name: "Enterprise", usd: [1499, null], inr: [49900, null], from: true, for: "Dedicated infrastructure and governance", features: ["100 GB mailbox", "Dedicated servers and IP pools", "Sending volume by agreement", "On-premise or hybrid", "White-label and reseller options"] },
] as { id: string; name: string; usd: [number, number | null]; inr: [number, number | null]; featured?: boolean; from?: boolean; for: string; features: string[] }[];
/** Monthly billing costs about 20% more than yearly; rounded to end in 9. */
const monthlyOf = (yearly: number, cur: Currency) => (cur === "USD" ? Math.round((yearly * 1.2) / 10) * 10 - 1 : Math.round((yearly * 1.2) / 1000) * 1000 - 100);

const FAQ = [
  ["Do you use outside AI services like ChatGPT?", "No. SampMail's AI runs on our own servers. Your email is never sent to an outside AI company, and it is never used for training without your explicit permission."],
  ["Can I keep my existing domain and email?", "Yes. You connect your domain with guided DNS steps, and the migration tool copies existing mail from your current provider."],
  ["Do you guarantee my emails reach the inbox?", "No honest provider can. We give you authenticated sending, reputation protection and clear delivery reports so you can see exactly what happened to each message."],
  ["Is there a free trial?", "Yes, 14 days with up to 5 users, no card required (planned)."],
];

const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

export function PublicSite() {
  const { go } = useStore();
  const [annual, setAnnual] = useState(true);
  // Which list to show: India sees rupees; everyone else US$ with their own currency beside it. Live: from the visitor's IP.
  const [cur, setCur] = useState<Currency>(() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Calcutta" || Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Kolkata" ? "INR" : "USD"; } catch { return "USD"; } });
  const [local, setLocal] = useState<Local | null>(null);
  const [live, setLive] = useState<Pricing["plans"] | null>(null);
  useEffect(() => { if (LIVE) api<Pricing>("GET", "/pricing").then((x) => { setCur(x.currency); setLocal(x.local); if (x.plans.length) setLive(x.plans); }).catch(() => {}); }, []);
  const plans = PLANS.map((p) => {
    const l = live?.find((x) => x.id === p.id);
    const livePrice = l ? (cur === "USD" ? l.price_usd_cents : l.price_paise) : null;
    // Enterprise is priced per agreement in the catalogue; the site still shows its "from" price.
    const yearly = livePrice ?? (l && !p.from ? null : cur === "USD" ? p.usd[0] : p.inr[0]);
    const listed = cur === "USD" ? p.usd : p.inr;
    const liveMonthly = l ? (cur === "USD" ? l.monthly_price_usd_cents : l.monthly_price_paise) : null;
    const monthly = yearly === null || p.from ? null : liveMonthly ?? (yearly === listed[0] ? listed[1] : monthlyOf(yearly, cur));
    return { ...p, name: l?.name ?? p.name, yearly, monthly };
  });
  return (
    <div className="min-h-dvh">
      <div className="sm-aurora" aria-hidden="true"><i /></div>
      <div className="sticky top-0 z-40 px-3 pt-3">
        <nav className="glass max-w-[1240px] mx-auto h-16 px-4 flex items-center gap-4" style={{ borderRadius: 20 }} aria-label="Website">
          <b className="display text-[19px] flex items-center gap-2"><span className="dim-icon" style={{ width: 32, height: 32, borderRadius: 10 }}><Mail size={16} /></span>SampMail</b>
          <span className="flex-1" />
          <button className="hidden md:inline muted no-underline hover:underline bg-transparent border-0 cursor-pointer p-0" onClick={() => jump("site-products")}>Products</button>
          <button className="hidden md:inline muted no-underline hover:underline bg-transparent border-0 cursor-pointer p-0" onClick={() => jump("site-pricing")}>Pricing</button>
          <button className="hidden md:inline muted no-underline hover:underline bg-transparent border-0 cursor-pointer p-0" onClick={() => jump("site-faq")}>FAQ</button>
          <button className="btn btn-ghost" onClick={() => go("home")}>Sign in</button>
          <button className="btn btn-primary" onClick={() => go("signup")}>Start free</button>
        </nav>
      </div>
      {!LIVE && <div className="max-w-[1240px] mx-auto px-4 text-center text-[12px] faint mt-2">Preview of the public website.</div>}

      <header className="max-w-[1240px] mx-auto px-4 pt-12 pb-16 grid lg:grid-cols-[1.1fr_1fr] gap-10 items-center">
        <div>
          <span className="chip"><Sparkles size={12} className="tone-info" /> Email, automation and private AI in one place</span>
          <h1 className="text-[clamp(36px,5.4vw,60px)] font-extrabold mt-4" style={{ textWrap: "balance", lineHeight: 1.04 }}>Advanced email technology. Remarkably simple to use.</h1>
          <p className="text-[18px] muted mt-4 max-w-[560px]">Business mailboxes, app emails, campaigns and AI assistants, on infrastructure we run ourselves. Every screen explains itself, so anyone on your team can set it up.</p>
          <div className="flex gap-3 mt-7 flex-wrap">
            <button className="btn btn-primary" style={{ minHeight: 48, padding: "0 22px" }} onClick={() => go("signup")}>Start your free trial <ArrowRight size={17} /></button>
            <button className="btn" style={{ minHeight: 48, padding: "0 22px" }} onClick={() => go("home")}>Explore the product</button>
          </div>
          <div className="flex gap-5 mt-7 text-[14px] muted flex-wrap">
            <span className="flex items-center gap-2"><Lock size={15} className="tone-ok" /> No outside AI services</span>
            <span className="flex items-center gap-2"><Server size={15} className="tone-ok" /> Our own mail servers</span>
            <span className="flex items-center gap-2"><Globe size={15} className="tone-ok" /> Built in India, for the world</span>
          </div>
        </div>
        <div className="glass lum-border p-4 relative" style={{ borderRadius: 28 }} aria-hidden="true">
          <div className="glass glass-strong p-4" style={{ borderRadius: 20 }}>
            <div className="text-[13px] muted">Good morning, Priya</div>
            <div className="display text-[24px] font-extrabold mt-1">What would you like to do today?</div>
            <div className="grid grid-cols-2 gap-2 mt-4">
              {[[Mail, "Create email account"], [Zap, "Connect my website"], [Megaphone, "Send a newsletter"], [Bot, "Create AI assistant"]].map(([I, l]) => { const Icon = I as typeof Mail; return (
                <div key={l as string} className="glass p-3 flex items-center gap-2 text-[13px] font-semibold" style={{ borderRadius: 14 }}><span className="dim-icon" style={{ width: 32, height: 32, borderRadius: 10 }}><Icon size={15} /></span>{l as string}</div>
              ); })}
            </div>
          </div>
          <div className="glass glass-panel absolute -bottom-16 left-4 sm:-left-6 p-3 w-[250px] text-left" style={{ borderRadius: 16 }}>
            <div className="text-[12px] font-semibold text-[var(--accent-2)]">SampGuide</div>
            <div className="font-bold text-[14px]">What is DKIM?</div>
            <div className="text-[12px] muted">It signs your emails so Gmail and Outlook can trust they really came from you.</div>
          </div>
        </div>
      </header>

      <section id="site-products" className="max-w-[1240px] mx-auto px-4 py-12">
        <h2 className="text-[34px] font-extrabold" style={{ textWrap: "balance" }}>Everything your business sends and receives</h2>
        <p className="muted mt-2 max-w-[640px]">Start with one product and switch on others when you need them. Simple mode keeps the screen calm; Expert mode is there for your IT team.</p>
        <div className="grid gap-3 mt-7 grid-cols-[repeat(auto-fill,minmax(300px,1fr))]">
          {PRODUCTS.map((p) => (
            <article key={p.title} className="glass lum-border card-lift p-5"><div className="dim-icon"><p.icon size={22} /></div><h3 className="text-[19px] font-bold mt-4">{p.title}</h3><p className="muted mt-1 mb-0">{p.desc}</p></article>
          ))}
        </div>
      </section>

      <section className="max-w-[1240px] mx-auto px-4 py-12 grid lg:grid-cols-3 gap-4">
        {[["1", "Tell us what you want", "“Ten employee emails and OTPs for my website.” SampMail turns it into a setup plan."], ["2", "Follow the guided steps", "Each step says what it does and why. Copy the DNS records, press Verify, done."], ["3", "See everything working", "Delivery reports in plain language, and help on every screen if something goes wrong."]].map(([n, t, d]) => (
          <div key={n} className="glass p-6"><div className="display text-[40px] font-extrabold text-[var(--accent-2)]">{n}</div><h3 className="text-[19px] font-bold">{t}</h3><p className="muted mb-0">{d}</p></div>
        ))}
      </section>

      <section id="site-pricing" className="max-w-[1240px] mx-auto px-4 py-12">
        <div className="flex items-end gap-4 flex-wrap">
          <div className="flex-1"><h2 className="text-[34px] font-extrabold">Simple pricing</h2><p className="muted mt-1 mb-0">Per user, per month. {cur === "INR" ? "Prices in rupees for India, plus 18% GST." : "One price in US dollars worldwide" + (local ? `, with the amount in ${local.currency} for guidance.` : ".")}</p>
            <div className="tabs mt-3" role="radiogroup" aria-label="Currency">
              <button role="radio" aria-checked={cur === "USD"} aria-selected={cur === "USD"} className="tab" onClick={() => setCur("USD")}>US$</button>
              <button role="radio" aria-checked={cur === "INR"} aria-selected={cur === "INR"} className="tab" onClick={() => setCur("INR")}>₹ India</button>
            </div></div>
          <div className="tabs" role="radiogroup" aria-label="Billing period">
            <button role="radio" aria-checked={!annual} aria-selected={!annual} className="tab" onClick={() => setAnnual(false)}>Monthly</button>
            <button role="radio" aria-checked={annual} aria-selected={annual} className="tab" onClick={() => setAnnual(true)}>Yearly (save about 17%)</button>
          </div>
        </div>
        <div className="grid gap-4 mt-7 md:grid-cols-2 xl:grid-cols-4">
          {plans.map((p) => { const price = p.yearly === null ? null : annual || p.monthly === null ? p.yearly : p.monthly; return (
            <article key={p.name} className={`glass p-6 grid gap-4 content-start ${p.featured ? "lum-border" : ""}`} style={p.featured ? { borderColor: "var(--accent-2)", boxShadow: "0 0 0 1px var(--accent-2), var(--shadow)" } : undefined}>
              <div className="flex items-center gap-2"><h3 className="text-[21px] font-bold flex-1">{p.name}</h3>{p.featured && <span className="chip tone-info">Most popular</span>}</div>
              <div className="muted text-[14px]">{p.for}</div>
              <div><span className="text-[14px] muted">{p.from ? "From " : ""}</span><span className="display text-[40px] font-extrabold">{price === null ? "Talk to us" : money(price, cur)}</span>{price !== null && <span className="muted text-[14px]"> per user / month{annual || p.monthly === null ? ", billed yearly" : ""}</span>}
                {price !== null && cur === "USD" && approx(price, local) && <div className="text-[13px] muted">{approx(price, local)} {local!.currency}</div>}</div>
              <ul className="list-none p-0 m-0 grid gap-2 text-[14px]">{p.features.map((f) => <li key={f} className="flex gap-2"><Check size={16} className="tone-ok shrink-0 mt-0.5" />{f}</li>)}</ul>
              <button className={`btn ${p.featured ? "btn-primary" : ""}`} onClick={() => go("signup")}>{p.from ? "Talk to sales" : "Start 14-day free trial"}</button>
            </article>
          ); })}
        </div>
        <p className="text-[13px] muted mt-4">Extra sending, storage, dedicated IPs and AI actions are add-ons. {cur === "INR" ? "Prices exclude GST." : "Billed in US dollars; your bank may convert at its own rate."}</p>
      </section>

      <section className="max-w-[1240px] mx-auto px-4 py-12">
        <div className="glass p-8 grid lg:grid-cols-[1fr_1fr] gap-8 items-center" style={{ borderRadius: 28 }}>
          <div><ShieldCheck size={34} className="tone-ok" /><h2 className="text-[30px] font-extrabold mt-3">Private by design</h2><p className="muted">Your mail stays on infrastructure we operate. AI runs on our own GPU servers. Encryption in transit and at rest, multi-factor sign-in, audit logs and regional data options.</p></div>
          <ul className="list-none p-0 m-0 grid gap-3">{["No email content sent to outside AI providers", "Customer data never used for training without permission", "Designed for GDPR and India's DPDP Act", "Independent audits planned before any certification claims"].map((x) => <li key={x} className="flex gap-2"><Check size={18} className="tone-ok shrink-0" />{x}</li>)}</ul>
        </div>
      </section>

      <section id="site-faq" className="max-w-[900px] mx-auto px-4 py-12">
        <h2 className="text-[34px] font-extrabold mb-5">Questions</h2>
        <div className="grid gap-2">{FAQ.map(([q, a]) => <details key={q} className="glass p-4" style={{ borderRadius: 16 }}><summary className="font-semibold cursor-pointer">{q}</summary><p className="m-0 mt-2 muted">{a}</p></details>)}</div>
      </section>

      <footer className="border-t border-[var(--border)] mt-8">
        <div className="max-w-[1240px] mx-auto px-4 py-8 flex gap-4 flex-wrap text-[14px] muted">
          <span className="flex-1">© 2026 Frequent Research Fieldwork Solutions Pvt Ltd · SampMail</span>
          <a href="#help" className="muted">Help Centre</a><button className="muted bg-transparent border-0 cursor-pointer p-0" onClick={() => jump("site-pricing")}>Pricing</button><span>Status (planned)</span>
        </div>
      </footer>
    </div>
  );
}

export function Signup() {
  const { go, notify } = useStore();
  const [s, setS] = useState(0);
  const [f, setF] = useState({ name: "", email: "", org: "", size: "2–10", domain: "", hasDomain: true, goals: [] as string[] });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const [touched, setTouched] = useState(false);
  const errs: Record<string, string> = {};
  if (s === 0) {
    if (!f.name.trim()) errs.name = "Please enter your name.";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) errs.email = "Please enter a valid work email.";
  }
  if (s === 1) {
    if (!f.org.trim()) errs.org = "Please enter your organisation's name.";
    if (f.hasDomain && !/^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/.test(f.domain.toLowerCase())) errs.domain = "Enter a domain like yourcompany.com, or choose “I don't have one yet”.";
  }
  const E = ({ k }: { k: string }) => (touched && errs[k] ? <div className="error-text" role="alert">{errs[k]}</div> : null);
  const next = () => { if (Object.keys(errs).length) { setTouched(true); return; } setTouched(false); setS(s + 1); };

  return (
    <div className="min-h-dvh grid place-items-center p-4">
      <div className="sm-aurora" aria-hidden="true"><i /></div>
      <div className="glass glass-panel w-full max-w-[560px] p-6 sm:p-8" style={{ borderRadius: 28 }}>
        <button className="btn btn-sm btn-ghost mb-2" onClick={() => (s === 0 ? go("site") : setS(s - 1))}><ChevronLeft size={15} /> Back</button>
        <div className="text-[13px] muted">Step {s + 1} of 3 · Prototype, no account is created</div>
        {s === 0 && (<div className="grid gap-4 mt-2">
          <h1 className="text-[28px] font-extrabold">Start your free trial</h1>
          <div className="field"><label htmlFor="su-n">Your name</label><input id="su-n" className="input" autoComplete="name" value={f.name} onChange={(e) => set({ name: e.target.value })} /><E k="name" /></div>
          <div className="field"><label htmlFor="su-e">Work email</label><input id="su-e" className="input" type="email" autoComplete="email" value={f.email} onChange={(e) => set({ email: e.target.value })} /><E k="email" /><div className="hint">We send a code to confirm it's you.</div></div>
        </div>)}
        {s === 1 && (<div className="grid gap-4 mt-2">
          <h1 className="text-[28px] font-extrabold">About your organisation</h1>
          <div className="field"><label htmlFor="su-o">Organisation name</label><input id="su-o" className="input" value={f.org} onChange={(e) => set({ org: e.target.value })} /><E k="org" /></div>
          <div className="field"><label htmlFor="su-s">Team size</label><select id="su-s" className="input" value={f.size} onChange={(e) => set({ size: e.target.value })}>{["Just me", "2–10", "11–50", "51–250", "250+"].map((x) => <option key={x}>{x}</option>)}</select></div>
          <div className="field"><label htmlFor="su-d">Your domain</label><input id="su-d" className="input" placeholder="yourcompany.com" disabled={!f.hasDomain} value={f.domain} onChange={(e) => set({ domain: e.target.value.trim() })} /><E k="domain" />
            <label className="flex items-center gap-2 mt-1 text-[14px] cursor-pointer"><input type="checkbox" className="w-4 h-4 accent-[var(--accent)]" checked={!f.hasDomain} onChange={(e) => set({ hasDomain: !e.target.checked })} /> I don't have one yet</label></div>
        </div>)}
        {s === 2 && (<div className="grid gap-4 mt-2">
          <h1 className="text-[28px] font-extrabold">What do you want to do first?</h1>
          <p className="m-0 muted">We'll set up your Home screen and Setup Passport around this. You can change it any time.</p>
          <div className="grid gap-2">{["Create email addresses for my team", "Send OTPs and alerts from my website", "Send newsletters", "Try an AI assistant", "Move email from another provider"].map((g) => (
            <label key={g} className="flex items-center gap-3 p-3 rounded-[14px] border cursor-pointer" style={{ borderColor: f.goals.includes(g) ? "var(--accent-2)" : "var(--border)", background: f.goals.includes(g) ? "var(--surface-2)" : "var(--surface)" }}>
              <input type="checkbox" className="w-5 h-5 accent-[var(--accent)]" checked={f.goals.includes(g)} onChange={() => set({ goals: f.goals.includes(g) ? f.goals.filter((x) => x !== g) : [...f.goals, g] })} />{g}
            </label>))}</div>
        </div>)}
        <div className="flex mt-6">
          <span className="flex-1" />
          {s < 2 ? <button className="btn btn-primary" onClick={next}>Continue <ArrowRight size={16} /></button>
            : <button className="btn btn-primary" onClick={() => { notify("Prototype: no account was created. Welcome to the demo workspace."); go("home"); }}>Create my workspace</button>}
        </div>
      </div>
    </div>
  );
}
