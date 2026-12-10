/**
 * The server creation wizard's answers turned into a recommended server: machine size, the settings the Ansible
 * playbook gets, DNS records to publish and, for new sending addresses, a warm-up plan. Pure, so it's unit tested.
 */
export type ServerKind = "shared" | "dedicated" | "customer_vps" | "private" | "on_premise" | "hybrid" | "module";
export type Purpose = "mailboxes" | "transactional" | "marketing" | "all";

export interface WizardAnswers {
  name: string; kind: ServerKind; hosting: string; region: string; purpose: Purpose;
  users: number; emailsPerDay: number; storageGb: number; domains: string[];
  security: { clamav: boolean; pop3: boolean; mtaSts: "none" | "testing" | "enforce"; dnsblChecks: boolean; backupKeepDays: number };
  hostname: string; ipv4: string; ipv6?: string | null; sshPort: number; sshUser: string;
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
  const dns: Recommendation["dns"] = [
    { type: "A", host: a.hostname, value: a.ipv4, where: "Your DNS provider" },
    { type: "PTR", host: a.ipv4, value: a.hostname, where: "Your server provider's control panel (reverse DNS)" },
  ];
  if (a.ipv6) dns.push({ type: "AAAA", host: a.hostname, value: a.ipv6, where: "Your DNS provider" }, { type: "PTR", host: a.ipv6, value: a.hostname, where: "Your server provider's control panel (reverse DNS)" });
  for (const d of a.domains) {
    if (mailboxes) dns.push({ type: "MX", host: d, value: `10 ${a.hostname}`, where: "DNS of " + d });
    if (sending) dns.push({ type: "TXT", host: d, value: `v=spf1 include:${opts.spfInclude} ~all`, where: "DNS of " + d });
  }
  const notes: string[] = [];
  if (a.kind === "shared" && a.purpose === "marketing") notes.push("Marketing mail on a shared server affects everyone's reputation on it. A dedicated server or IP pool is safer.");
  if (a.emailsPerDay > 100_000 && a.purpose === "all") notes.push("At this volume, keep mailboxes and bulk sending on separate servers or at least separate IP pools.");
  if (!a.security.clamav) notes.push("Without ClamAV, attachments aren't checked for viruses.");
  if (a.security.pop3) notes.push("POP3 downloads mail off the server; most people are better served by IMAP. It's offered on 995 with TLS only.");
  if (["customer_vps", "on_premise", "private"].includes(a.kind)) notes.push("Your provider must allow outgoing connections on port 25 and let you set reverse DNS (PTR). The wizard checks both before deploying.");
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
