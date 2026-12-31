import { isIP } from "node:net";
import { EMPTY, evaluateSpf, hostAddresses, SpfLookupError, SpfRecordError } from "./spf.js";
/**
 * Live DNS checks for a customer domain. Pure logic over a small resolver interface,
 * so it is tested with a fake resolver and runs against real DNS in production.
 */

export interface DnsResolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
  /** Used by the mail server checks (A/AAAA records, reverse DNS, blocklists). */
  resolve4?(name: string): Promise<string[]>;
  resolve6?(name: string): Promise<string[]>;
  reverse?(ip: string): Promise<string[]>;
}

export type CheckStatus = "pass" | "warn" | "fail";
export interface CheckResult { id: "ownership" | "spf" | "dkim" | "dmarc" | "mx" | "mta_sts" | "tls_rpt"; status: CheckStatus; message: string; found: string[]; fix?: string; /** A ready-to-paste record that replaces the found one (SPF: the existing record with SampMail added). */ suggested?: string }
export interface DnsRecord { purpose: CheckResult["id"]; type: "TXT" | "MX" | "CNAME"; host: string; value: string; priority?: number }

export interface DomainDnsSpec {
  domain: string;
  verificationToken: string;
  dkimSelector: string;
  dkimPublicKey: string;
  /** A domain to include ("_spf.example.com"), or a whole SPF term ("a:mail.example.com", "ip4:192.0.2.1"). */
  spfInclude: string;
  /** The term to suggest in new records, when it differs from spfInclude (a host name for an IP address: see namedSpfTerm). */
  spfSuggest?: string;
  mxHosts: string[];
  /** Mailbox for DMARC reports. Null: the record asks for none (rua is optional). */
  dmarcReportTo: string | null;
  /** MTA-STS for mail to this domain: the policy id and the host serving the policy (unset: not offered). */
  mtaSts?: { id: string; host: string } | null;
  /** TLS-RPT report address (unset: not offered). */
  tlsRptRua?: string | null;
}

/**
 * The SPF term that allows SampMail to send: an IPv4/IPv6 address (optionally /prefix) becomes ip4:/ip6:, a value that
 * is already a term ("a:host", "ip4:…") is kept, and anything else is a domain to include.
 */
export function spfTerm(spfInclude: string): string {
  const v = spfInclude.trim();
  const [addr, prefix] = v.split("/");
  const kind = isIP(addr);
  if (kind && (prefix === undefined || /^\d{1,3}$/.test(prefix))) return `ip${kind}:${v}`;
  return v.includes(":") ? v : `include:${v}`;
}

/** One SPF term, without a "+" qualifier (it's the default), lower case: for comparing terms. */
const bareTerm = (t: string) => t.toLowerCase().replace(/^\+/, "");

/** The existing SPF record with `term` added before its final all (or redirect=), keeping everything else. */
export function mergeSpf(existing: string, term: string): string {
  const parts = existing.trim().split(/\s+/);
  if (parts.slice(1).some((t) => bareTerm(t) === term.toLowerCase())) return parts.join(" ");
  const at = parts.findIndex((t, i) => i > 0 && (/^[+~?-]?all$/i.test(t) || /^redirect=/i.test(t)));
  if (at === -1) return [...parts, term, "~all"].join(" ");
  return [...parts.slice(0, at), term, ...parts.slice(at)].join(" ");
}

const singleIp = (term: string) => /^ip[46]:([^/]+)$/i.exec(term)?.[1] ?? null;
/**
 * What to add next to "a mx" in a suggested record. A bare address is never suggested: "a" and "mx" follow the domain's
 * own records, so they stay right when an address changes. Null: point the A or MX record at the server instead.
 */
const suggestTerm = (s: DomainDnsSpec): string | null => {
  const term = (s.spfSuggest ?? spfTerm(s.spfInclude)).toLowerCase();
  return singleIp(term) ? null : term;
};

/**
 * A first SPF record for a domain. "a" is always there: a website or app on the domain's own web server often sends
 * mail itself, and leaving it out would get that mail rejected. "mx" covers the domain's mail server.
 */
export const newSpf = (...terms: (string | null)[]) => ["v=spf1 a mx", ...terms.filter(Boolean), "~all"].join(" ");

/**
 * When SampMail sends from a bare IP address, the mail host that has exactly that address, as "a:host": records then
 * needn't spell out the address, and keep working if it changes. Null when no mail host matches.
 */
