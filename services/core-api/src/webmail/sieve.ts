import net from "node:net";
import tls from "node:tls";

/**
 * Mail rules, automatic replies and their translation to Sieve (RFC 5228), which Dovecot's Pigeonhole runs when mail
 * is delivered. SampMail keeps the rules as data and writes one script per mailbox over ManageSieve (RFC 5804), signed
 * in with the mailbox's own password, so the mail server is the one place that acts on them.
 */

export type Field = "from" | "to" | "subject" | "header" | "size";
export type Op = "contains" | "is" | "starts" | "ends" | "over" | "under";
export interface Condition { field: Field; header?: string; op: Op; value: string }
export type Action =
  | { type: "move"; folder: string }
  | { type: "copy"; folder: string }
  | { type: "markRead" }
  | { type: "flag" }
  | { type: "forward"; to: string; keepCopy: boolean }
  | { type: "delete" }
  | { type: "stop" };
export interface Rule { id: string; name: string; enabled: boolean; match: "all" | "any"; conditions: Condition[]; actions: Action[] }
export interface Vacation { enabled: boolean; subject: string; text: string; start: string | null; end: string | null; days: number }

export const SCRIPT_NAME = "sampmail";

/** A Sieve quoted string. */
export const str = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
/** A literal inside a :matches pattern: *, ? and \ lose their meaning. */
const lit = (s: string) => s.replace(/[\\*?]/g, (c) => `\\${c}`);

function test(c: Condition): string {
  if (c.field === "size") {
    const kb = Math.max(1, Math.round(Number(c.value)));
    return `size :${c.op === "under" ? "under" : "over"} ${kb}K`;
  }
  const headers = c.field === "from" ? ["from"] : c.field === "to" ? ["to", "cc"] : c.field === "subject" ? ["subject"] : [c.header ?? ""];
  const h = `[${headers.map(str).join(", ")}]`;
  // Addresses are compared as whole addresses (address test), so "is" means the address, not the display name.
  // Comparisons ignore case (the default comparator, i;ascii-casemap).
  const kind = c.field === "from" || c.field === "to" ? "address :all" : "header";
  switch (c.op) {
    case "is": return `${kind} :is ${h} ${str(c.value)}`;
    case "starts": return `${kind} :matches ${h} ${str(`${lit(c.value)}*`)}`;
    case "ends": return `${kind} :matches ${h} ${str(`*${lit(c.value)}`)}`;
    default: return `${kind} :contains ${h} ${str(c.value)}`;
  }
}

function action(a: Action): string {
  switch (a.type) {
    case "move": return `fileinto :create ${str(a.folder)};`;
    case "copy": return `fileinto :copy :create ${str(a.folder)};`;
    case "markRead": return `addflag "\\\\Seen";`;
    case "flag": return `addflag "\\\\Flagged";`;
    case "forward": return a.keepCopy ? `redirect :copy ${str(a.to)};` : `redirect ${str(a.to)};`;
    case "delete": return "discard;";
    case "stop": return "stop;";
  }
}

const ymd = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);

/** The whole script for one mailbox: the automatic reply first (so rules that file mail away don't skip it), then the rules in order. */
export function buildScript(rules: Rule[], vacation: Vacation | null, addresses: string[]): string {
  const out: string[] = ["# Written by SampMail. Changes made elsewhere are replaced the next time rules are saved in SampMail.", ""];
  const body: string[] = [];
  const v = vacation?.enabled ? vacation : null;
  if (v) {
    const when: string[] = [
      // Never answer mailing lists, bulk mail or automatic messages (RFC 3834).
      'not exists ["list-id", "list-unsubscribe", "auto-submitted"]',
      'not header :comparator "i;ascii-casemap" :is "precedence" ["bulk", "list", "junk"]',
    ];
    if (v.start && ymd(v.start)) when.push(`currentdate :value "ge" "date" ${str(v.start)}`);
    if (v.end && ymd(v.end)) when.push(`currentdate :value "le" "date" ${str(v.end)}`);
    const days = Math.min(30, Math.max(1, Math.round(v.days)));
    body.push(`if allof(${when.join(", ")}) {`,
      `  vacation :days ${days} :subject ${str(v.subject)} :addresses [${addresses.map(str).join(", ")}] ${str(v.text)};`, "}");
  }
  for (const r of rules) {
    if (!r.enabled || !r.actions.length) continue;
    const tests = r.conditions.map(test);
    const cond = tests.length === 0 ? "true" : tests.length === 1 ? tests[0] : `${r.match === "any" ? "anyof" : "allof"}(${tests.join(", ")})`;
    // Flags are set before filing (fileinto takes the flags as they are at that moment), and stop goes last.
    const rank = (a: Action) => (a.type === "markRead" || a.type === "flag" ? 0 : a.type === "stop" ? 2 : 1);
    const acts = [...r.actions].sort((a, b) => rank(a) - rank(b));
    body.push(`# ${r.name.replace(/[\r\n]+/g, " ")}`, `if ${cond} {`, ...acts.map((a) => `  ${action(a)}`), "}");
  }
  const text = body.join("\n");
  const need = new Set<string>();
  if (/\bfileinto\b/.test(text)) { need.add("fileinto"); need.add("mailbox"); }
  if (/:copy\b/.test(text)) need.add("copy");
  if (/\baddflag\b/.test(text)) need.add("imap4flags");
  if (/\bvacation\b/.test(text)) need.add("vacation");
  if (/\bcurrentdate\b/.test(text)) { need.add("date"); need.add("relational"); }
  if (need.size) out.push(`require [${[...need].sort().map(str).join(", ")}];`, "");
  out.push(text || "# No rules.", "");
  return out.join("\n");
}

