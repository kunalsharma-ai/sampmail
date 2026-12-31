"use client";

import { Building2, Clock, Forward, Inbox, Layers, Mail, MailPlus, Megaphone, Newspaper, ClipboardList, Server, ShieldAlert, Tags, User, Users, Webhook, Zap, KeyRound, BellRing, Headset, Briefcase, Wallet, UserRound, Settings2, type LucideIcon } from "lucide-react";
import { atLeast, useStore, type Mode, type Route } from "@/lib/store";
import { InfoButton, SimBadge } from "@/components/InfoButton";
import { LIVE } from "@/lib/api";
import { ACCOUNTS_TAB_KEY } from "./LiveAccounts";

export type Creates = "Mailbox" | "Address only" | "Sender identity" | "Configuration";
interface Item { id: string; label: string; desc: string; icon: LucideIcon; creates: Creates; mode: Mode; wizard?: boolean; phase?: number; guide?: string; route?: Route }
interface Group { id: string; title: string; blurb: string; items: Item[] }

// Section 11: SampMail OneCreate. Makes it explicit which options create a real mailbox.
const GROUPS: Group[] = [
  {
    id: "mailboxes", title: "Mailboxes", blurb: "Real inboxes that store mail and can be signed in to.",
    items: [
      { id: "individual", label: "Individual business email", desc: "For one person", icon: User, creates: "Mailbox", mode: "simple", wizard: true, guide: "create-email" },
      { id: "department", label: "Department email", desc: "For a team or department", icon: Building2, creates: "Mailbox", mode: "simple", wizard: true },
      { id: "shared", label: "Shared mailbox", desc: "One inbox, many people", icon: Users, creates: "Mailbox", mode: "simple", wizard: true, guide: "shared-mailbox" },
      { id: "support", label: "Customer support mailbox", desc: "support@ with assignment", icon: Headset, creates: "Mailbox", mode: "professional", wizard: true },
      { id: "sales", label: "Sales mailbox", desc: "sales@ for enquiries", icon: Briefcase, creates: "Mailbox", mode: "professional", wizard: true },
      { id: "hr", label: "HR mailbox", desc: "hr@ with restricted access", icon: UserRound, creates: "Mailbox", mode: "professional", wizard: true },
      { id: "finance", label: "Finance mailbox", desc: "accounts@ with restricted access", icon: Wallet, creates: "Mailbox", mode: "professional", wizard: true },
      { id: "service", label: "Service mailbox", desc: "For a system that reads mail", icon: Settings2, creates: "Mailbox", mode: "expert", wizard: true },
      { id: "temporary", label: "Temporary project mailbox", desc: "Expires on a date you set", icon: Clock, creates: "Mailbox", mode: "professional", wizard: true },
    ],
  },
  {
    id: "addresses", title: "Extra addresses", blurb: "Addresses that deliver into existing mailboxes. No separate inbox or password.",
    items: [
      { id: "alias", label: "Email alias", desc: "Another address for a mailbox", icon: Tags, creates: "Address only", mode: "simple", phase: 3, guide: "alias" },
      { id: "group", label: "Distribution group", desc: "One address, delivers to many", icon: Layers, creates: "Address only", mode: "simple", phase: 3 },
      { id: "forwarding", label: "Forwarding address", desc: "Passes mail to another address", icon: Forward, creates: "Address only", mode: "professional", phase: 3 },
      { id: "role", label: "Role-based address", desc: "info@, admin@, careers@", icon: Mail, creates: "Address only", mode: "professional", phase: 3 },
      { id: "catchall", label: "Catch-all with security controls", desc: "Receives mail for unknown addresses", icon: ShieldAlert, creates: "Address only", mode: "expert", phase: 3 },
    ],
  },
  {
    id: "senders", title: "Application senders", blurb: "Identities your website or app sends from. They send, but are not inboxes.",
    items: [
      { id: "transactional", label: "Transactional sender", desc: "Receipts, alerts, account emails", icon: Zap, creates: "Sender identity", mode: "simple", phase: 5, guide: "transactional" , route: "transactional" },
      { id: "otp", label: "OTP sender", desc: "One-time codes that expire fast", icon: KeyRound, creates: "Sender identity", mode: "simple", phase: 5, guide: "transactional" , route: "transactional" },
      { id: "noreply", label: "No-reply sender", desc: "Outgoing only", icon: MailPlus, creates: "Sender identity", mode: "professional", phase: 5 , route: "transactional" },
      { id: "notify", label: "Automated notification sender", desc: "System and workflow alerts", icon: BellRing, creates: "Sender identity", mode: "professional", phase: 5 , route: "transactional" },
      { id: "marketing", label: "Marketing sender", desc: "Campaigns, kept apart from transactional", icon: Megaphone, creates: "Sender identity", mode: "simple", phase: 6 , route: "campaigns" },
      { id: "newsletter", label: "Newsletter sender", desc: "Regular updates to subscribers", icon: Newspaper, creates: "Sender identity", mode: "professional", phase: 6 , route: "campaigns" },
      { id: "survey", label: "Survey invitation sender", desc: "Panel and survey invitations", icon: ClipboardList, creates: "Sender identity", mode: "professional", phase: 6 , route: "campaigns" },
    ],
  },
  {
    id: "infra", title: "Infrastructure and developer", blurb: "Technical building blocks for developers and administrators.",
    items: [
      { id: "inbound", label: "Inbound email API", desc: "Receive mail as webhooks", icon: Webhook, creates: "Configuration", mode: "expert", phase: 5 },
      { id: "server", label: "Mail server", desc: "Dedicated or self-hosted", icon: Server, creates: "Configuration", mode: "expert", phase: 3, guide: "mail-server", route: "servers" },
      { id: "custom", label: "Custom email configuration", desc: "Advanced routing and policies", icon: Inbox, creates: "Configuration", mode: "expert", phase: 3 },
    ],
  },
];