export async function namedSpfTerm(r: DnsResolver, spfInclude: string, mxHosts: string[]): Promise<string | null> {
  const ip = singleIp(spfTerm(spfInclude));
  if (!ip) return null;
  for (const host of mxHosts) {
    const found: string[] = (await hostAddresses(r, host).catch((): string[] => [])).filter((a) => isIP(a) === isIP(ip));
    if (found.length === 1 && found[0] === ip) return `a:${host.toLowerCase()}`;
  }
  return null;
}

/** The addresses SampMail sends from. Empty when they can't be listed: an include or a range has to be named as it is. */
async function sendingAddresses(r: DnsResolver, term: string): Promise<string[]> {
  const ip = singleIp(term);
  if (ip) return [ip];
  const host = /^a:([^/%]+)$/.exec(term)?.[1];
  return host ? hostAddresses(r, host) : [];
}

const dmarcRua = (to: string | null) => (to ? `; rua=mailto:${to}` : "");

/**
 * Receivers send DMARC reports to another domain only if that domain allows it (RFC 7489 §7.1). The record it must
 * publish, or null when the mailbox is on the reported domain itself, a subdomain or a parent.
 */
export function dmarcReportPermission(domain: string, reportTo: string | null): { type: "TXT"; host: string; value: string } | null {
  const at = reportTo?.split("@").at(-1)?.toLowerCase(), d = domain.toLowerCase();
  if (!at || at === d || at.endsWith(`.${d}`) || d.endsWith(`.${at}`)) return null;
  return { type: "TXT", host: `${d}._report._dmarc.${at}`, value: "v=DMARC1" };
}

async function txt(r: DnsResolver, name: string): Promise<string[] | "error"> {
  try {
    return (await r.resolveTxt(name)).map((chunks) => chunks.join(""));
  } catch (e) {
    return EMPTY.has((e as NodeJS.ErrnoException).code ?? "") ? [] : "error";
  }
}

const lookupFailed = (id: CheckResult["id"], name: string): CheckResult => ({
  id, status: "warn", found: [], message: `Couldn't look up ${name} right now (DNS timeout or server error). This is usually temporary; check again in a few minutes.`,
});

export function recordsFor(s: DomainDnsSpec): DnsRecord[] {
  return [
    { purpose: "ownership", type: "TXT", host: `_sampmail.${s.domain}`, value: `sampmail-verification=${s.verificationToken}` },
    { purpose: "spf", type: "TXT", host: s.domain, value: newSpf(suggestTerm(s)) },
    { purpose: "dkim", type: "TXT", host: `${s.dkimSelector}._domainkey.${s.domain}`, value: `v=DKIM1; k=rsa; p=${s.dkimPublicKey}` },
    { purpose: "dmarc", type: "TXT", host: `_dmarc.${s.domain}`, value: `v=DMARC1; p=quarantine${dmarcRua(s.dmarcReportTo)}; adkim=r; aspf=r` },
    ...s.mxHosts.map((h, i) => ({ purpose: "mx" as const, type: "MX" as const, host: s.domain, value: h, priority: 10 * (i + 1) })),
    ...(s.mtaSts ? [
      { purpose: "mta_sts" as const, type: "TXT" as const, host: `_mta-sts.${s.domain}`, value: `v=STSv1; id=${s.mtaSts.id}` },
      { purpose: "mta_sts" as const, type: "CNAME" as const, host: `mta-sts.${s.domain}`, value: s.mtaSts.host },
    ] : []),
    ...(s.tlsRptRua ? [{ purpose: "tls_rpt" as const, type: "TXT" as const, host: `_smtp._tls.${s.domain}`, value: `v=TLSRPTv1; rua=${s.tlsRptRua}` }] : []),
  ];
}

export async function checkOwnership(r: DnsResolver, s: DomainDnsSpec): Promise<CheckResult> {
  const name = `_sampmail.${s.domain}`;
  const rec = await txt(r, name);
  if (rec === "error") return lookupFailed("ownership", name);
  const want = `sampmail-verification=${s.verificationToken}`;
  if (rec.includes(want)) return { id: "ownership", status: "pass", found: rec, message: "You've proved you own this domain." };
  return { id: "ownership", status: "fail", found: rec, message: rec.length ? "A verification record exists but the code doesn't match." : "The verification record isn't there yet.", fix: `Add a TXT record at ${name} with the value ${want}. DNS changes can take up to an hour to appear.` };
}

