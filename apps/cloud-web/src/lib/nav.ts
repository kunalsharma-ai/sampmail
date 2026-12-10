import { MessageSquare, Store,
  Activity, Bot, Database, FlaskConical, History, Wand2, BookOpen, Building2, ChartColumn, Code2, CreditCard, Globe, Home, Inbox, Layers,
  LayoutTemplate, LifeBuoy, Mail, Megaphone, Plus, Server, Settings, ShieldCheck, Sparkles, Workflow, Zap, type LucideIcon,
} from "lucide-react";
import type { Mode, Route } from "./store";
import { msg } from "./i18n";

export interface NavItem {
  label: string;
  icon: LucideIcon;
  route: Route;
  /** Lowest mode where this item appears (section 6). */
  mode: Mode;
  /** Prototyped in this slice? Others show an honest "planned" page. */
  ready?: boolean;
  phase?: number;
}

// Order follows section 10 of the master prompt.
export const nav: NavItem[] = [
  { label: msg("Home"), icon: Home, route: "home", mode: "simple", ready: true },
  { label: msg("My Email"), icon: Inbox, route: "inbox", mode: "simple", ready: true },
  { label: msg("Create New"), icon: Plus, route: "create", mode: "simple", ready: true },
  { label: msg("Magic Setup"), icon: Wand2, route: "setup", mode: "simple", ready: true },
  { label: msg("Email Accounts"), icon: Mail, route: "accounts", mode: "professional", ready: true },
  { label: msg("Domains"), icon: Globe, route: "domains", mode: "simple", ready: true },
  { label: msg("Mail Servers"), icon: Server, route: "servers", mode: "expert", ready: true },
  { label: msg("Transactional Emails"), icon: Zap, route: "transactional", mode: "professional", ready: true },
  { label: msg("SMS and WhatsApp"), icon: MessageSquare, route: "messaging", mode: "professional", ready: true },
  { label: msg("Campaigns"), icon: Megaphone, route: "campaigns", mode: "professional", ready: true },
  { label: msg("Templates"), icon: LayoutTemplate, route: "templates", mode: "professional", ready: true },
  { label: msg("Automation"), icon: Workflow, route: "automation", mode: "professional", ready: true },
  { label: msg("AI Centre"), icon: Sparkles, route: "ai", mode: "professional", ready: true },
  { label: msg("Delivery Intelligence"), icon: Activity, route: "delivery", mode: "professional", ready: true },
  { label: msg("Developer Centre"), icon: Code2, route: "developer", mode: "expert", ready: true },
  { label: msg("Security"), icon: ShieldCheck, route: "security", mode: "professional", ready: true },
  { label: msg("Marketplace"), icon: Store, route: "marketplace", mode: "simple", ready: true },
  { label: msg("Activity"), icon: History, route: "activity", mode: "professional", ready: true },
  { label: msg("Portability"), icon: Database, route: "portability", mode: "professional", ready: true },
  { label: msg("Safe Playground"), icon: FlaskConical, route: "playground", mode: "simple", ready: true },
  { label: msg("Billing"), icon: CreditCard, route: "billing", mode: "professional", ready: true },
  { label: msg("Super Admin"), icon: Layers, route: "admin", mode: "expert", ready: true },
  { label: msg("Help Centre"), icon: LifeBuoy, route: "help", mode: "simple", ready: true },
  { label: msg("Public website"), icon: Building2, route: "site", mode: "simple", ready: true },
  { label: msg("Settings"), icon: Settings, route: "settings", mode: "simple", ready: true },
];

export const placeholderInfo: Partial<Record<Route, { title: string; icon: LucideIcon; summary: string; guide?: string; phase: number }>> = {
  accounts: { title: "Email Accounts", icon: Mail, summary: "List, suspend, restore and bulk-create mailboxes with quotas, MFA and delegation.", guide: "create-email", phase: 3 },
  servers: { title: "Mail Servers", icon: Server, summary: "Deploy and monitor Postfix/Dovecot servers on SampMail, your VPS or your own hardware.", guide: "mail-server", phase: 3 },
  transactional: { title: "Transactional Emails", icon: Zap, summary: "Mail agents, SMTP and REST credentials, templates, webhooks and delivery events for your applications.", guide: "transactional", phase: 5 },
  campaigns: { title: "Campaigns", icon: Megaphone, summary: "Permission-based newsletters and campaigns with consent, segmentation and A/B testing.", phase: 6 },
  automation: { title: "Automation", icon: Workflow, summary: "Visual workflows: triggers, conditions and actions, with approvals and test runs.", phase: 6 },
  ai: { title: "AI Centre", icon: Bot, summary: "Private, self-hosted AI: writing help, summaries, AI employees and model management.", guide: "ai-employee", phase: 9 },
  delivery: { title: "Delivery Intelligence", icon: ChartColumn, summary: "Every message's journey, bounce reasons in plain language, and domain and IP health.", phase: 5 },
  developer: { title: "Developer Centre", icon: Code2, summary: "API keys, SMTP settings, webhooks, SDKs and OpenAPI documentation.", guide: "transactional", phase: 5 },
  messaging: { title: "SMS and WhatsApp", icon: MessageSquare, summary: "Send SMS and WhatsApp messages from your own provider accounts, paid from the communication wallet.", phase: 11 },
  marketplace: { title: "Marketplace", icon: Store, summary: "Ready-made blueprints, email designs, automations and AI apps from SampMail and other organisations.", phase: 11 },
  security: { title: "Security", icon: ShieldCheck, summary: "MFA, passkeys, SSO, sessions, audit logs, retention and quarantine.", phase: 2 },
};

export const extraIcons = { BookOpen, Building2, CreditCard, Layers };