export class SieveError extends Error {
  constructor(message: string, readonly kind: "auth" | "unreachable" | "rejected") { super(message); }
}

interface Reply { status: "OK" | "NO" | "BYE"; text: string; lines: string[] }

/** A small ManageSieve client: just enough to sign in and replace the active script. */
export class ManageSieve {
  private sock!: net.Socket;
  private buf = Buffer.alloc(0);
  private waiters: (() => void)[] = [];
  private closed = false;

  constructor(private o: { host: string; port: number; tls: "tls" | "starttls" | "none"; rejectUnauthorized: boolean; timeoutMs?: number }) {}

  private attach(s: net.Socket) {
    this.sock = s;
    s.setTimeout(this.o.timeoutMs ?? 15_000, () => s.destroy(new Error("ManageSieve timed out")));
    s.on("data", (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.wake(); });
    s.on("close", () => { this.closed = true; this.wake(); });
    s.on("error", () => { this.closed = true; this.wake(); });
  }
  private wake() { const w = this.waiters; this.waiters = []; w.forEach((f) => f()); }
  private async more() {
    if (this.closed) throw new SieveError("The mail server closed the connection.", "unreachable");
    await new Promise<void>((r) => this.waiters.push(r));
  }
  private async line(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf("\r\n");
      if (i >= 0) { const l = this.buf.subarray(0, i).toString("utf8"); this.buf = this.buf.subarray(i + 2); return l; }
      await this.more();
    }
  }
  private async bytes(n: number): Promise<string> {
    while (this.buf.length < n) await this.more();
    const s = this.buf.subarray(0, n).toString("utf8"); this.buf = this.buf.subarray(n); return s;
  }
  /** Reads lines up to the OK/NO/BYE that ends a response. Literals ({n}) are read whole. */
  private async reply(): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      let l = await this.line();
      let literal: string | null = null;
      const m = /\{(\d+)\+?\}$/.exec(l);
      if (m) { l = l.slice(0, m.index); literal = await this.bytes(Number(m[1])); l += await this.line(); }
      const s = /^(OK|NO|BYE)\b\s*(?:\([^)]*\)\s*)?(.*)$/i.exec(l);
      if (s) {
        // The text is a quoted string (only \" and \\ escaped) or a literal.
        const q = /^"((?:[^"\\]|\\.)*)"/.exec(s[2].trim());
        const text = (literal ?? (q ? q[1].replace(/\\(.)/g, "$1") : s[2].trim())).trim();
        return { status: s[1].toUpperCase() as Reply["status"], text, lines };
      }
      if (literal !== null) l += literal;
      lines.push(l);
    }
  }
  private send(s: string) { this.sock.write(s); }

  async connect(user: string, pass: string) {
    const o = this.o;
    try {
      await new Promise<void>((res, rej) => {
        const s = o.tls === "tls" ? tls.connect({ host: o.host, port: o.port, servername: o.host, rejectUnauthorized: o.rejectUnauthorized }, () => res())
          : net.connect({ host: o.host, port: o.port }, () => res());
        s.once("error", rej);
        this.attach(s);
      });
      let caps = await this.reply();
      if (o.tls === "starttls") {
        this.send("STARTTLS\r\n");
        const r = await this.reply();
        if (r.status !== "OK") throw new SieveError("The mail server refused STARTTLS for rules.", "unreachable");
        const plain = this.sock; plain.removeAllListeners("data"); this.buf = Buffer.alloc(0);
        await new Promise<void>((res, rej) => { const t = tls.connect({ socket: plain, servername: o.host, rejectUnauthorized: o.rejectUnauthorized }, () => res()); t.once("error", rej); this.attach(t); });
        caps = await this.reply();
      }
      void caps;
    } catch (e) {
      if (e instanceof SieveError) throw e;
      throw new SieveError("Can't reach the mail server's rules service right now. Try again in a minute.", "unreachable");
    }
    this.send(`AUTHENTICATE "PLAIN" ${str(Buffer.from(`\0${user}\0${pass}`).toString("base64"))}\r\n`);
    const r = await this.reply();
    if (r.status !== "OK") throw new SieveError("The mail server didn't accept the mailbox password.", "auth");
  }

  async put(name: string, script: string) {
    const n = Buffer.byteLength(script);
    this.send(`PUTSCRIPT ${str(name)} {${n}+}\r\n${script}\r\n`);
    const r = await this.reply();
    if (r.status !== "OK") throw new SieveError(`The mail server refused the rules: ${r.text || "unknown error"}`, "rejected");
  }

  async activate(name: string) {
    this.send(`SETACTIVE ${str(name)}\r\n`);
    const r = await this.reply();
    if (r.status !== "OK") throw new SieveError(`The mail server couldn't switch the rules on: ${r.text}`, "rejected");
  }

  /** Name of the active script, or null. */
  async active(): Promise<string | null> {
    this.send("LISTSCRIPTS\r\n");
    const r = await this.reply();
    for (const l of r.lines) { const m = /^"((?:[^"\\]|\\.)*)"\s+ACTIVE$/i.exec(l); if (m) return m[1].replace(/\\(.)/g, "$1"); }
    return null;
  }

  async close() {
    if (!this.closed) { try { this.send("LOGOUT\r\n"); await Promise.race([this.reply(), new Promise((r) => setTimeout(r, 1000))]); } catch { /* closing anyway */ } }
    this.sock?.destroy();
  }
}
