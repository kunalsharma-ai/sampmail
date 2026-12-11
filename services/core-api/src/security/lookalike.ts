import { domainToUnicode } from "node:url";

/**
 * The identity firewall's detection rules: sender domains that imitate the organisation's own (or a partner's), and
 * display names that imitate its people. Pure functions, so they're unit-tested on their own.
 */

/** Suffixes registered under a second level (so "example.co.in" is the registrable part, not "co.in"). */
const TWO_LEVEL = new Set([
  "co.in", "net.in", "org.in", "firm.in", "gen.in", "ind.in", "ac.in", "edu.in", "gov.in", "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk",
  "com.au", "net.au", "org.au", "co.nz", "org.nz", "co.za", "com.sg", "com.my", "com.br", "com.mx", "co.jp", "ne.jp", "or.jp", "com.cn", "com.hk", "co.kr",
  "com.tr", "com.ar", "com.sa", "com.eg", "co.id", "com.ph", "com.pk", "com.bd", "com.np", "com.lk", "ae.org", "co.ae",
]);

export function registrable(domain: string): string {
  const d = domain.toLowerCase().replace(/\.$/, "");
  const parts = d.split(".");
  if (parts.length <= 2) return d;
  const last2 = parts.slice(-2).join(".");
  return TWO_LEVEL.has(last2) ? parts.slice(-3).join(".") : last2;
}
/** "example" and "co.in" for "mail.example.co.in". */
export function splitDomain(domain: string): { label: string; suffix: string } {
  const r = registrable(domain);
  const i = r.indexOf(".");
  return i < 0 ? { label: r, suffix: "" } : { label: r.slice(0, i), suffix: r.slice(i + 1) };
}

/** Characters from other scripts that look like Latin letters (a subset of Unicode TR39 confusables that matters for domains and names). */
const CONFUSABLE: Record<string, string> = {
  // Cyrillic
  "а": "a", "в": "b", "е": "e", "ё": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x", "ѕ": "s", "і": "i", "ї": "i", "ј": "j", "һ": "h", "ԁ": "d", "ԛ": "q", "ԝ": "w", "ӏ": "l", "ɡ": "g", "ν": "v",
  // Greek
  "α": "a", "β": "b", "ε": "e", "η": "n", "ι": "i", "κ": "k", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "ω": "w", "ϲ": "c",
  // Latin lookalikes and IPA
  "ı": "i", "ȷ": "j", "ł": "l", "ɩ": "i", "ɑ": "a", "ʋ": "u", "ɒ": "a", "ß": "ss", "æ": "ae", "œ": "oe", "ø": "o", "đ": "d", "ħ": "h",
};
/** After mapping scripts, collapse ASCII tricks: digits for letters and letter pairs that read as one letter. */
const ASCII_TRICKS: [RegExp, string][] = [[/rn/g, "m"], [/vv/g, "w"], [/cl/g, "d"], [/0/g, "o"], [/1/g, "l"], [/[!|]/g, "l"], [/i/g, "l"], [/5/g, "s"], [/3/g, "e"], [/\$/g, "s"], [/@/g, "a"]];

/** A string's "skeleton": two strings with the same skeleton look alike to a reader. */
export function skeleton(s: string): string {
  let out = "";
  for (const ch of s.normalize("NFKD").toLowerCase()) {
    if (/\p{M}/u.test(ch)) continue; // accents: é → e
    out += CONFUSABLE[ch] ?? ch;
  }
  for (const [re, to] of ASCII_TRICKS) out = out.replace(re, to);
  return out;
}

/** Damerau-Levenshtein (optimal string alignment) distance, stopping early above max. */
export function editDistance(a: string, b: string, max = 3): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

export type Technique = "homoglyph" | "lookalike_characters" | "typo" | "different_ending" | "added_word" | "subdomain_trick";
export interface DomainMatch { protectedDomain: string; technique: Technique; score: number; explanation: string }