/** In live mode these are made as aliases, which can deliver to one address or many. */
const AS_ALIAS = new Set(["alias", "group", "forwarding", "role"]);
/** Not built: a signed-in organisation isn't offered them. */
const NOT_BUILT = new Set(["temporary", "catchall", "inbound", "custom"]);
const live = (it: Item) => LIVE && AS_ALIAS.has(it.id);

const tone: Record<Creates, string> = { Mailbox: "tone-ok", "Address only": "tone-info", "Sender identity": "tone-warn", Configuration: "" };

export const WIZARD_PRESET_KEY = "sampmail.wizardPreset";

export function CreateMenu() {
  const { prefs, go, notify } = useStore();

  const pick = (it: Item) => {
    if (live(it)) {
      try { sessionStorage.setItem(ACCOUNTS_TAB_KEY, "aliases"); } catch { /* ignore */ }
      go("accounts");
    } else if (it.wizard) {
      try { if (!LIVE) sessionStorage.setItem(WIZARD_PRESET_KEY, it.id); } catch { /* ignore */ }
      go("create-email");
    } else if (it.route) {
      go(it.route);
    } else {
      notify(`${it.label} is designed but not built yet. It arrives in Phase ${it.phase}.`);
    }
  };

  return (
    <div className="max-w-[1240px] mx-auto">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-[32px] font-extrabold">Create New</h1>
        {!LIVE && <SimBadge />}
      </div>
      <p className="muted mt-1 max-w-[720px]">Everything you can create, in one place. The coloured label tells you what each option really makes: a <b className="tone-ok">mailbox</b> you can sign in to, an <b className="tone-info">address</b> that delivers to one, or a <b className="tone-warn">sender</b> your apps send from.</p>

      {GROUPS.map((g) => {
        const items = g.items.filter((i) => atLeast(prefs.mode, i.mode) && !(LIVE && NOT_BUILT.has(i.id)));
        if (items.length === 0) return null;
        return (
          <section key={g.id} className="mt-7" data-tour={`create-${g.id}`}>
            <h2 className="text-[19px] font-bold">{g.title}</h2>
            <p className="text-[14px] muted mb-3">{g.blurb}</p>
            <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(260px,1fr))]">
              {items.map((it) => (
                <div key={it.id} data-tour={`create-${it.id}`} className="glass lum-border card-lift card-link p-4 flex gap-3 cursor-pointer relative">
                  <div className="dim-icon" style={{ width: 42, height: 42 }}><it.icon size={19} /></div>
                  <div className="flex-1">
                    <div className="flex items-start gap-2"><button type="button" className="card-link-target font-bold flex-1 text-left" onClick={() => pick(it)}>{it.label}</button>{it.guide && <span className="relative z-10"><InfoButton id={it.guide} /></span>}</div>
                    <div className="text-[13px] muted">{it.desc}</div>
                    <div className="flex gap-2 mt-2 flex-wrap">
                      <span className={`chip ${tone[it.creates]}`}><span className="dot" />{it.creates}</span>
                      {!it.wizard && !it.route && !live(it) && <span className="chip faint">Phase {it.phase}</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        );
      })}
      {prefs.mode !== "expert" && <p className="mt-6 text-[13px] faint">More technical options, such as mail servers and inbound APIs, appear in Expert mode.</p>}
    </div>
  );
}