/** What the domain's A and MX records point to now, in plain words. */
async function pointsTo(r: DnsResolver, domain: string): Promise<string> {
  const list = async (host: string) => (await hostAddresses(r, host).catch(() => [])).join(", ");
  const mx = (await r.resolveMx(domain).catch(() => [])).slice(0, 5).map((m) => m.exchange.toLowerCase().replace(/\.$/, ""));
  const [a, ...hosts] = await Promise.all([list(domain), ...mx.map(async (h) => `${h} (${(await list(h)) || "no address"})`)]);
  return `${a ? `The A record of ${domain} points to ${a}` : `${domain} has no A record`}, and ${hosts.length ? `its MX to ${hosts.join(", ")}` : "it has no MX record"}.`;
}

/** Passes any record that covers the server SampMail sends from: "a", "mx", an include or an address all count. */
export async function checkSpf(r: DnsResolver, s: DomainDnsSpec): Promise<CheckResult> {
  const rec = await txt(r, s.domain);
  if (rec === "error") return lookupFailed("spf", s.domain);
  const spf = rec.filter((t) => /^v=spf1(\s|$)/i.test(t));
  const term = spfTerm(s.spfInclude).toLowerCase();
  const terms = (spf[0] ?? "").trim().split(/\s+/).map(bareTerm);
  if (spf.length > 1) return { id: "spf", status: "fail", found: spf, message: "There are several SPF records. Receivers treat that as an error and may reject your mail.", fix: `Merge them into one record that contains ${suggestTerm(s) ?? "a and mx"}.` };
  if (terms.includes("all")) return { id: "spf", status: "fail", found: spf, message: "Your SPF record ends with +all, which lets anyone send as your domain.", fix: "Change +all to ~all or -all." };

  const passed = (why: string): CheckResult => terms.includes("?all")
    ? { id: "spf", status: "warn", found: spf, message: "SPF includes SampMail, but ?all gives no protection against spoofing.", fix: "Change ?all to ~all or -all." }
    : { id: "spf", status: "pass", found: spf, message: `SPF allows SampMail to send for this domain${why}.` };
  if (terms.includes(term)) return passed("");

  // No exact match: see whether the record covers the server's addresses in another way.
  let ips: string[];
  try {
    ips = await sendingAddresses(r, term);
  } catch {
    return lookupFailed("spf", term.slice(2));
  }
  if (spf.length && ips.length) {
    try {
      const verdicts = [];
      for (const ip of ips) verdicts.push({ ip, ...(await evaluateSpf(r, s.domain, spf[0], ip)) });
      const missed = verdicts.filter((v) => v.result !== "pass"), covered = verdicts.filter((v) => v.result === "pass");
      if (!missed.length) return passed(`: ${[...new Set(covered.map((v) => `"${v.term}"`))].join(" and ")} ${covered.length === 1 ? "covers" : "cover"} its server (${ips.join(", ")})`);
      if (covered.some((v) => isIP(v.ip) === 4) && missed.every((v) => isIP(v.ip) === 6)) {
        return { id: "spf", status: "warn", found: spf, message: `SPF covers SampMail's server on IPv4, but not on IPv6 (${missed.map((v) => v.ip).join(", ")}). Mail sent over IPv6 may be rejected.`, fix: `Add ${term} before the final all (the record below is ready to paste).`, suggested: mergeSpf(spf[0], term) };
      }
    } catch (e) {
      if (e instanceof SpfLookupError) return lookupFailed("spf", e.message);
      if (e instanceof SpfRecordError) return { id: "spf", status: "fail", found: spf, message: `Receivers can't use your SPF record: ${e.message}.`, fix: "Correct or remove that entry, then check again." };
      throw e;
    }
  }

  // Suggest the domain's own "a" or "mx" when they already point at the server; otherwise name the server.
  const own: string[] = [];
  for (const t of ips.length ? ["a", "mx"] : []) {
    const all = await Promise.all(ips.map((ip) => evaluateSpf(r, s.domain, `v=spf1 ${t}`, ip).then((v) => v.result === "pass", () => false)));
    if (all.every(Boolean)) own.push(t);
  }
  const name = own.length ? null : suggestTerm(s);
  // Without a name to add, SPF alone can't fix it: the A or MX record has to point at the server.
  const point = ips.length && !own.length && !name ? `Point the A record of ${s.domain}, or an MX record's mail host, to ${ips.join(" or ")}.` : "";
  if (spf.length === 0) {
    const suggested = newSpf(name);
    return { id: "spf", status: "fail", found: [], message: "No SPF record. Receivers can't tell that SampMail may send for this domain.", fix: [`Add a TXT record at ${s.domain}: ${suggested}`, point].filter(Boolean).join(". "), suggested };
  }
  const has = (t: string) => terms.some((x) => x === t || x === `${t}:${s.domain.toLowerCase()}`);
  if ((has("a") || has("mx")) && ips.length) {
    const written = ["a", "mx"].filter(has).join(" and ");
    return {
      id: "spf", status: "fail", found: spf, message: `Your SPF record allows ${written}, but that doesn't lead to SampMail's server (${ips.join(", ")}). ${await pointsTo(r, s.domain)}`,
      fix: point || `Add ${own[0] ?? name} before the final all, keeping what's already there (the record below is ready to paste).`,
      suggested: point ? spf[0] : mergeSpf(spf[0], (own[0] ?? name)!),
    };
  }
  const add = own[0] ?? name ?? "mx";
  return { id: "spf", status: "fail", found: spf, message: "Your SPF record doesn't include SampMail.", fix: [`Add ${add} before the final all in your existing SPF record, keeping what's already there (the record below is ready to paste).`, point].filter(Boolean).join(" "), suggested: mergeSpf(spf[0], add) };
}

