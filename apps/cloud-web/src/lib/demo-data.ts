/**
 * SIMULATED DATA for the Phase 1 prototype. Nothing here comes from a real
 * mail server. Every screen that shows it carries the "Simulated data" badge.
 */

export const demoOrg = { name: "Frequent Research (demo)", user: "Kunal", role: "Organisation Admin" };

export const demoDomains = [
  {
    name: "frequentresearch.com", primary: true, health: 92,
    checks: [
      { id: "ownership", label: "Ownership", status: "pass" as const, record: { type: "TXT", host: "@", value: "sampmail-verify=7f3c9a1e2b" } },
      { id: "mx", label: "MX (receiving)", status: "pass" as const, record: { type: "MX", host: "@", value: "10 mx1.sampmail.example." } },
      { id: "spf", label: "SPF", status: "pass" as const, record: { type: "TXT", host: "@", value: "v=spf1 include:_spf.sampmail.example -all" } },
      { id: "dkim", label: "DKIM", status: "pass" as const, record: { type: "TXT", host: "sm1._domainkey", value: "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA…" } },
      { id: "dmarc", label: "DMARC", status: "warn" as const, record: { type: "TXT", host: "_dmarc", value: "v=DMARC1; p=quarantine; rua=mailto:dmarc@frequentresearch.com" } },
    ],
  },
  {
    name: "myfrequentrewards.com", primary: false, health: 58,
    checks: [
      { id: "ownership", label: "Ownership", status: "pass" as const, record: { type: "TXT", host: "@", value: "sampmail-verify=a91b22d0c4" } },
      { id: "mx", label: "MX (receiving)", status: "pass" as const, record: { type: "MX", host: "@", value: "10 mx1.sampmail.example." } },
      { id: "spf", label: "SPF", status: "fail" as const, record: { type: "TXT", host: "@", value: "v=spf1 include:_spf.sampmail.example -all" } },
      { id: "dkim", label: "DKIM", status: "pending" as const, record: { type: "TXT", host: "sm1._domainkey", value: "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA…" } },
      { id: "dmarc", label: "DMARC", status: "pending" as const, record: { type: "TXT", host: "_dmarc", value: "v=DMARC1; p=none; rua=mailto:dmarc@myfrequentrewards.com" } },
    ],
  },
];

export type CheckStatus = "pass" | "warn" | "fail" | "pending";

export const demoMail = [
  { id: "m1", from: "Ananya Iyer", addr: "ananya@samptrek.example", subject: "Project FR-2291 launched in 4 markets", preview: "Fieldwork is live in IN, SG, AE and UK. Quotas look healthy for the first 24 hours…", time: "10:42", unread: true, label: "Projects", priority: true },
  { id: "m2", from: "SampBidX", addr: "no-reply@sampbidx.example", subject: "RFP extracted: Consumer durables tracker, 12 waves", preview: "Key requirements: n=1,200 per wave, LOI 15 min, deadline 16 Dec. Draft quotation is ready…", time: "09:58", unread: true, label: "Bids", priority: true },
  { id: "m3", from: "Rahul Menon", addr: "rahul@frequentresearch.example", subject: "Re: Supplier feasibility for healthcare panel", preview: "Two suppliers confirmed feasibility. MyHealthOpinions can cover 40% of the sample…", time: "09:15", unread: false, label: "Suppliers", priority: false },
  { id: "m4", from: "Talk2Tax", addr: "billing@talk2tax.example", subject: "Invoice INV-10482 paid", preview: "Payment of ₹2,45,000 received from Acme Insights. Receipt attached…", time: "Yesterday", unread: false, label: "Finance", priority: false },
  { id: "m5", from: "SampCrew", addr: "hr@sampcrew.example", subject: "Interview scheduled: Survey Programmer", preview: "Thursday 3:00 PM with Neha K. Calendar invitation attached…", time: "Yesterday", unread: false, label: "HR", priority: false },
];

export const demoStats = {
  unread: 12, tasks: 4, mailboxes: 38, domains: 2, delivered: 98.6, campaigns: 3, automations: 7, approvals: 2,
  serverHealth: [
    { name: "mx1 · Mumbai", status: "ok" as const, load: 34 },
    { name: "mx2 · Singapore", status: "ok" as const, load: 21 },
    { name: "tx-pool-a · Mumbai", status: "warn" as const, load: 78 },
  ],
  activity: [
    { t: "10:31", text: "Mailbox sales.rahul@frequentresearch.com created", who: "Kunal" },
    { t: "09:50", text: "DKIM key rotated for frequentresearch.com", who: "System" },
    { t: "09:12", text: "AI Panel Manager drafted 14 replies for approval", who: "AI" },
    { t: "Yesterday", text: "Campaign “December panel newsletter” scheduled", who: "Meera" },
  ],
  recommendations: [
    "Finish DMARC for frequentresearch.com: move from monitoring to quarantine.",
    "myfrequentrewards.com has an SPF problem. Fix it before sending OTPs.",
    "tx-pool-a is at 78% capacity. Consider adding a second IP before the Supply360 batch.",
  ],
};
