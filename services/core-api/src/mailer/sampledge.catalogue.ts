/**
 * The Sampledge products that send email through SampMail Core, and the starter templates each one gets
 * when it is connected. Templates are ordinary module templates afterwards: admins can edit them, and
 * "Restore" puts the catalogue version back.
 *
 * Writing rules for these templates:
 * - Plain language, one job per email, one button.
 * - Every link the reader needs is also printed in full in the text part.
 * - Health panel mail (MyHealthOpinions) never names a condition, study topic or answer: a mailbox
 *   is not a private place.
 */
import { variablesIn } from "./render.js";

export type TemplateKind = "transactional" | "otp";

export interface StarterTemplate {
  slug: string;
  kind: TemplateKind;
  /** What the email is for, shown to admins. */
  purpose: string;
  subject: string;
  heading: string;
  /** Paragraphs; {{variables}} are filled at send time. */
  body: string[];
  /** A large code block, for OTP emails. */
  code?: boolean;
  button?: { label: string; url: string };
  footnote?: string;
}

export interface SampledgeProduct {
  id: string;
  name: string;
  /** One line on what the product sends. */
  sends: string;
  /** Suggested module slug and sender address local part. */
  slug: string;
  sender: string;
  fromName: string;
  accent: string;
  hourlyLimit: number;
  dailyLimit: number;
  /** Erase message bodies once a message is finished (health data). */
  enhancedPrivacy?: boolean;
  /** Where the product's code lives, for the integration guide. */
  repository: string;
  templates: StarterTemplate[];
}

/** Every product's people sign in, so every product gets these two. */
const common = (product: string): StarterTemplate[] => [
  {
    slug: "verify-email", kind: "otp", purpose: "Confirm an email address at sign-up or sign-in with a one-time code.",
    subject: `{{code}} is your ${product} code`, heading: "Your verification code",
    body: ["Hi {{name}},", `Use this code to continue in ${product}. It works for {{minutes}} minutes.`], code: true,
    footnote: "If you didn't ask for this code, you can ignore this email. Nobody can sign in without it.",
  },
  {
    slug: "password-reset", kind: "transactional", purpose: "Let someone choose a new password.",
    subject: `Reset your ${product} password`, heading: "Choose a new password",
    body: ["Hi {{name}},", "Someone asked to reset the password for your account. The link works for {{minutes}} minutes and only once."],
    button: { label: "Choose a new password", url: "reset_url" },
    footnote: "If this wasn't you, ignore this email: your password stays the same.",
  },
];

