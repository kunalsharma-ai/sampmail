/**
 * Business Blueprints: ready-made starting configurations for common kinds of organisation (master spec section 24),
 * which also set the organisation's industry workspace (its Home quick actions and suggestions).
 * Each blueprint becomes an ordinary setup plan the person reviews, edits and runs step by step.
 */

export interface Blueprint {
  id: string; name: string; summary: string; colour: [string, string]; icon: string;
  mailboxes: { localPart: string; name: string; why: string }[];
  inboxes: { localPart: string; name: string; why: string }[];
  modules: { slug: string; name: string; fromLocal: string; why: string; hourly: number; daily: number }[];
  lists: { name: string; why: string }[];
  advice: { text: string; route: string }[];
  /** Industry workspace: the quick actions Home shows first, and the words this kind of organisation uses. */
  workspace: { actions: { title: string; desc: string; route: string }[]; tips: string[] };
}

const SECURITY = { text: "Require two-step sign-in (MFA) for everyone in the organisation.", route: "settings" };
const BACKUP = { text: "Download a full export once a month as a backup (Portability).", route: "portability" };

export const BLUEPRINTS: Blueprint[] = [
  {
    id: "market-research", name: "Market research company", summary: "Panel and project mail, survey invitations, OTPs for respondents, and a support desk for panellists.", colour: ["#315CF5", "#00CFE8"], icon: "ChartPie",
    mailboxes: [{ localPart: "projects", name: "Projects team", why: "Client project communication" }, { localPart: "bids", name: "Bids", why: "RFQs and proposals" }],
    inboxes: [{ localPart: "panel", name: "Panel support", why: "Answers panellists' questions together" }, { localPart: "support", name: "Client support", why: "Client queries in one queue" }],
    modules: [{ slug: "panel-otp", name: "Panel OTP", fromLocal: "verify", why: "Sign-up and login codes for respondents", hourly: 5000, daily: 50000 }, { slug: "survey-invites", name: "Survey invitations", fromLocal: "surveys", why: "Invitations and reminders from your survey platform", hourly: 10000, daily: 100000 }],
    lists: [{ name: "Panel newsletter", why: "Permission-based updates for panellists" }],
    advice: [SECURITY, { text: "Use an AI employee to draft answers for panel support from your knowledge base.", route: "ai" }, BACKUP],
    workspace: { actions: [{ title: "Send survey invitations", desc: "To a panel list or segment", route: "campaigns" }, { title: "Panel support desk", desc: "Shared inbox for panellists", route: "inbox" }, { title: "Respondent OTPs", desc: "Codes from your survey app", route: "transactional" }], tips: ["Keep incentive and survey mail on separate sending modules so one doesn't affect the other.", "Segment panels by country to send at local time."] },
  },
  {
    id: "healthcare", name: "Healthcare organisation", summary: "Appointment reminders, a patient help desk, strict access and long retention.", colour: ["#00CFA6", "#315CF5"], icon: "HeartPulse",
    mailboxes: [{ localPart: "admin", name: "Administration", why: "Hospital or clinic administration" }, { localPart: "billing", name: "Billing", why: "Patient billing" }],
    inboxes: [{ localPart: "appointments", name: "Appointments", why: "Patients book and change appointments" }, { localPart: "help", name: "Patient help desk", why: "General patient questions" }],
    modules: [{ slug: "reminders", name: "Appointment reminders", fromLocal: "reminders", why: "Reminders from your booking system", hourly: 2000, daily: 20000 }],
    lists: [],
    advice: [SECURITY, { text: "Set retention rules and use legal hold for records you must keep.", route: "security" }, { text: "Turn on body redaction for sending modules that carry patient details.", route: "transactional" }, BACKUP],
    workspace: { actions: [{ title: "Appointment reminders", desc: "Automatic mail from your booking system", route: "transactional" }, { title: "Patient help desk", desc: "Shared inbox", route: "inbox" }, { title: "Retention and legal hold", desc: "Keep records as long as required", route: "security" }], tips: ["Don't put diagnoses in email subjects.", "Use S/MIME for mail between clinics."] },
  },
  {
    id: "ecommerce", name: "E-commerce business", summary: "Order and shipping mail, abandoned-cart automation, newsletters and customer care.", colour: ["#FF7185", "#875CFF"], icon: "ShoppingCart",
    mailboxes: [{ localPart: "orders", name: "Orders", why: "Order operations" }],
    inboxes: [{ localPart: "care", name: "Customer care", why: "Order questions, returns, refunds" }],
    modules: [{ slug: "orders", name: "Order mail", fromLocal: "orders", why: "Confirmations, invoices and shipping updates", hourly: 5000, daily: 50000 }, { slug: "otp", name: "Login codes", fromLocal: "verify", why: "OTPs and password resets", hourly: 3000, daily: 30000 }],
    lists: [{ name: "Customers newsletter", why: "Offers to customers who opted in" }],
    advice: [{ text: "Build an abandoned-cart automation triggered by an event from your shop.", route: "automation" }, SECURITY, BACKUP],
    workspace: { actions: [{ title: "Order and shipping mail", desc: "From your shop's platform", route: "transactional" }, { title: "Newsletter campaign", desc: "Offers to opted-in customers", route: "campaigns" }, { title: "Abandoned-cart flow", desc: "Automation from shop events", route: "automation" }], tips: ["Order mail and promotions on separate modules protects order delivery.", "A/B test subject lines on a small part of the list first."] },
  },
  {
    id: "education", name: "Educational institution", summary: "Staff mailboxes, admissions desk, parent and student announcements.", colour: ["#E7C58B", "#315CF5"], icon: "GraduationCap",
    mailboxes: [{ localPart: "principal", name: "Principal's office", why: "Leadership" }, { localPart: "accounts", name: "Accounts", why: "Fees and payments" }],
    inboxes: [{ localPart: "admissions", name: "Admissions", why: "Enquiries from applicants and parents" }],
    modules: [{ slug: "notices", name: "Notices", fromLocal: "notices", why: "Fee reminders, results and timetable alerts", hourly: 3000, daily: 30000 }],
    lists: [{ name: "Parents", why: "Announcements to parents" }, { name: "Alumni", why: "Alumni newsletter" }],
    advice: [SECURITY, BACKUP],
    workspace: { actions: [{ title: "Admissions desk", desc: "Shared inbox", route: "inbox" }, { title: "Announcement to parents", desc: "Campaign to the Parents list", route: "campaigns" }, { title: "Staff mailboxes", desc: "Create in bulk", route: "accounts" }], tips: ["Use contact groups per class or year.", "Schedule announcements for the evening when parents read mail."] },
  },
  {
    id: "financial", name: "Financial services", summary: "Statements and alerts, strict security, compliance retention and eDiscovery.", colour: ["#10182C", "#00CFE8"], icon: "Landmark",
    mailboxes: [{ localPart: "compliance", name: "Compliance", why: "Compliance officer" }, { localPart: "operations", name: "Operations", why: "Back office" }],
    inboxes: [{ localPart: "service", name: "Customer service", why: "Account and transaction queries" }],
    modules: [{ slug: "alerts", name: "Transaction alerts", fromLocal: "alerts", why: "Statements, alerts and OTPs", hourly: 10000, daily: 100000 }],
    lists: [],
    advice: [SECURITY, { text: "Set retention rules (often 7+ years) and know how to run an eDiscovery search.", route: "security" }, { text: "Connect single sign-on so leavers lose access at once.", route: "settings" }, BACKUP],
    workspace: { actions: [{ title: "Statements and alerts", desc: "From your core system", route: "transactional" }, { title: "Retention and eDiscovery", desc: "Compliance tools", route: "security" }, { title: "Audit log", desc: "Who did what", route: "activity" }], tips: ["Enforce MTA-STS on your domains.", "Use legal hold during audits and disputes."] },
  },
  {
    id: "recruitment", name: "Recruitment agency", summary: "Recruiter mailboxes, candidate inbox, job alerts and client updates.", colour: ["#875CFF", "#00CFA6"], icon: "UsersRound",
    mailboxes: [{ localPart: "recruiter1", name: "Recruiter", why: "One per recruiter; add more" }],
    inboxes: [{ localPart: "careers", name: "Candidates", why: "CVs and applications" }, { localPart: "clients", name: "Client desk", why: "Hiring managers' requests" }],
    modules: [{ slug: "job-alerts", name: "Job alerts", fromLocal: "jobs", why: "Matching jobs from your ATS", hourly: 3000, daily: 30000 }],
    lists: [{ name: "Candidates talent pool", why: "Candidates who agreed to hear about jobs" }],
    advice: [{ text: "Let an AI employee sort applications and draft acknowledgements.", route: "ai" }, SECURITY, BACKUP],
    workspace: { actions: [{ title: "Candidate inbox", desc: "Applications in one place", route: "inbox" }, { title: "Job alert campaign", desc: "To the talent pool", route: "campaigns" }, { title: "Promises", desc: "What you told candidates you'd do", route: "inbox" }], tips: ["The Promises tab in My Email tracks what you promised candidates and clients."] },
  },
  {
    id: "marketing-agency", name: "Marketing agency", summary: "Campaigns for several clients with separate modules, templates and reporting.", colour: ["#FF7185", "#E7C58B"], icon: "Megaphone",
    mailboxes: [{ localPart: "studio", name: "Studio", why: "Creative team" }, { localPart: "accounts", name: "Client accounts", why: "Account managers" }],
    inboxes: [{ localPart: "hello", name: "New business", why: "Enquiries" }],
    modules: [{ slug: "client-a", name: "Client A campaigns", fromLocal: "news", why: "One module per client keeps reputation separate", hourly: 10000, daily: 100000 }],
    lists: [{ name: "Client A subscribers", why: "Imported with consent records" }],
    advice: [{ text: "Consider the reseller programme to bill clients under your brand.", route: "billing" }, SECURITY, BACKUP],
    workspace: { actions: [{ title: "New campaign", desc: "Pick client, list and template", route: "campaigns" }, { title: "Template Studio", desc: "Client brand templates", route: "templates" }, { title: "Delivery reports", desc: "Per client", route: "delivery" }], tips: ["Give each client its own sending module and domain.", "Warm up new client domains slowly."] },
  },
  {
    id: "saas", name: "SaaS company", summary: "Product mail via API, onboarding automation, support desk and developer settings.", colour: ["#315CF5", "#875CFF"], icon: "Code2",
    mailboxes: [{ localPart: "founders", name: "Founders", why: "Leadership" }],
    inboxes: [{ localPart: "support", name: "Support", why: "Customer support" }, { localPart: "sales", name: "Sales", why: "Trials and demos" }],
    modules: [{ slug: "product", name: "Product mail", fromLocal: "no-reply", why: "Sign-up, password reset, receipts", hourly: 10000, daily: 100000 }],
    lists: [{ name: "Product updates", why: "Release notes for users who opted in" }],
    advice: [{ text: "Create an onboarding automation from your app's sign-up event.", route: "automation" }, { text: "Add webhooks so your app hears about bounces.", route: "developer" }, SECURITY, BACKUP],
    workspace: { actions: [{ title: "API keys and webhooks", desc: "Developer Centre", route: "developer" }, { title: "Onboarding automation", desc: "From sign-up events", route: "automation" }, { title: "Support desk", desc: "Shared inbox", route: "inbox" }], tips: ["Use idempotency keys on /v1/send.", "Keep product mail and marketing on separate modules."] },
  },
  {
    id: "small-business", name: "Small business", summary: "A few mailboxes, one shared inbox and a simple newsletter.", colour: ["#00CFE8", "#00CFA6"], icon: "Store",
    mailboxes: [{ localPart: "owner", name: "Owner", why: "The owner's own mail" }],
    inboxes: [{ localPart: "info", name: "Enquiries", why: "Customer enquiries in one place" }],
    modules: [],
    lists: [{ name: "Customers", why: "Occasional news to customers who opted in" }],
    advice: [SECURITY, BACKUP],
    workspace: { actions: [{ title: "Write an email", desc: "My Email", route: "inbox" }, { title: "Enquiries inbox", desc: "Shared with your team", route: "inbox" }, { title: "Send a newsletter", desc: "To your customers", route: "campaigns" }], tips: ["Turn on an automatic reply when you're away.", "Simple mode keeps the screens short."] },
  },
  {
    id: "enterprise", name: "Large enterprise", summary: "Departments, SSO and provisioning, roles, retention and dedicated sending.", colour: ["#080C18", "#315CF5"], icon: "Building2",
    mailboxes: [{ localPart: "it", name: "IT", why: "IT department" }, { localPart: "hr", name: "HR", why: "People team" }, { localPart: "finance", name: "Finance", why: "Finance team" }],
    inboxes: [{ localPart: "helpdesk", name: "IT help desk", why: "Employee IT requests" }],
    modules: [{ slug: "systems", name: "Internal systems", fromLocal: "notifications", why: "Alerts from HR, ERP and IT systems", hourly: 10000, daily: 100000 }],
    lists: [],
    advice: [{ text: "Connect SAML or OpenID single sign-on and SCIM provisioning.", route: "settings" }, { text: "Create custom roles limited to departments.", route: "settings" }, { text: "Plan dedicated mail servers and IP pools.", route: "servers" }, SECURITY, BACKUP],
    workspace: { actions: [{ title: "Single sign-on", desc: "SAML / OpenID + SCIM", route: "settings" }, { title: "Roles and permissions", desc: "Custom roles", route: "settings" }, { title: "Mail servers", desc: "Dedicated infrastructure", route: "servers" }], tips: ["Use Activity to review changes across departments.", "Limit admins to the departments they run."] },
  },
];

export const blueprint = (id: string | null | undefined) => BLUEPRINTS.find((b) => b.id === id) ?? null;

/** Words in a request that point to a blueprint. */
export const INDUSTRY_WORDS: [RegExp, string][] = [
  [/\b(market research|panel|survey|respondent|fieldwork)/i, "market-research"],
  [/\b(hospital|clinic|patient|healthcare|health care|doctor|pharma)/i, "healthcare"],
  [/\b(e-?commerce|online (shop|store)|shopify|cart|orders?)\b/i, "ecommerce"],
  [/\b(school|college|university|students?|admissions?|education)/i, "education"],
  [/\b(bank|nbfc|insurance|fintech|financial|lending|broker)/i, "financial"],
  [/\b(recruit|staffing|hiring|candidates?|placement)/i, "recruitment"],
  [/\b(marketing agency|digital agency|agency)\b/i, "marketing-agency"],
  [/\b(saas|software company|startup|our app|product updates)/i, "saas"],
  [/\b(enterprise|departments|thousands of employees|large company|corporate)/i, "enterprise"],
  [/\b(small business|shop|boutique|restaurant|my business)\b/i, "small-business"],
];
