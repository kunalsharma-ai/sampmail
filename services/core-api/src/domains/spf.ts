import { BlockList, isIP } from "node:net";
import type { DnsResolver } from "./dns-checker.js";

/**
 * Works out what an SPF record says about an address, the way a receiving server does (RFC 7208): "a", "mx",
 * include: and redirect= are looked up, so any record that covers the server counts, however it's written.
 */

/** DNS answers that mean "no such record" rather than "lookup broke". */
export const EMPTY = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN"]);

/** Receivers treat the whole record as broken. The message completes "Receivers can't use this record: …". */
export class SpfRecordError extends Error {}
/** A lookup failed for now, so there's no telling. */
export class SpfLookupError extends Error {}

export type SpfVerdict = { result: "pass" | "fail" | "softfail" | "neutral"; /** The term that decided it, as written in the domain's own record. */ term: string | null };

const RESULT = { "+": "pass", "-": "fail", "~": "softfail", "?": "neutral" } as const;
const MAX_LOOKUPS = 10;

async function look<T>(name: string, run: () => Promise<T[]> | undefined): Promise<T[]> {
  try {
    return (await run()) ?? [];
  } catch (e) {
    if (EMPTY.has((e as NodeJS.ErrnoException).code ?? "")) return [];
    throw new SpfLookupError(name);
  }
}

/** The IPv4 and IPv6 addresses of a host; throws SpfLookupError when DNS doesn't answer. */
export async function hostAddresses(r: DnsResolver, host: string): Promise<string[]> {
  const [v4, v6] = await Promise.all([look(host, () => r.resolve4?.(host)), look(host, () => r.resolve6?.(host))]);
  return [...v4, ...v6];
}

function inRange(ip: string, network: string, prefix: number | undefined): boolean {
  const kind = isIP(ip), bits = kind === 4 ? 32 : 128;
  if (isIP(network) !== kind || (prefix ?? 0) > bits) return false;
  const type = kind === 4 ? "ipv4" : "ipv6";
  const list = new BlockList();
  list.addSubnet(network, prefix ?? bits, type);
  return list.check(ip, type);
}

export async function evaluateSpf(r: DnsResolver, domain: string, record: string, ip: string, budget = { left: MAX_LOOKUPS }): Promise<SpfVerdict> {
  const spend = () => { if (budget.left-- <= 0) throw new SpfRecordError(`it needs more than ${MAX_LOOKUPS} DNS lookups`); };
  const v6 = isIP(ip) === 6;
  const hostCovers = async (host: string, prefix: number | undefined) =>
    (await look(host, () => (v6 ? r.resolve6?.(host) : r.resolve4?.(host)))).some((a) => inRange(ip, a, prefix));
  const recordOf = async (name: string) => {
    const found = (await look(name, () => r.resolveTxt(name))).map((chunks) => chunks.join("")).filter((t) => /^v=spf1(\s|$)/i.test(t));
    if (found.length !== 1) throw new SpfRecordError(`${name} has ${found.length ? "several SPF records" : "no SPF record"}`);
    return found[0];
  };

  const terms = record.trim().split(/\s+/).slice(1);
  for (const term of terms) {
    if (/^[a-z][a-z0-9._-]*=/i.test(term)) continue; // redirect= is read after everything else; exp= changes nothing here
    const m = /^([+?~-])?([a-z][a-z0-9]*)(?::([^/]+))?(?:\/(\d{1,3}))?(?:\/\/(\d{1,3}))?$/i.exec(term);
    if (!m) throw new SpfRecordError(`"${term}" isn't a valid SPF entry`);
    const [, sign, name, value, p4, p6] = m;
    const verdict: SpfVerdict = { result: RESULT[(sign ?? "+") as keyof typeof RESULT], term };
    const prefix = (v6 ? p6 : p4) === undefined ? undefined : Number(v6 ? p6 : p4);
    const macro = value?.includes("%"); // depends on the message being received, so it can't be counted on
    const host = value ?? domain;
    switch (name.toLowerCase()) {
      case "all": return verdict;
      case "ip4": case "ip6":
        if (!value || isIP(value) !== Number(name[2])) throw new SpfRecordError(`"${term}" isn't a valid SPF entry`);
        if (inRange(ip, value, p4 === undefined ? undefined : Number(p4))) return verdict;
        break;
      case "a":
        spend();
        if (!macro && await hostCovers(host, prefix)) return verdict;
        break;
      case "mx":
        spend();
        if (!macro) for (const { exchange } of (await look(host, () => r.resolveMx(host))).slice(0, 10)) if (await hostCovers(exchange.replace(/\.$/, ""), prefix)) return verdict;
        break;
      case "include":
        if (!value) throw new SpfRecordError(`"${term}" isn't a valid SPF entry`);
        spend();
        if (!macro && (await evaluateSpf(r, value, await recordOf(value), ip, budget)).result === "pass") return verdict;
        break;
      case "exists": case "ptr": spend(); break; // depends on the message or on reverse DNS: not something to rely on
      default: throw new SpfRecordError(`"${term}" isn't a valid SPF entry`);
    }
  }
  const redirect = terms.find((t) => /^redirect=/i.test(t));
  const to = redirect?.slice("redirect=".length);
  if (redirect && to && !to.includes("%")) {
    spend();
    return { ...(await evaluateSpf(r, to, await recordOf(to), ip, budget)), term: redirect };
  }
  return { result: "neutral", term: null };
}
