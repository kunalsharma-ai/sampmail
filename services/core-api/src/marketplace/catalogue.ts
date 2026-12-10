import { APP_TEMPLATES } from "../ai/studio.js";
import { BLUEPRINTS } from "../workspace/blueprints.js";

/**
 * SampMail's own marketplace catalogue. Each item installs as a real object in the organisation: a Template Studio
 * design, an automation (paused, so nothing sends until someone switches it on), an AI Studio app, or a Magic Setup
 * plan from a Business Blueprint. A unit test checks every payload against the same rules the editors use.
 */
export type Kind = "design" | "automation" | "ai_app" | "blueprint";
export interface CatalogueItem { id: string; kind: Kind; title: string; summary: string; category: string; payload: Record<string, unknown> }

const FOOT = "You get this because you signed up at {{company}}.";
const doc = (subject: string, preheader: string, blocks: Record<string, unknown>[]) => ({ subject, preheader, blocks: blocks.map((b, i) => ({ id: `b${i + 1}`, ...b })) });

const DESIGNS: CatalogueItem[] = [
  { id: "design:welcome", kind: "design", title: "Welcome email", category: "Onboarding", summary: "A warm first email with one clear next step.",
    payload: { kind: "marketing", sample: { first_name: "Priya", company: "Acme", cta_url: "https://example.com/start" }, doc: doc("Welcome to {{company}}, {{first_name}}", "Here's how to get started", [
      { type: "header", brand: "{{company}}", color: "#315CF5" }, { type: "heading", text: "Welcome, {{first_name}}!" },
      { type: "text", text: "We're glad you're here. Most people start by setting up their profile; it takes two minutes." },
      { type: "button", label: "Get started", url: "{{cta_url}}", color: "#315CF5" }, { type: "divider" }, { type: "footer", text: FOOT, unsubscribe: true }]) } },
  { id: "design:newsletter", kind: "design", title: "Monthly newsletter", category: "Newsletters", summary: "Headline story, two short updates and a call to action.",
    payload: { kind: "marketing", sample: { company: "Acme", month: "December", story_url: "https://example.com/news" }, doc: doc("{{company}} in {{month}}", "What's new this month", [
      { type: "header", brand: "{{company}}", color: "#875CFF" }, { type: "heading", text: "What's new in {{month}}" },
      { type: "text", text: "Our biggest story this month, in two or three sentences that make people want to read more." },
      { type: "button", label: "Read the story", url: "{{story_url}}", color: "#875CFF" },
      { type: "divider" }, { type: "text", text: "Also this month: a short update, and another one with a link." }, { type: "footer", text: FOOT, unsubscribe: true }]) } },
  { id: "design:order-confirmation", kind: "design", title: "Order confirmation", category: "Transactional", summary: "Confirms an order with its number, total and a link to track it.",
    payload: { kind: "transactional", sample: { company: "Acme", order: "1042", total: "₹2,499", track_url: "https://example.com/orders/1042" }, doc: doc("Order {{order}} confirmed", "Thanks for your order", [
      { type: "header", brand: "{{company}}", color: "#00CFA6" }, { type: "heading", text: "Thanks, your order is confirmed" },
      { type: "invoice", number: "{{order}}", amount: "{{total}}", due: "Paid" },
      { type: "button", label: "Track your order", url: "{{track_url}}", color: "#00CFA6" }, { type: "footer", text: "Questions? Reply to this email.", unsubscribe: false }]) } },
  { id: "design:otp", kind: "design", title: "Sign-in code", category: "Transactional", summary: "A one-time code with how long it lasts, and what to do if it wasn't them.",
    payload: { kind: "transactional", sample: { company: "Acme", code: "482193" }, doc: doc("Your {{company}} code is {{code}}", "It expires in 10 minutes", [
      { type: "header", brand: "{{company}}", color: "#315CF5" }, { type: "heading", text: "Your sign-in code" }, { type: "otp", code: "{{code}}", minutes: 10 },
      { type: "text", text: "If you didn't ask for this code, you can ignore this email. Someone may have typed your address by mistake." },
      { type: "footer", text: "Sent because someone asked to sign in with this address.", unsubscribe: false }]) } },
  { id: "design:survey-invite", kind: "design", title: "Survey invitation", category: "Market research", summary: "Invites a panellist to a survey with its length and reward.",
    payload: { kind: "marketing", sample: { first_name: "Priya", company: "Acme Panel", survey_url: "https://example.com/s/123" }, doc: doc("{{first_name}}, a new survey for you", "About 10 minutes, with a reward", [
      { type: "header", brand: "{{company}}", color: "#00CFE8" }, { type: "heading", text: "Hi {{first_name}}, we'd value your opinion" },
      { type: "survey", title: "Shopping habits 2027", minutes: 10, reward: "100 points", url: "{{survey_url}}" }, { type: "footer", text: FOOT, unsubscribe: true }]) } },
  { id: "design:payment-reminder", kind: "design", title: "Payment reminder", category: "Transactional", summary: "A polite reminder for an unpaid invoice.",
    payload: { kind: "transactional", sample: { company: "Acme", invoice: "INV-2041", amount: "₹12,000", due: "15 January", pay_url: "https://example.com/pay" }, doc: doc("Invoice {{invoice}} is due on {{due}}", "A friendly reminder", [
      { type: "header", brand: "{{company}}", color: "#E7C58B" }, { type: "heading", text: "A friendly reminder" }, { type: "invoice", number: "{{invoice}}", amount: "{{amount}}", due: "{{due}}" },
      { type: "button", label: "Pay now", url: "{{pay_url}}", color: "#315CF5" }, { type: "footer", text: "Already paid? Thank you, and please ignore this email.", unsubscribe: false }]) } },
];