export async function checkDkim(r: DnsResolver, s: DomainDnsSpec): Promise<CheckResult> {
  const name = `${s.dkimSelector}._domainkey.${s.domain}`;
  const rec = await txt(r, name);
  if (rec === "error") return lookupFailed("dkim", name);
  const dkim = rec.filter((t) => /(^|;)\s*p=/i.test(t));
  if (dkim.length === 0) return { id: "dkim", status: "fail", found: rec, message: "The DKIM key isn't published yet, so your emails can't be signed and checked.", fix: `Add a TXT record at ${name} with the value shown in the DNS records list.` };
  const keys = dkim.map((t) => /(?:^|;)\s*p=([^;]*)/i.exec(t)?.[1].replace(/\s+/g, "") ?? "");
  if (keys.includes(s.dkimPublicKey)) return { id: "dkim", status: "pass", found: dkim, message: "DKIM key is published and matches." };
  return { id: "dkim", status: "fail", found: dkim, message: "A DKIM record exists but its key doesn't match the one SampMail signs with.", fix: `Replace the record at ${name} with the value shown in the DNS records list. Some DNS hosts cut long values: paste it in full.` };
}

export async function checkDmarc(r: DnsResolver, s: DomainDnsSpec): Promise<CheckResult> {
  const name = `_dmarc.${s.domain}`;
  const rec = await txt(r, name);
  if (rec === "error") return lookupFailed("dmarc", name);
  const d = rec.filter((t) => /^v=DMARC1/i.test(t));
  if (d.length === 0) return { id: "dmarc", status: "fail", found: [], message: "No DMARC policy. Gmail and Yahoo require one for bulk senders, and it protects you from spoofing.", fix: `Add a TXT record at ${name}: v=DMARC1; p=quarantine${dmarcRua(s.dmarcReportTo)}` };
  if (d.length > 1) return { id: "dmarc", status: "fail", found: d, message: "There are several DMARC records, so receivers ignore all of them.", fix: "Keep exactly one." };
  const p = /(?:^|;)\s*p=\s*(\w+)/i.exec(d[0])?.[1]?.toLowerCase();
  if (p === "quarantine" || p === "reject") return { id: "dmarc", status: "pass", found: d, message: `DMARC is enforced (p=${p}).` };
  if (p === "none") return { id: "dmarc", status: "warn", found: d, message: "DMARC is in monitoring mode (p=none): reports are collected but spoofed mail isn't stopped.", fix: "Once SPF and DKIM pass for a couple of weeks, change p=none to p=quarantine." };
  return { id: "dmarc", status: "fail", found: d, message: "The DMARC record has no valid policy (p=).", fix: "Set p=quarantine or p=reject." };
}