const WHY: Record<Technique, (sender: string, real: string) => string> = {
  homoglyph: (s, r) => `${s} uses letters from another alphabet so it looks exactly like ${r}.`,
  lookalike_characters: (s, r) => `${s} swaps characters that look the same (like rn for m, or 0 for o) to imitate ${r}.`,
  typo: (s, r) => `${s} is one or two letters away from ${r}.`,
  different_ending: (s, r) => `${s} copies the name of ${r} with a different ending.`,
  added_word: (s, r) => `${s} wraps the name ${r} in an extra word.`,
  subdomain_trick: (s, r) => `${s} starts with ${r} but really belongs to someone else's domain.`,
};
const SCORE: Record<Technique, number> = { homoglyph: 95, lookalike_characters: 90, typo: 85, subdomain_trick: 80, different_ending: 75, added_word: 65 };

/** Does this sender domain imitate one of the protected domains? The strongest match, or null. Exact matches aren't lookalikes. */
export function matchLookalike(senderDomain: string, protectedDomains: string[]): DomainMatch | null {
  const sender = senderDomain.toLowerCase().replace(/\.$/, "");
  const unicode = sender.includes("xn--") ? domainToUnicode(sender) || sender : sender;
  const reg = registrable(sender), regU = registrable(unicode);
  const s = splitDomain(unicode);
  let best: DomainMatch | null = null;
  const hit = (p: string, t: Technique) => { if (!best || SCORE[t] > best.score) best = { protectedDomain: p, technique: t, score: SCORE[t], explanation: WHY[t](unicode === sender ? sender : `${sender} (${unicode})`, p) }; };
  for (const raw of protectedDomains) {
    const p = raw.toLowerCase();
    const pr = registrable(p);
    if (reg === pr) continue; // the real domain (or a subdomain of it)
    const P = splitDomain(pr);
    if (P.label.length < 3) continue;
    // frequentresearch.com.secure-login.io
    if (sender.startsWith(`${pr}.`) || sender.includes(`.${pr}.`)) hit(pr, "subdomain_trick");
    if (s.label === P.label) { hit(pr, "different_ending"); continue; }
    const nonAscii = /[^\x00-\x7f]/.test(regU);
    if (skeleton(s.label) === skeleton(P.label)) hit(pr, nonAscii ? "homoglyph" : "lookalike_characters");
    else {
      const max = P.label.length >= 10 ? 2 : P.label.length >= 5 ? 1 : 0;
      if (max && editDistance(skeleton(s.label), skeleton(P.label), max) <= max) hit(pr, nonAscii ? "homoglyph" : "typo");
    }
    if (P.label.length >= 5 && s.label !== P.label && new RegExp(`(^|[-.])${P.label.replace(/[^a-z0-9]/g, "")}([-.]|$)|^${P.label}[a-z]{2,12}$|^[a-z]{2,12}${P.label}$`).test(s.label)) hit(pr, "added_word");
  }
  return best;
}

const normName = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim();
const nameTokens = (s: string) => normName(s).split(" ").filter((t) => t.length > 1);

export interface Person { name: string; addresses: string[] }
export interface NameMatch { person: string; score: number; explanation: string }

/**
 * Display-name impersonation: mail from outside whose display name is one of the organisation's people (or says it's
 * from one of their addresses). People must have at least two name parts, so "Ravi" alone never matches.
 */
