"use client";

import { useState } from "react";
import {
  Activity, Bot, CircleCheck, Download, Eye, EyeOff, Globe, Inbox, LifeBuoy, MailPlus, Megaphone, PenLine,
  Plug, Server, Sparkles, Workflow, Zap, type LucideIcon,
} from "lucide-react";
import { atLeast, useStore, type Mode, type Route } from "@/lib/store";
import { demoStats, demoOrg } from "@/lib/demo-data";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { useSession } from "@/lib/session";
import { LiveHomeWidgets } from "@/views/LiveHome";
import { IndustryWorkspace } from "@/views/LiveSetup";

interface ActionCard { id: string; title: string; desc: string; icon: LucideIcon; c1: string; c2: string; route: Route; guide?: string; mode: Mode }

// Section 9: "What would you like to do today?" action cards.
const ACTIONS: ActionCard[] = [
  { id: "create-email", title: "Create Email Account", desc: "A new address for a person or team", icon: MailPlus, c1: "#315CF5", c2: "#00CFE8", route: "create-email", guide: "create-email", mode: "simple" },
  { id: "compose", title: "Compose Email", desc: "Write and send a message", icon: PenLine, c1: "#875CFF", c2: "#315CF5", route: "inbox", mode: "simple" },
  { id: "inbox", title: "Open My Inbox", desc: LIVE ? "Read and answer your mail" : `${demoStats.unread} unread messages`, icon: Inbox, c1: "#00CFE8", c2: "#00CFA6", route: "inbox", mode: "simple" },
  { id: "domain", title: "Add Domain", desc: "Use your own company domain", icon: Globe, c1: "#00CFA6", c2: "#315CF5", route: "domains", guide: "domain", mode: "simple" },
  { id: "transactional", title: "Create Transactional Email", desc: "OTPs and alerts from your app", icon: Zap, c1: "#E7C58B", c2: "#FF7185", route: "transactional", guide: "transactional", mode: "simple" },
  { id: "campaign", title: "Create Email Campaign", desc: "Send to many people with consent", icon: Megaphone, c1: "#FF7185", c2: "#875CFF", route: "campaigns", mode: "simple" },
  { id: "automation", title: "Create Automation", desc: "Let routine emails run themselves", icon: Workflow, c1: "#315CF5", c2: "#875CFF", route: "automation", mode: "professional" },
  { id: "ai-employee", title: "Create AI Employee", desc: "A private AI assistant for a mailbox", icon: Bot, c1: "#875CFF", c2: "#00CFE8", route: "ai", guide: "ai-employee", mode: "simple" },
  { id: "connect", title: "Connect Application", desc: "Link your website, CRM or app", icon: Plug, c1: "#00CFE8", c2: "#315CF5", route: "developer", guide: "transactional", mode: "simple" },
  { id: "server", title: "Create Mail Server", desc: "Dedicated or self-hosted server", icon: Server, c1: "#10182C", c2: "#315CF5", route: "servers", guide: "mail-server", mode: "expert" },
  { id: "import", title: "Import Existing Emails", desc: "Move mail from another provider", icon: Download, c1: "#00CFA6", c2: "#00CFE8", route: "accounts", mode: "professional" },
  { id: "delivery", title: "Check Email Delivery", desc: "See if a message arrived", icon: Activity, c1: "#315CF5", c2: "#00CFA6", route: "delivery", mode: "professional" },
  { id: "help", title: "Get Help", desc: "Guides, tours and answers", icon: LifeBuoy, c1: "#E7C58B", c2: "#875CFF", route: "help", mode: "simple" },
];

const WIDGETS = ["Overview", "Setup Passport", "AI recommendations", "Server health", "Recent activity"] as const;

