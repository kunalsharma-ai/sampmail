/**
 * The server creation wizard's answers turned into a recommended server: machine size, the settings the Ansible
 * playbook gets, DNS records to publish and, for new sending addresses, a warm-up plan. Pure, so it's unit tested.
 */
import { spfTerm } from "../domains/dns-checker.js";

export type ServerKind = "shared" | "dedicated" | "customer_vps" | "private" | "on_premise" | "hybrid" | "module";
export type Purpose = "mailboxes" | "transactional" | "marketing" | "all";

export interface WizardAnswers {
  name: string; kind: ServerKind; hosting: string; region: string; purpose: Purpose;
  users: number; emailsPerDay: number; storageGb: number; domains: string[];
  security: { clamav: boolean; pop3: boolean; mtaSts: "none" | "testing" | "enforce"; dnsblChecks: boolean; backupKeepDays: number };
  hostname: string; ipv4: string; ipv6?: string | null; sshPort: number; sshUser: string;
  /** From the hosting provider's inputs (see providers.ts). */
  providerId?: string | null; providerInputs?: Record<string, unknown>;
  extraIpv4?: string[]; ptrHost?: string | null; mxHost?: string | null;
  provider?: { name: string; ptrHelp: string; port25: "open" | "on_request" | "blocked" | "unknown"; notes: string } | null;
}

export interface Size { cpu: number; ramGb: number; diskGb: number }
export interface Recommendation {
  minimum: Size; recommended: Size;
  ansible: { clamav_enabled: boolean; pop3_enabled: boolean; message_size_limit_mb: number; smtp_destination_concurrency_limit: number; backup_keep_days: number; ipv6_enabled: boolean };
  dns: { type: "A" | "AAAA" | "PTR" | "MX" | "TXT"; host: string; value: string; where: string }[];
  warmup: { day: number; maxPerDay: number }[] | null;
  notes: string[];
}

const ceil = Math.ceil;

export function recommend(a: WizardAnswers, opts: { spfInclude: string }): Recommendation {
  const mailboxes = a.purpose === "mailboxes" || a.purpose === "all";
  const sending = a.purpose !== "mailboxes";
  // Memory: Postfix + Dovecot + Rspamd + Redis need about 2 GB; ClamAV's signatures another 1.5 GB.
  const baseRam = 2 + (a.security.clamav ? 2 : 0);
  const minimum: Size = { cpu: 2, ramGb: baseRam, diskGb: 20 + (mailboxes ? a.storageGb : 5) };
  const recommended: Size = {
    cpu: 2 + ceil(a.users / 500) - 1 + ceil(a.emailsPerDay / 250_000) - 1 + (a.security.clamav ? 1 : 0),
    ramGb: baseRam + ceil(a.users / 250) + ceil(a.emailsPerDay / 500_000) * 2,
    // Room to grow, logs and the queue: 30% over the mail storage, plus a nightly backup kept on the server.
    diskGb: 40 + ceil((mailboxes ? a.storageGb : 10) * 1.3) + (mailboxes ? ceil(a.storageGb * 0.5) : 0),
  };
  const ptrName = a.ptrHost || a.hostname;
  const mxName = a.mxHost || a.hostname;
  const ptrWhere = a.provider?.ptrHelp ? `${a.provider.name}: ${a.provider.ptrHelp}` : "Your server provider's control panel (reverse DNS)";
  const dns: Recommendation["dns"] = [
    { type: "A", host: a.hostname, value: a.ipv4, where: "Your DNS provider" },
    { type: "PTR", host: a.ipv4, value: ptrName, where: ptrWhere },
  ];
  if (ptrName !== a.hostname) dns.push({ type: "A", host: ptrName, value: a.ipv4, where: "Your DNS provider (the reverse DNS name must point back to the address)" });
  if (mailboxes && mxName !== a.hostname && mxName !== ptrName) dns.push({ type: "A", host: mxName, value: a.ipv4, where: "Your DNS provider" });
  for (const ip of a.extraIpv4 ?? []) dns.push({ type: "PTR", host: ip, value: ptrName, where: ptrWhere });
  if (a.ipv6) dns.push({ type: "AAAA", host: a.hostname, value: a.ipv6, where: "Your DNS provider" }, { type: "PTR", host: a.ipv6, value: ptrName, where: ptrWhere });
  // An include is a shared record that its owner keeps up to date. Any other term names a fixed server, so add this one.
  // This server's own address is covered by its name, so it isn't repeated as ip4:.
  const base = spfTerm(opts.spfInclude);
  const spf = [...(base === `ip4:${a.ipv4}` ? [] : [base]), ...(!base.startsWith("include:") ? [`a:${a.hostname}`, ...(a.extraIpv4 ?? []).map((ip) => `ip4:${ip}`)] : [])].join(" ");
  for (const d of a.domains) {
    if (mailboxes) dns.push({ type: "MX", host: d, value: `10 ${mxName}`, where: "DNS of " + d });
    if (sending) dns.push({ type: "TXT", host: d, value: `v=spf1 ${spf} ~all`, where: "DNS of " + d });
  }
  const notes: string[] = [];
  if (a.kind === "shared" && a.purpose === "marketing") notes.push("Marketing mail on a shared server affects everyone's reputation on it. A dedicated server or IP pool is safer.");
  if (a.emailsPerDay > 100_000 && a.purpose === "all") notes.push("At this volume, keep mailboxes and bulk sending on separate servers or at least separate IP pools.");
  if (!a.security.clamav) notes.push("Without ClamAV, attachments aren't checked for viruses.");
  if (a.security.pop3) notes.push("POP3 downloads mail off the server; most people are better served by IMAP. It's offered on 995 with TLS only.");
  if (a.provider?.port25 === "blocked") notes.push(`${a.provider.name} blocks outgoing port 25 by default. Get it unblocked before deploying, or choose another provider.`);
  else if (a.provider?.port25 === "on_request") notes.push(`${a.provider.name} opens outgoing port 25 only on request. Ask them before deploying.`);
  if (a.provider?.notes) notes.push(a.provider.notes);
  if (ptrName !== a.hostname) notes.push(`Reverse DNS points to ${ptrName}, but the server introduces itself as ${a.hostname}. Receivers trust mail most when the two match.`);
  if ((a.extraIpv4 ?? []).length) notes.push(`${a.extraIpv4!.length} additional address${a.extraIpv4!.length === 1 ? "" : "es"}: add them to an IP pool (Mail Servers → IP pools) once the server is deployed, and warm each one up.`);
  if (["customer_vps", "on_premise", "private"].includes(a.kind) && !a.provider) notes.push("Your provider must allow outgoing connections on port 25 and let you set reverse DNS (PTR). The wizard checks both before deploying.");
  // New sending addresses build reputation slowly; doubling daily caps is the usual approach.
  const warmup = sending && a.emailsPerDay > 2_000 ? (() => {
    const plan: { day: number; maxPerDay: number }[] = [];
    let n = 1_000, day = 1;
    while (n < a.emailsPerDay && day <= 30) { plan.push({ day, maxPerDay: n }); n = Math.round(n * 1.6); day += 2; }
    plan.push({ day, maxPerDay: a.emailsPerDay });
    return plan;
  })() : null;
  return {
    minimum, recommended, dns, warmup, notes,
    ansible: {
      clamav_enabled: a.security.clamav, pop3_enabled: a.security.pop3, message_size_limit_mb: 40,
      smtp_destination_concurrency_limit: a.purpose === "marketing" ? 5 : 10, backup_keep_days: a.security.backupKeepDays, ipv6_enabled: !!a.ipv6,
    },
  };
}