export const SAMPLEDGE: SampledgeProduct[] = [
  {
    id: "samptrek", name: "Samptrek", sends: "Project status updates, task assignments and completion reports.",
    slug: "samptrek", sender: "projects", fromName: "Samptrek", accent: "#315CF5", hourlyLimit: 2000, dailyLimit: 20000, repository: "kunalsharma-ai/SampTrek",
    templates: [...common("Samptrek"),
      { slug: "project-status", kind: "transactional", purpose: "A project's status changed.", subject: "{{project_name}} is now {{status}}", heading: "Project update",
        body: ["Hi {{name}},", "{{project_name}} moved to {{status}}.", "{{summary}}"], button: { label: "Open the project", url: "project_url" } },
      { slug: "task-assigned", kind: "transactional", purpose: "Someone was given a task.", subject: "New task: {{task_title}}", heading: "You have a new task",
        body: ["Hi {{name}},", "{{assigned_by}} gave you “{{task_title}}” in {{project_name}}. It's due {{due_date}}."], button: { label: "View the task", url: "task_url" } },
      { slug: "project-completed", kind: "transactional", purpose: "A project finished, with its report.", subject: "{{project_name}} is complete", heading: "Project complete",
        body: ["Hi {{name}},", "{{project_name}} closed on {{completed_on}} with {{completes}} completes. The completion report is ready."], button: { label: "Read the report", url: "report_url" } },
    ],
  },
  {
    id: "sampleaudience", name: "SampleAudience", sends: "Supplier onboarding, feasibility requests and allocations.",
    slug: "sampleaudience", sender: "suppliers", fromName: "SampleAudience", accent: "#00CFE8", hourlyLimit: 2000, dailyLimit: 20000, repository: "kunalsharma-ai/SampAudience",
    templates: [...common("SampleAudience"),
      { slug: "supplier-invitation", kind: "transactional", purpose: "Invite a sample supplier to join.", subject: "{{company}} invites you to SampleAudience", heading: "Join as a supplier",
        body: ["Hi {{supplier_name}},", "{{company}} would like to work with you on sample projects. Create your supplier account to receive feasibility requests and allocations."],
        button: { label: "Create your account", url: "invite_url" }, footnote: "The invitation link works for 7 days." },
      { slug: "feasibility-request", kind: "transactional", purpose: "Ask a supplier whether they can deliver a sample.", subject: "Feasibility request: {{project_name}}", heading: "Can you deliver this sample?",
        body: ["Hi {{supplier_name}},", "Project: {{project_name}}", "Country: {{country}} · Audience: {{target_audience}} · Completes needed: {{sample_size}}", "Please reply by {{respond_by}}."],
        button: { label: "Respond", url: "respond_url" } },
      { slug: "allocation-confirmed", kind: "transactional", purpose: "Tell a supplier their quota is confirmed.", subject: "Allocation confirmed: {{project_name}}", heading: "Your allocation is confirmed",
        body: ["Hi {{supplier_name}},", "You have {{quota}} completes on {{project_name}}, starting {{start_date}}. Your entry link is ready."], button: { label: "View allocation", url: "allocation_url" } },
    ],
  },
  {
    id: "sampcode", name: "Sampcode", sends: "QA reports, testing requests and technical alerts.",
    slug: "sampcode", sender: "qa", fromName: "Sampcode", accent: "#875CFF", hourlyLimit: 1000, dailyLimit: 10000, repository: "kunalsharma-ai/SampCode",
    templates: [...common("Sampcode"),
      { slug: "test-request", kind: "transactional", purpose: "Ask someone to test a survey or script.", subject: "Please test {{survey_name}}", heading: "Testing request",
        body: ["Hi {{name}},", "{{requested_by}} asked you to test {{survey_name}} by {{due_date}}."], button: { label: "Start testing", url: "test_url" } },
      { slug: "qa-report", kind: "transactional", purpose: "A QA report is ready.", subject: "QA report: {{project_name}} ({{issues_found}} issues)", heading: "QA report ready",
        body: ["Hi {{name}},", "Testing of {{project_name}} found {{issues_found}} issues."], button: { label: "Open the report", url: "report_url" } },
      { slug: "technical-alert", kind: "transactional", purpose: "Something needs technical attention.", subject: "[{{severity}}] {{title}}", heading: "Technical alert",
        body: ["Hi {{name}},", "Severity: {{severity}}", "{{details}}"], button: { label: "View the alert", url: "alert_url" } },
    ],
  },
  {
    id: "sampbidx", name: "SampBidX", sends: "RFP notices, proposals and approved follow-ups.",
    slug: "sampbidx", sender: "bids", fromName: "SampBidX", accent: "#E7C58B", hourlyLimit: 500, dailyLimit: 5000, repository: "kunalsharma-ai/SampBidX",
    templates: [...common("SampBidX"),
      { slug: "rfp-received", kind: "transactional", purpose: "A new RFP arrived and was extracted.", subject: "New RFP from {{client}}: {{rfp_title}}", heading: "New RFP",
        body: ["Hi {{name}},", "{{client}} sent “{{rfp_title}}”. Responses are due {{due_date}}. The requirements have been extracted for you."], button: { label: "Review the RFP", url: "rfp_url" } },
      { slug: "proposal-sent", kind: "transactional", purpose: "Send a proposal to a client contact.", subject: "Proposal: {{proposal_title}}", heading: "Our proposal",
        body: ["Dear {{contact_name}},", "Thank you for the opportunity. Our proposal for {{proposal_title}} is ready for you.", "Kind regards,\n{{sender_name}}"], button: { label: "View the proposal", url: "proposal_url" } },
      { slug: "proposal-follow-up", kind: "transactional", purpose: "An approved follow-up on a proposal.", subject: "Following up: {{proposal_title}}", heading: "Following up",
        body: ["Dear {{contact_name}},", "I wanted to check whether you had any questions about our proposal for {{proposal_title}}. I'd be glad to talk it through.", "Kind regards,\n{{sender_name}}"],
        button: { label: "View the proposal", url: "proposal_url" } },
    ],
  },
  {
    id: "sampforce", name: "SampForce", sends: "CRM notifications and meeting invitations.",
    slug: "sampforce", sender: "crm", fromName: "SampForce", accent: "#00CFA6", hourlyLimit: 1000, dailyLimit: 10000, repository: "kunalsharma-ai/SampForce",
    templates: [...common("SampForce"),
      { slug: "lead-assigned", kind: "transactional", purpose: "A lead was assigned to someone.", subject: "New lead: {{lead_name}} ({{company}})", heading: "A lead is yours",
        body: ["Hi {{name}},", "{{lead_name}} from {{company}} has been assigned to you."], button: { label: "Open the lead", url: "lead_url" } },
      { slug: "meeting-invitation", kind: "transactional", purpose: "Invite someone to a meeting.", subject: "Invitation: {{title}} on {{when}}", heading: "You're invited",
        body: ["Hi {{name}},", "{{organiser}} invited you to “{{title}}”.", "When: {{when}}\nWhere: {{location}}"], button: { label: "Join or respond", url: "join_url" } },
      { slug: "meeting-reminder", kind: "transactional", purpose: "Remind someone a meeting is coming up.", subject: "Reminder: {{title}} at {{when}}", heading: "Meeting soon",
        body: ["Hi {{name}},", "“{{title}}” starts {{when}}."], button: { label: "Join", url: "join_url" } },
    ],
  },
  {
    id: "sampcrew", name: "SampCrew", sends: "Recruitment, onboarding and HR notifications.",
    slug: "sampcrew", sender: "careers", fromName: "SampCrew", accent: "#FF7185", hourlyLimit: 500, dailyLimit: 5000, repository: "kunalsharma-ai/SampCrew",
    templates: [...common("SampCrew"),
      { slug: "application-received", kind: "transactional", purpose: "Confirm a job application arrived.", subject: "We received your application for {{role}}", heading: "Thanks for applying",
        body: ["Hi {{candidate_name}},", "We've received your application for {{role}}. We'll be in touch within {{reply_days}} working days."] },
      { slug: "interview-scheduled", kind: "transactional", purpose: "Confirm an interview time.", subject: "Interview for {{role}}: {{when}}", heading: "Your interview",
        body: ["Hi {{candidate_name}},", "Your interview for {{role}} is on {{when}}.", "Where: {{location}}"], button: { label: "Interview details", url: "details_url" } },
      { slug: "offer-letter", kind: "transactional", purpose: "Share a job offer.", subject: "Your offer for {{role}}", heading: "We'd love you to join",
        body: ["Hi {{candidate_name}},", "We're happy to offer you the role of {{role}}, starting {{start_date}}. Your offer letter is ready to read and sign."],
        button: { label: "Read your offer", url: "offer_url" }, footnote: "This offer is personal to you. Please don't forward this email." },
      { slug: "onboarding-welcome", kind: "transactional", purpose: "Welcome a new joiner.", subject: "Welcome to the team, {{name}}", heading: "Welcome aboard",
        body: ["Hi {{name}},", "You start on {{start_date}}. {{manager_name}} will meet you on your first day. Your onboarding checklist is ready."], button: { label: "Start onboarding", url: "portal_url" } },
    ],
  },
  {
    id: "talk2tax", name: "Talk2Tax", sends: "Invoices, receipts and payment reminders.",
    slug: "talk2tax", sender: "billing", fromName: "Talk2Tax", accent: "#315CF5", hourlyLimit: 1000, dailyLimit: 10000, repository: "kunalsharma-ai/SampTalk2Tax",
    templates: [...common("Talk2Tax"),
      { slug: "invoice-issued", kind: "transactional", purpose: "Send a new invoice.", subject: "Invoice {{invoice_number}} for {{amount}}", heading: "New invoice",
        body: ["Dear {{client_name}},", "Invoice {{invoice_number}} for {{amount}} is ready. Payment is due by {{due_date}}."], button: { label: "View and pay", url: "invoice_url" } },
      { slug: "payment-received", kind: "transactional", purpose: "Confirm a payment with a receipt.", subject: "Payment received for invoice {{invoice_number}}", heading: "Thank you for your payment",
        body: ["Dear {{client_name}},", "We received {{amount}} on {{paid_on}} for invoice {{invoice_number}}."], button: { label: "Download receipt", url: "receipt_url" } },
      { slug: "payment-reminder", kind: "transactional", purpose: "Remind a client an invoice is overdue.", subject: "Reminder: invoice {{invoice_number}} is overdue", heading: "Payment reminder",
        body: ["Dear {{client_name}},", "Invoice {{invoice_number}} for {{amount}} was due on {{due_date}} and is {{days_overdue}} days overdue."],
        button: { label: "Pay now", url: "pay_url" }, footnote: "If you've already paid, thank you, and please ignore this reminder." },
    ],
  },
  {
    id: "sampledge-connect", name: "Sampledge Connect", sends: "Mentions and unread-message digests for internal chat.",
    slug: "sampledge-connect", sender: "connect", fromName: "Sampledge Connect", accent: "#00CFE8", hourlyLimit: 2000, dailyLimit: 20000, repository: "kunalsharma-ai/Sampledge-Connect",
    templates: [...common("Sampledge Connect"),
      { slug: "mention", kind: "transactional", purpose: "Someone was mentioned in a conversation.", subject: "{{sender_name}} mentioned you in {{channel}}", heading: "You were mentioned",
        body: ["Hi {{name}},", "{{sender_name}} in {{channel}}:", "“{{excerpt}}”"], button: { label: "Reply", url: "message_url" } },
      { slug: "unread-digest", kind: "transactional", purpose: "A summary of unread conversations.", subject: "You have {{unread_count}} unread messages", heading: "While you were away",
        body: ["Hi {{name}},", "You have {{unread_count}} unread messages across your conversations."], button: { label: "Catch up", url: "conversations_url" } },
    ],
  },
  {
    id: "madp", name: "MADP", sends: "Panellist onboarding and consent.",
    slug: "madp", sender: "panel", fromName: "MADP", accent: "#875CFF", hourlyLimit: 2000, dailyLimit: 20000, repository: "kunalsharma-ai/MADP",
    templates: [...common("MADP"),
      { slug: "panel-welcome", kind: "transactional", purpose: "Welcome a new panellist.", subject: "Welcome to the panel, {{name}}", heading: "Welcome",
        body: ["Hi {{name}},", "Thanks for joining. Complete your profile so we can send you studies that fit you."], button: { label: "Complete your profile", url: "portal_url" } },
      { slug: "consent-request", kind: "transactional", purpose: "Ask a panellist for consent to take part in a study.", subject: "Your consent for {{study_name}}", heading: "May we include you?",
        body: ["Hi {{name}},", "Before you take part in {{study_name}}, please read how your answers will be used and give your consent."], button: { label: "Read and consent", url: "consent_url" } },
      { slug: "consent-confirmed", kind: "transactional", purpose: "Confirm consent, with a way to withdraw.", subject: "Consent recorded for {{study_name}}", heading: "Thank you",
        body: ["Hi {{name}},", "Your consent for {{study_name}} is recorded. You can withdraw it at any time."], button: { label: "Withdraw consent", url: "withdraw_url" } },
    ],
  },
  {
    id: "supply360", name: "Supply360", sends: "Survey invitations, reminders and batch scheduling notices.",
    slug: "supply360", sender: "surveys", fromName: "Supply360", accent: "#00CFA6", hourlyLimit: 20000, dailyLimit: 200000, repository: "kunalsharma-ai/supply360",
    templates: [...common("Supply360"),
      { slug: "survey-invitation", kind: "transactional", purpose: "Invite a respondent to a survey.", subject: "A {{minutes}}-minute survey for you", heading: "You're invited to a survey",
        body: ["Hi {{name}},", "We have a {{minutes}}-minute survey about {{survey_topic}}. Complete it to earn {{reward}}."],
        button: { label: "Start the survey", url: "survey_url" }, footnote: "Don't want survey invitations? Unsubscribe: {{unsubscribe_url}}" },
      { slug: "survey-reminder", kind: "transactional", purpose: "Remind a respondent before a survey closes.", subject: "Reminder: your survey closes {{closes_on}}", heading: "Still time to take part",
        body: ["Hi {{name}},", "The survey about {{survey_topic}} closes {{closes_on}}."],
        button: { label: "Start the survey", url: "survey_url" }, footnote: "Don't want survey invitations? Unsubscribe: {{unsubscribe_url}}" },
      { slug: "batch-scheduled", kind: "transactional", purpose: "Tell the project team a send batch is scheduled.", subject: "Batch scheduled: {{project_name}}", heading: "Batch scheduled",
        body: ["Hi {{name}},", "{{batch_size}} invitations for {{project_name}} will go out at {{send_at}}."], button: { label: "Review the batch", url: "batch_url" } },
    ],
  },
  {
    id: "turn2opinion", name: "Turn2Opinion", sends: "Account verification and panel onboarding.",
    slug: "turn2opinion", sender: "hello", fromName: "Turn2Opinion", accent: "#FF7185", hourlyLimit: 5000, dailyLimit: 50000, repository: "kunalsharma-ai/turn2opinion",
    templates: [...common("Turn2Opinion"),
      { slug: "panel-welcome", kind: "transactional", purpose: "Welcome a new member.", subject: "Welcome to Turn2Opinion, {{name}}", heading: "Welcome",
        body: ["Hi {{name}},", "Your account is ready. Fill in your profile to start receiving paid surveys."], button: { label: "Fill in your profile", url: "profile_url" } },
      { slug: "profile-reminder", kind: "transactional", purpose: "Nudge a member to finish their profile.", subject: "Finish your profile to get more surveys", heading: "Your profile is {{percent}}% done",
        body: ["Hi {{name}},", "Members with a complete profile are invited to more surveys."], button: { label: "Finish your profile", url: "profile_url" } },
    ],
  },
  {
    id: "myfrequentrewards", name: "MyFrequentRewards", sends: "Verification codes, reward credits and redemptions.",
    slug: "myfrequentrewards", sender: "verify", fromName: "My Frequent Rewards", accent: "#E7C58B", hourlyLimit: 5000, dailyLimit: 50000, repository: "kunalsharma-ai/MFR",
    templates: [...common("My Frequent Rewards"),
      { slug: "reward-credited", kind: "transactional", purpose: "Points were added to a member's account.", subject: "{{points}} points added to your account", heading: "Points added",
        body: ["Hi {{name}},", "You earned {{points}} points for {{reason}}. Your balance is now {{balance}} points."], button: { label: "See your rewards", url: "rewards_url" } },
      { slug: "redemption-requested", kind: "transactional", purpose: "Confirm a redemption request.", subject: "We're processing your {{reward_name}}", heading: "Redemption received",
        body: ["Hi {{name}},", "We've received your request for {{reward_name}} ({{points}} points). Reference: {{reference}}."] },
      { slug: "redemption-completed", kind: "transactional", purpose: "A redemption was delivered.", subject: "Your {{reward_name}} is on its way", heading: "Redemption complete",
        body: ["Hi {{name}},", "Your {{reward_name}} has been sent. Reference: {{reference}}.", "{{delivery_details}}"] },
    ],
  },
  {
    id: "myhealthopinions", name: "MyHealthOpinions", sends: "Healthcare panel mail, with message bodies erased after sending.",
    slug: "myhealthopinions", sender: "panel", fromName: "MyHealthOpinions", accent: "#00CFA6", hourlyLimit: 2000, dailyLimit: 20000, enhancedPrivacy: true, repository: "kunalsharma-ai/MHO",
    templates: [...common("MyHealthOpinions"),
      // No topic, condition or study name: the subject and preview are visible to anyone who sees the inbox.
      { slug: "study-invitation", kind: "transactional", purpose: "Invite a panellist to a study, without naming its topic.", subject: "A new study is available for you", heading: "A new study is available",
        body: ["Hi {{name}},", "A study that matches your profile is open. It takes about {{minutes}} minutes and you'll receive {{reward}}.", "You'll see what it's about after signing in."],
        button: { label: "Sign in to see it", url: "study_url" }, footnote: "Don't want study invitations? Unsubscribe: {{unsubscribe_url}}" },
      { slug: "reward-credited", kind: "transactional", purpose: "A reward was added after a study.", subject: "Your reward has been added", heading: "Reward added",
        body: ["Hi {{name}},", "{{reward}} has been added to your account. Thank you for taking part."], button: { label: "See your rewards", url: "rewards_url" } },
    ],
  },
];