export function matchImpersonation(fromName: string, fromAddress: string, people: Person[], ownDomains: string[]): NameMatch | null {
  const addr = fromAddress.toLowerCase();
  const own = new Set(ownDomains.map((d) => registrable(d)));
  const senderReg = registrable(addr.split("@")[1] ?? "");
  // Display name that is (or contains) an address of the organisation, from another address.
  const embedded = fromName.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? [];
  for (const e of embedded) if (e !== addr && own.has(registrable(e.split("@")[1]))) return { person: e, score: 85, explanation: `The sender's name shows the address ${e}, but the mail really came from ${addr}.` };
  if (own.has(senderReg)) return null;
  const toks = nameTokens(fromName);
  if (toks.length < 2) return null;
  const sk = toks.map(skeleton).sort().join(" ");
  for (const p of people) {
    if (p.addresses.some((a) => a.toLowerCase() === addr)) continue;
    const pt = nameTokens(p.name);
    if (pt.length < 2) continue;
    const psk = pt.map(skeleton).sort().join(" ");
    if (sk === psk || (pt.every((t) => toks.map(skeleton).includes(skeleton(t))) && toks.length <= pt.length + 1))
      return { person: p.name, score: 75, explanation: `The sender calls themselves ${fromName.trim()}, like ${p.name} in your organisation, but wrote from an outside address (${addr}).` };
  }
  return null;
}

const KEYBOARD: Record<string, string> = { q: "wa", w: "qes", e: "wrd", r: "etf", t: "ryg", y: "tuh", u: "yij", i: "uok", o: "ipl", p: "ol", a: "qsz", s: "awdz", d: "sefx", f: "drgc", g: "fthv", h: "gyjb", j: "hukn", k: "jilm", l: "kop", z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "njk" };
const GLYPHS: [string, string][] = [["o", "0"], ["l", "1"], ["i", "1"], ["i", "l"], ["l", "i"], ["m", "rn"], ["w", "vv"], ["d", "cl"], ["e", "3"], ["s", "5"], ["a", "4"]];
const ENDINGS = ["com", "net", "org", "co", "in", "co.in", "io", "info", "biz", "xyz", "online", "site", "us", "uk", "co.uk", "app", "email", "tech", "live"];
const WORDS = ["secure", "login", "mail", "billing", "support", "hr", "pay", "verify", "account", "team", "online", "portal"];

/** Domains an attacker might register to imitate this one, with the technique for each. For the lookalike watch. */
export function permutations(domain: string, limit = 400): { domain: string; technique: Technique }[] {
  const { label, suffix } = splitDomain(domain);
  const out = new Map<string, Technique>();
  const add = (l: string, t: Technique, suf = suffix) => { if (l && l !== label && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l) && !out.has(`${l}.${suf}`)) out.set(`${l}.${suf}`, t); };
  for (let i = 0; i < label.length; i++) {
    for (const [from, to] of GLYPHS) if (label.startsWith(from, i)) add(label.slice(0, i) + to + label.slice(i + from.length), "lookalike_characters");
  }
  for (let i = 0; i < label.length; i++) {
    add(label.slice(0, i) + label.slice(i + 1), "typo");                       // omission
    add(label.slice(0, i) + label[i] + label.slice(i), "typo");                // repetition
    if (i < label.length - 1) add(label.slice(0, i) + label[i + 1] + label[i] + label.slice(i + 2), "typo"); // swap
    for (const k of KEYBOARD[label[i]] ?? "") add(label.slice(0, i) + k + label.slice(i + 1), "typo");      // fat finger
    if (i > 0) add(`${label.slice(0, i)}-${label.slice(i)}`, "added_word");
  }
  for (const e of ENDINGS) if (e !== suffix) add(label, "different_ending", e);
  if (out.has(`${label}.${suffix}`)) out.delete(`${label}.${suffix}`);
  for (const e of ENDINGS) if (e !== suffix) out.set(`${label}.${e}`, "different_ending");
  for (const w of WORDS) { add(`${label}-${w}`, "added_word"); add(`${w}-${label}`, "added_word"); }
  // Most convincing first: characters, endings, then typos and words.
  const order: Technique[] = ["lookalike_characters", "different_ending", "typo", "added_word", "homoglyph", "subdomain_trick"];
  return [...out].map(([d, t]) => ({ domain: d, technique: t })).sort((a, b) => order.indexOf(a.technique) - order.indexOf(b.technique)).slice(0, limit);
}
