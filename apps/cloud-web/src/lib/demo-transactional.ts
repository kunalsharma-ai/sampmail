/** SIMULATED transactional data for the Phase 1 prototype. */

export interface MailAgent {
  id: string; name: string; app: string; sender: string; mode: "test" | "production";
  sent24h: number; accepted: number; bounced: number; p95ms: number; status: "healthy" | "attention" | "paused"; queue: string;
}

export const demoAgents: MailAgent[] = [
  { id: "ag_mfr_otp", name: "MFR OTP", app: "MyFrequentRewards", sender: "verify@myfrequentrewards.com", mode: "production", sent24h: 18420, accepted: 99.4, bounced: 0.4, p95ms: 1800, status: "healthy", queue: "otp-priority" },
  { id: "ag_t2o_acct", name: "Turn2Opinion accounts", app: "Turn2Opinion", sender: "accounts@turn2opinion.com", mode: "production", sent24h: 6210, accepted: 98.9, bounced: 0.8, p95ms: 2400, status: "healthy", queue: "transactional" },
  { id: "ag_s360_inv", name: "Supply360 invitations", app: "Supply360", sender: "surveys@supply360.example", mode: "production", sent24h: 42900, accepted: 96.1, bounced: 2.7, p95ms: 9200, status: "attention", queue: "survey-batch" },
  { id: "ag_t2t_bill", name: "Talk2Tax billing", app: "Talk2Tax", sender: "billing@talk2tax.example", mode: "production", sent24h: 380, accepted: 99.7, bounced: 0.3, p95ms: 2100, status: "healthy", queue: "transactional" },
  { id: "ag_crew_test", name: "SampCrew interviews", app: "SampCrew", sender: "hr@sampcrew.example", mode: "test", sent24h: 42, accepted: 100, bounced: 0, p95ms: 1500, status: "healthy", queue: "sandbox" },
];

/** Hourly volume, last 24 hours (accepted, deferred, bounced). */
export const demoHourly = Array.from({ length: 24 }, (_, h) => {
  const base = 1600 + Math.round(1400 * Math.sin(((h - 6) / 24) * Math.PI * 2) ** 2) + (h === 18 ? 2600 : 0);
  return { h, accepted: base, deferred: Math.round(base * (h === 18 ? 0.06 : 0.012)), bounced: Math.round(base * 0.009) };
});

export const demoEvents = [
  { t: "17:52:14", id: "msg_8f2a91", to: "a•••@gmail.com", agent: "MFR OTP", event: "delivered", detail: "250 2.0.0 OK — accepted by gmail-smtp-in.l.google.com in 1.2s" },
  { t: "17:52:11", id: "msg_8f2a90", to: "r•••@yahoo.com", agent: "Supply360 invitations", event: "deferred", detail: "421 4.7.0 Temporarily deferred — retry 1 of 8 in 5 min" },
  { t: "17:52:09", id: "msg_8f2a8e", to: "k•••@outlook.com", agent: "Turn2Opinion accounts", event: "delivered", detail: "250 2.6.0 Queued mail for delivery" },
  { t: "17:51:58", id: "msg_8f2a8a", to: "n•••@company.in", agent: "Supply360 invitations", event: "bounced", detail: "550 5.1.1 User unknown — added to suppression list" },
  { t: "17:51:40", id: "msg_8f2a85", to: "p•••@gmail.com", agent: "MFR OTP", event: "expired", detail: "OTP expired before delivery (TTL 5 min) — not sent, app notified by webhook" },
  { t: "17:51:22", id: "msg_8f2a80", to: "s•••@rediffmail.com", agent: "Talk2Tax billing", event: "delivered", detail: "250 OK" },
];

export const eventTone: Record<string, string> = { delivered: "tone-ok", deferred: "tone-warn", bounced: "tone-danger", expired: "tone-info" };