export const productById = (id: string) => SAMPLEDGE.find((p) => p.id === id);

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** Escapes the catalogue's own text but keeps {{placeholders}} intact (they're escaped when filled). */
const html = (s: string) => esc(s).replace(/\n/g, "<br>");

/** Renders a starter template to the subject/html/text a module template stores. */
export function buildTemplate(p: SampledgeProduct, t: StarterTemplate): { kind: TemplateKind; subject: string; html: string; text: string } {
  const paras = t.body.map((b) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#1d2433">${html(b)}</p>`).join("");
  const code = t.code ? `<p style="margin:6px 0 18px;font:700 30px/1.2 ui-monospace,Menlo,Consolas,monospace;letter-spacing:6px;color:#080C18">{{code}}</p>` : "";
  const button = t.button
    ? `<p style="margin:8px 0 18px"><a href="{{${t.button.url}}}" style="display:inline-block;background:${p.accent};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:10px">${html(t.button.label)}</a></p>`
      + `<p style="margin:0 0 14px;font-size:12px;color:#5b6478;word-break:break-all">Or open: {{${t.button.url}}}</p>`
    : "";
  const foot = t.footnote ? `<p style="margin:18px 0 0;font-size:12px;color:#5b6478">${html(t.footnote)}</p>` : "";
  const body = `<!doctype html><html><body style="margin:0;padding:0;background:#f3f5fa">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5fa"><tr><td align="center" style="padding:24px 12px">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;border-top:4px solid ${p.accent}">`
    + `<tr><td style="padding:24px 28px;font-family:Segoe UI,Helvetica,Arial,sans-serif">`
    + `<p style="margin:0 0 6px;font-size:13px;font-weight:700;color:${p.accent}">${esc(p.name)}</p>`
    + `<h1 style="margin:0 0 16px;font-size:22px;color:#080C18">${html(t.heading)}</h1>${paras}${code}${button}${foot}`
    + `</td></tr></table></td></tr></table></body></html>`;
  const text = [p.name, "", t.heading, "", ...t.body.flatMap((b) => [b, ""]),
    ...(t.code ? ["{{code}}", ""] : []), ...(t.button ? [`${t.button.label}: {{${t.button.url}}}`, ""] : []), ...(t.footnote ? [t.footnote] : [])].join("\n").trim() + "\n";
  return { kind: t.kind, subject: t.subject, html: body, text };
}

/** The variables a starter template needs, for the integration guide. */
export const starterVariables = (p: SampledgeProduct, t: StarterTemplate) => { const b = buildTemplate(p, t); return variablesIn(b.subject, b.html, b.text); };