export async function checkMx(r: DnsResolver, s: DomainDnsSpec): Promise<CheckResult> {
  let mx: { exchange: string; priority: number }[];
  try {
    mx = await r.resolveMx(s.domain);
  } catch (e) {
    if (!EMPTY.has((e as NodeJS.ErrnoException).code ?? "")) return lookupFailed("mx", s.domain);
    mx = [];
  }
  const found = mx.sort((a, b) => a.priority - b.priority).map((m) => `${m.priority} ${m.exchange.toLowerCase().replace(/\.$/, "")}`);
  const hosts = new Set(mx.map((m) => m.exchange.toLowerCase().replace(/\.$/, "")));
  const ours = s.mxHosts.filter((h) => hosts.has(h.toLowerCase()));
  if (ours.length === s.mxHosts.length && hosts.size === ours.length) return { id: "mx", status: "pass", found, message: "Incoming mail for this domain comes to SampMail." };
  if (ours.length > 0) return { id: "mx", status: "warn", found, message: "Some incoming mail goes to SampMail and some elsewhere. Mail may land in the wrong place.", fix: `Use only these MX records: ${s.mxHosts.join(", ")}.` };
  return { id: "mx", status: "warn", found, message: found.length ? "Incoming mail still goes to your current provider. That's fine while you're only sending through SampMail." : "No MX records: this domain can't receive email.", fix: `To receive mail in SampMail, set MX records to ${s.mxHosts.join(", ")}.` };
}

/** MTA-STS is optional protection, so problems are warnings, never failures. */
export async function checkMtaSts(r: DnsResolver, s: DomainDnsSpec): Promise<CheckResult> {
  const name = `_mta-sts.${s.domain}`, want = `v=STSv1; id=${s.mtaSts!.id}`;
  const rec = await txt(r, name);
  if (rec === "error") return lookupFailed("mta_sts", name);
  const sts = rec.filter((t) => /^v=STSv1\s*;/i.test(t));
  if (!sts.length) return { id: "mta_sts", status: "warn", found: [], message: "MTA-STS isn't published, so other servers may deliver to you without TLS if someone tampers with the connection.", fix: `Add a TXT record at ${name}: ${want}, and a CNAME mta-sts.${s.domain} → ${s.mtaSts!.host}.` };
  const id = /id=([A-Za-z0-9]{1,32})/.exec(sts[0])?.[1];
  if (sts.length > 1 || id !== s.mtaSts!.id) return { id: "mta_sts", status: "warn", found: sts, message: "The MTA-STS record is out of date, so other servers keep using the old policy.", fix: `Change the TXT record at ${name} to: ${want}` };
  return { id: "mta_sts", status: "pass", found: sts, message: "MTA-STS is published: other servers must use TLS to deliver to you." };
}

export async function checkTlsRpt(r: DnsResolver, s: DomainDnsSpec): Promise<CheckResult> {
  const name = `_smtp._tls.${s.domain}`, want = `v=TLSRPTv1; rua=${s.tlsRptRua}`;
  const rec = await txt(r, name);
  if (rec === "error") return lookupFailed("tls_rpt", name);
  const rpt = rec.filter((t) => /^v=TLSRPTv1\s*;/i.test(t));
  if (!rpt.length) return { id: "tls_rpt", status: "warn", found: [], message: "No TLS reporting record, so you won't hear when other servers can't reach you securely.", fix: `Add a TXT record at ${name}: ${want}` };
  if (!rpt.some((t) => t.toLowerCase().includes(String(s.tlsRptRua).toLowerCase()))) return { id: "tls_rpt", status: "warn", found: rpt, message: "TLS reports go somewhere other than SampMail, so they won't show here.", fix: `Add ${s.tlsRptRua} to the rua list in the TXT record at ${name}.` };
  return { id: "tls_rpt", status: "pass", found: rpt, message: "Other servers send their TLS reports to SampMail." };
}

export async function checkAll(r: DnsResolver, s: DomainDnsSpec): Promise<CheckResult[]> {
  return Promise.all([checkOwnership(r, s), checkSpf(r, s), checkDkim(r, s), checkDmarc(r, s), checkMx(r, s),
    ...(s.mtaSts ? [checkMtaSts(r, s)] : []), ...(s.tlsRptRua ? [checkTlsRpt(r, s)] : [])]);
}