const html = (heading: string, body: string, cta?: string) => `<h1>${heading}</h1><p>${body}</p>${cta ? `<p><a href="${cta}">${cta}</a></p>` : ""}`;
const AUTOMATIONS: CatalogueItem[] = [
  { id: "automation:welcome-series", kind: "automation", title: "Welcome series", category: "Onboarding", summary: "Three emails over a week for everyone who joins a list.",
    payload: { trigger: "list_joined", steps: [
      { type: "email", subject: "Welcome, {{first_name}}", html: html("Welcome, {{first_name}}", "Thanks for joining. Here's what to expect from us.") },
      { type: "wait", amount: 2, unit: "days" },
      { type: "email", subject: "Getting the most out of it", html: html("Three tips to get started", "The three things people find most useful in their first week.") },
      { type: "wait", amount: 5, unit: "days" },
      { type: "condition", check: "opened", yes: "next", no: "end" },
      { type: "email", subject: "How is it going, {{first_name}}?", html: html("How is it going?", "Reply to this email and tell us; a person reads every answer.") }] } },
  { id: "automation:abandoned-cart", kind: "automation", title: "Abandoned cart", category: "Ecommerce", summary: "Reminds a shopper an hour after they leave, then once more a day later if they haven't clicked.",
    payload: { trigger: "event", event: "cart.abandoned", steps: [
      { type: "wait", amount: 1, unit: "hours" },
      { type: "email", subject: "You left something behind", html: html("Still thinking it over?", "Your cart is saved. It's ready when you are.", "{{cart_url}}") },
      { type: "wait", amount: 1, unit: "days" },
      { type: "condition", check: "clicked", yes: "end", no: "next" },
      { type: "email", subject: "Your cart is about to expire", html: html("Last reminder", "We'll keep your cart for one more day.", "{{cart_url}}") }] } },
  { id: "automation:survey-reminder", kind: "automation", title: "Survey reminder", category: "Market research", summary: "Invites a panellist, then reminds them after three days if they haven't started.",
    payload: { trigger: "event", event: "survey.invited", steps: [
      { type: "email", subject: "A new survey for you, {{first_name}}", html: html("A new survey for you", "It takes about {{minutes}} minutes.", "{{survey_url}}") },
      { type: "wait", amount: 3, unit: "days" },
      { type: "condition", check: "clicked", yes: "end", no: "next" },
      { type: "email", subject: "Reminder: your survey closes soon", html: html("There's still time", "Your survey closes soon.", "{{survey_url}}") }] } },
  { id: "automation:win-back", kind: "automation", title: "Win back inactive customers", category: "Retention", summary: "A friendly check-in, then an offer a week later to people who went quiet.",
    payload: { trigger: "event", event: "customer.inactive", steps: [
      { type: "email", subject: "We miss you, {{first_name}}", html: html("It's been a while", "Here's what changed since your last visit.") },
      { type: "wait", amount: 7, unit: "days" },
      { type: "condition", check: "opened", yes: "end", no: "next" },
      { type: "email", subject: "Something to welcome you back", html: html("A little something", "Use code WELCOME10 on your next order.") },
      { type: "set_field", field: "winback_sent", value: "yes" }] } },
];

const AI_APPS: CatalogueItem[] = APP_TEMPLATES.map(({ id, ...app }) => ({ id: `ai_app:${id}`, kind: "ai_app" as const, title: app.name, summary: app.description, category: "AI apps", payload: app as unknown as Record<string, unknown> }));
const BLUEPRINT_ITEMS: CatalogueItem[] = BLUEPRINTS.map((b) => ({ id: `blueprint:${b.id}`, kind: "blueprint" as const, title: b.name, summary: b.summary, category: "Business Blueprints",
  payload: { blueprint: b.id, mailboxes: b.mailboxes.length, inboxes: b.inboxes.length, modules: b.modules.length, lists: b.lists.length } }));

export const CATALOGUE: CatalogueItem[] = [...BLUEPRINT_ITEMS, ...DESIGNS, ...AUTOMATIONS, ...AI_APPS];
