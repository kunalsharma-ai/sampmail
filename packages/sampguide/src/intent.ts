/**
 * Natural-language intent search (master prompt, section 10):
 * "I want to create a new email address" should surface the right action
 * without the user knowing the term "mailbox provisioning".
 *
 * Deterministic keyword + synonym scoring. It runs entirely in the browser and is
 * not AI; SampAI Search replaces the ranking with local embeddings in Phase 9.
 */

export interface IntentAction {
  id: string;
  label: string;
  description: string;
  /** Hash route to open. */
  route: string;
  /** Phrases a non-technical user might type. */
  phrases: string[];
  /** Minimum interface mode in which the action is offered. */
  mode: "simple" | "professional" | "expert";
}

export const intentActions: IntentAction[] = [
  { id: "create-email", label: "Create an email address", description: "New mailbox for a person or department", route: "create-email", mode: "simple",
    phrases: ["create email", "new email address", "make email", "add employee email", "new mailbox", "email account", "mailbox provisioning", "add user"] },
  { id: "compose", label: "Write an email", description: "Open the composer", route: "inbox", mode: "simple",
    phrases: ["write email", "send email", "compose", "new message", "reply"] },
  { id: "inbox", label: "Check my inbox", description: "Read your email", route: "inbox", mode: "simple",
    phrases: ["inbox", "read email", "check mail", "my messages", "unread"] },
  { id: "add-domain", label: "Connect my domain", description: "Add and verify a domain you own", route: "domains", mode: "simple",
    phrases: ["add domain", "connect domain", "verify domain", "my website domain", "dns", "mx record", "domain verification failing"] },
  { id: "dkim", label: "Set up DKIM, SPF and DMARC", description: "Email authentication records", route: "domains", mode: "professional",
    phrases: ["dkim", "spf", "dmarc", "authentication", "emails going to spam", "not delivered", "spam folder"] },
  { id: "transactional", label: "Send automatic emails from my website", description: "OTP, password reset and notifications", route: "transactional", mode: "simple",
    phrases: ["otp", "send otp from website", "transactional", "password reset email", "connect my website", "automatic emails", "api", "smtp credentials", "notification email"] },
  { id: "campaign", label: "Send emails to many people", description: "Newsletters and campaigns", route: "campaigns", mode: "simple",
    phrases: ["campaign", "newsletter", "bulk email", "mass email", "send to multiple people", "marketing"] },
  { id: "ai-employee", label: "Create an AI assistant", description: "AI employee for a mailbox", route: "ai", mode: "simple",
    phrases: ["ai assistant", "ai employee", "agent", "automatic replies with ai", "bot"] },
  { id: "delivery", label: "Check if an email was delivered", description: "Trace a message and see why it failed", route: "delivery", mode: "simple",
    phrases: ["delivered", "not delivered", "did my email arrive", "bounce", "bounced", "email not received", "didn't get the email", "trace message", "otp not received", "not received", "never arrived", "did not get"] },
  { id: "server", label: "Create a mail server", description: "Dedicated or self-hosted server", route: "servers", mode: "expert",
    phrases: ["mail server", "dedicated server", "deploy server", "vps", "postfix", "own server"] },
  { id: "storage", label: "Increase mailbox storage", description: "Quota and storage add-ons", route: "settings", mode: "simple",
    phrases: ["storage", "quota", "mailbox full", "increase storage", "more space"] },
  { id: "password", label: "Change my mailbox password", description: "Security settings", route: "settings", mode: "simple",
    phrases: ["password", "change password", "reset password", "mfa", "two factor", "security"] },
  { id: "security", label: "Open the security centre", description: "MFA, passkeys, SSO, sessions, audit log", route: "security", mode: "professional",
    phrases: ["security centre", "passkey", "sso", "single sign on", "sessions", "signed in devices", "audit log", "quarantine", "retention", "legal hold"] },
  { id: "billing", label: "Billing and invoices", description: "Plan, usage, GST invoices, reseller", route: "billing", mode: "professional",
    phrases: ["billing", "invoice", "gst", "plan", "upgrade", "payment", "reseller", "white label", "pricing"] },
  { id: "modules", label: "Module mailer", description: "Sampledge module sending (Core)", route: "admin", mode: "expert",
    phrases: ["module mailer", "samptrek", "supply360", "myfrequentrewards", "turn2opinion", "sampledge", "super admin", "platform health"] },
  { id: "theme", label: "Change the look", description: "Themes, font size and motion", route: "settings", mode: "simple",
    phrases: ["theme", "dark mode", "light mode", "font size", "appearance", "reduce motion", "high contrast"] },
  { id: "help", label: "Get help", description: "Guides, tours and troubleshooting", route: "help", mode: "simple",
    phrases: ["help", "how do i", "tutorial", "guide", "what is smtp", "support", "troubleshoot", "why are my emails not being delivered"] },
];

const STOP = new Set(["i", "want", "to", "a", "an", "the", "my", "me", "for", "how", "do", "can", "please", "new", "of", "on", "in", "is", "and"]);

const tokens = (s: string): string[] =>
  s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t && !STOP.has(t));

/** Light stemming so "emails", "creating" and "created" match their roots. */
const stem = (t: string): string => t.replace(/(ing|ed|es|s)$/, "") || t;

export interface IntentMatch { action: IntentAction; score: number }

export function searchIntents(query: string, limit = 6): IntentMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const qTokens = tokens(q).map(stem);
  const results: IntentMatch[] = [];
  for (const action of intentActions) {
    let score = 0;
    const hay = [action.label, action.description, ...action.phrases];
    for (const phrase of hay) {
      const p = phrase.toLowerCase();
      if (q.includes(p)) score += 6 + p.length / 10; // whole phrase present
      const pTokens = tokens(p).map(stem);
      if (pTokens.length === 0) continue;
      const hit = pTokens.filter((t) => qTokens.some((qt) => qt === t || (qt.length > 3 && t.startsWith(qt)))).length;
      score += (hit / pTokens.length) * 3 * (hit > 0 ? 1 : 0);
    }
    if (score > 1.5) results.push({ action, score });
  }
  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}
