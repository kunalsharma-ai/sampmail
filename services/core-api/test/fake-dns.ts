import type { DnsResolver } from "../src/domains/dns-checker.js";

/** In-memory DNS for tests. Missing names behave like NXDOMAIN; names in `broken` behave like a timeout. */
export class FakeDns implements DnsResolver {
  txt = new Map<string, string[][]>();
  mx = new Map<string, { exchange: string; priority: number }[]>();
  broken = new Set<string>();
  private miss(name: string): never {
    const e = new Error(`${this.broken.has(name) ? "ETIMEOUT" : "ENOTFOUND"} ${name}`) as NodeJS.ErrnoException;
    e.code = this.broken.has(name) ? "ETIMEOUT" : "ENOTFOUND";
    throw e;
  }
  async resolveTxt(name: string) {
    if (this.broken.has(name) || !this.txt.has(name)) this.miss(name);
    return this.txt.get(name)!;
  }
  async resolveMx(name: string) {
    if (this.broken.has(name) || !this.mx.has(name)) this.miss(name);
    return this.mx.get(name)!;
  }
}