function Orb() {
  // Dimensional illustration: a glass envelope orbiting a luminous sphere. Static SVG (no WebGL) so it is light on any laptop.
  return (
    <svg viewBox="0 0 260 200" className="w-full h-full" aria-hidden="true">
      <defs>
        <radialGradient id="orb" cx=".35" cy=".3" r=".75"><stop offset="0" stopColor="#fff" stopOpacity=".95" /><stop offset=".25" stopColor="#00CFE8" /><stop offset=".7" stopColor="#315CF5" /><stop offset="1" stopColor="#875CFF" /></radialGradient>
        <linearGradient id="env" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#fff" stopOpacity=".55" /><stop offset="1" stopColor="#fff" stopOpacity=".12" /></linearGradient>
        <filter id="glow"><feGaussianBlur stdDeviation="10" /></filter>
      </defs>
      <ellipse cx="130" cy="182" rx="70" ry="9" fill="#000" opacity=".25" />
      <circle cx="130" cy="98" r="62" fill="#315CF5" opacity=".45" filter="url(#glow)" />
      <circle cx="130" cy="98" r="54" fill="url(#orb)" />
      <ellipse cx="130" cy="98" rx="100" ry="26" fill="none" stroke="#DCE5F2" strokeOpacity=".45" strokeWidth="1.2" transform="rotate(-14 130 98)" />
      <g className="sm-float">
        <rect x="168" y="38" width="64" height="44" rx="9" fill="url(#env)" stroke="#fff" strokeOpacity=".7" />
        <path d="M172 44l28 20 28-20" fill="none" stroke="#fff" strokeOpacity=".9" strokeWidth="2" strokeLinecap="round" />
      </g>
      <circle cx="44" cy="132" r="7" fill="#E7C58B" />
      <circle cx="214" cy="150" r="4" fill="#00CFA6" />
      <circle cx="58" cy="52" r="3" fill="#FF7185" />
    </svg>
  );
}

export function Home() {
  const { prefs, setPrefs, go, openGuide } = useStore();
  const session = useSession();
  const [customising, setCustomising] = useState(false);
  const actions = ACTIONS.filter((a) => atLeast(prefs.mode, a.mode));
  const pro = atLeast(prefs.mode, "professional");
  const shown = (w: string) => !prefs.hiddenWidgets.includes(w);
  const toggle = (w: string) => setPrefs({ hiddenWidgets: shown(w) ? [...prefs.hiddenWidgets, w] : prefs.hiddenWidgets.filter((x) => x !== w) });

  const hour = new Date().getHours();
  const greet = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

  return (
    <div className="max-w-[1240px] mx-auto">
      <section className="glass lum-border relative overflow-hidden p-6 sm:p-8 grid md:grid-cols-[1fr_300px] gap-4 items-center" style={{ borderRadius: 28 }}>
        <div>
          <div className="flex items-center gap-2 flex-wrap"><span className="muted">{greet}, {LIVE ? (session.me?.name?.split(" ")[0] ?? "") : demoOrg.user}</span>{!LIVE && <SimBadge />}</div>
          <h1 className="text-[clamp(30px,4.4vw,46px)] font-extrabold mt-2" style={{ textWrap: "balance" }}>What would you like to do today?</h1>
          <p className="muted mt-3 max-w-[560px]">Pick a task below, or describe it in your own words. SampMail will take you to the right place and explain each step.</p>
          <div className="flex gap-2 mt-5 flex-wrap">
            <button className="btn btn-primary" onClick={() => go("create-email")}><MailPlus size={17} /> Create an email address</button>
            <button className="btn" onClick={() => openGuide("create-email")}><Sparkles size={17} /> How does SampMail work?</button>
          </div>
        </div>
        <div className="h-[180px] md:h-[220px] hidden sm:block"><Orb /></div>
      </section>

      {LIVE && <IndustryWorkspace />}
      <div className="flex items-center justify-between mt-8 mb-3 gap-3 flex-wrap">
        <h2 className="text-[20px] font-bold">Quick actions</h2>
        <span className="text-[13px] faint">{prefs.mode === "simple" ? "Simple mode shows everyday tasks. Switch to Professional or Expert for more." : `${actions.length} actions in ${prefs.mode} mode`}</span>
      </div>
      <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(230px,1fr))]">
        {actions.map((a) => (
          <div key={a.id} data-tour={`card-${a.id}`} className="glass lum-border card-lift card-link p-4 flex flex-col gap-3 cursor-pointer relative">
            <div className="flex items-start justify-between">
              <div className="dim-icon" style={{ ["--c1" as string]: a.c1, ["--c2" as string]: a.c2 }}><a.icon size={22} /></div>
              {a.guide && <span className="relative z-10"><InfoButton id={a.guide} /></span>}
            </div>
            <div>
              {/* The title is the card's one button; its ::after covers the card so the whole card is clickable. */}
              <button type="button" className="card-link-target font-bold text-[16px] text-left" onClick={() => go(a.route)}>{a.title}</button>
              <div className="text-[13px] muted">{a.desc}</div>
            </div>
          </div>
        ))}
      </div>

      {LIVE ? <LiveHomeWidgets /> : <>
      <div className="flex items-center justify-between mt-10 mb-3">
        <h2 className="text-[20px] font-bold">Your day at a glance</h2>
        <button className="btn btn-sm btn-ghost" aria-expanded={customising} onClick={() => setCustomising(!customising)}>{customising ? "Done" : "Personalise"}</button>
      </div>
      {customising && (
        <div className="glass p-3 mb-3 flex gap-2 flex-wrap fade-in">
          {WIDGETS.filter((w) => w !== "Server health" || pro).map((w) => (
            <button key={w} className="chip cursor-pointer" aria-pressed={shown(w)} onClick={() => toggle(w)}>{shown(w) ? <Eye size={12} /> : <EyeOff size={12} />} {w}</button>
          ))}
        </div>
      )}

      <div className="grid gap-3 lg:grid-cols-3">
        {shown("Overview") && (
          <div className="glass p-5 lg:col-span-2">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              {[
                ["Unread emails", demoStats.unread, "inbox"],
                ["Pending tasks", demoStats.tasks, "inbox"],
                ...(pro ? [["Active mailboxes", demoStats.mailboxes, "accounts"], ["Connected domains", demoStats.domains, "domains"]] : [["Pending approvals", demoStats.approvals, "inbox"], ["Connected domains", demoStats.domains, "domains"]]),
              ].map(([label, v, r]) => (
                <button key={label as string} className="text-left bg-transparent border-0 cursor-pointer p-0" onClick={() => go(r as Route)}>
                  <div className="display text-[32px] font-extrabold">{v as number}</div>
                  <div className="text-[13px] muted">{label as string}</div>
                </button>
              ))}
            </div>
            {pro && (
              <div className="mt-5 pt-4 border-t border-[var(--border)] grid sm:grid-cols-3 gap-4 text-[14px]">
                <div><div className="muted text-[13px]">Accepted by receiving servers (24h)</div><div className="font-bold text-[20px] tone-ok">{demoStats.delivered}%</div><div className="text-[12px] faint">Acceptance is not the same as inbox placement.</div></div>
                <div><div className="muted text-[13px]">Active campaigns</div><div className="font-bold text-[20px]">{demoStats.campaigns}</div></div>
                <div><div className="muted text-[13px]">Automations running</div><div className="font-bold text-[20px]">{demoStats.automations}</div></div>
              </div>
            )}
          </div>
        )}

        {shown("Setup Passport") && (
          <div className="glass p-5">
            <div className="flex items-center justify-between"><h3 className="font-bold text-[16px]">Setup Passport</h3><span className="chip">5 of 8</span></div>
            <ul className="list-none p-0 m-0 mt-3 grid gap-2 text-[14px]">
              {[["Organisation", true], ["Domain", true], ["Email accounts", true], ["Security (MFA)", true], ["Transactional email", true], ["Applications", false], ["AI", false], ["Backup", false]].map(([s, done]) => (
                <li key={s as string} className="flex items-center gap-2">
                  <CircleCheck size={16} className={done ? "tone-ok" : "faint"} />
                  <span className={done ? "" : "muted"}>{s as string}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {shown("AI recommendations") && (
          <div className="glass p-5 lg:col-span-2">
            <div className="flex items-center gap-2"><Sparkles size={16} className="tone-info" /><h3 className="font-bold text-[16px]">Recommendations</h3></div>
            <p className="text-[12px] faint mt-1">Rule-based suggestions in this prototype. Nothing runs until you choose it.</p>
            <ul className="m-0 mt-2 pl-5 grid gap-1.5">{demoStats.recommendations.map((r) => <li key={r}>{r}</li>)}</ul>
          </div>
        )}

        {pro && shown("Server health") && (
          <div className="glass p-5">
            <h3 className="font-bold text-[16px]">Server health</h3>
            <ul className="list-none p-0 m-0 mt-3 grid gap-3">
              {demoStats.serverHealth.map((s) => (
                <li key={s.name}>
                  <div className="flex items-center gap-2 text-[14px]"><span className={`dot dot-live ${s.status === "ok" ? "tone-ok" : "tone-warn"}`} /> <span className="flex-1">{s.name}</span><span className="muted">{s.load}%</span></div>
                  <div className="h-1.5 rounded-full mt-1.5" style={{ background: "var(--surface-2)" }}><div className="h-full rounded-full" style={{ width: `${s.load}%`, background: s.status === "ok" ? "var(--ok)" : "var(--warn)" }} /></div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {shown("Recent activity") && (
          <div className="glass p-5 lg:col-span-3">
            <h3 className="font-bold text-[16px]">Recent activity</h3>
            <ol className="list-none p-0 m-0 mt-3 grid gap-2.5">
              {demoStats.activity.map((a) => (
                <li key={a.text} className="flex gap-3 text-[14px]"><span className="w-[78px] shrink-0 faint">{a.t}</span><span className="flex-1">{a.text}</span><span className="chip">{a.who}</span></li>
              ))}
            </ol>
          </div>
        )}
      </div>
      </>}
    </div>
  );
}
