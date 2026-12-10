/**
 * Finding promises in email text ("I'll send the report by Friday") and the dates they mention.
 * Plain wording rules that run on SampMail's own servers: no AI model and nothing leaves the server.
 * They catch the common phrasings in English; they will miss some, and the person confirms or dismisses each one.
 */

export interface FoundPromise { sentence: string; due: string | null }

/** The new part of a message: quoted replies, forwarded copies and the signature are not the sender's words. */
export function ownWords(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r/g, "").split("\n")) {
    if (/^\s*>/.test(line)) continue;
    if (/^On .{4,200}wrote:\s*$/.test(line.trim())) break;
    if (/^-{2,}\s*(Original Message|Forwarded message)/i.test(line.trim())) break;
    if (/^From:\s.+/.test(line.trim()) && out.length > 2) break;
    if (line === "-- " || line.trim() === "--") break;
    out.push(line);
  }
  return out.join("\n");
}

const PROMISE = [
  /\b(i|we)\s*(?:'ll|’ll| will| shall)\s+(?:\w+\s+){0,2}?(send|share|get back|revert|follow up|call|check|update|confirm|review|look into|prepare|arrange|deliver|forward|finish|complete|submit|schedule|set up|fix|reply|respond|organi[sz]e|provide|email|ping|circulate|draft|book|transfer|pay|process|investigate|sort out|take care|let you know|come back)\b/i,
  /\b(i|we)\s+(?:am|are|'m|’m|'re|’re)\s+going to\s+(send|share|get back|call|check|update|confirm|review|prepare|deliver|finish|complete|submit|fix|provide|pay|process)\b/i,
  /\blet me\s+(check|confirm|get back|look into|find out|review|see)\b/i,
  /\b(i|we)\s+(?:promise|commit) to\b/i,
  /\bwill (revert|get back to you|share (it|this|the)|send (it|this|the|you))\b/i,
  /\byou(?:'ll|’ll| will) (have|get|receive) (it|this|the|them)\b/i,
];
const NOT_A_PROMISE = [/\?\s*$/, /^\s*(if|unless|when you|once you|could you|can you|would you|please)\b/i, /\b(i|we)(?:'ll|’ll| will) be (out|away|on leave|travelling|traveling|unavailable)\b/i, /\bunsubscribe\b/i];

/** Sentences in a message that promise something, with the date each one names, if any. */
export function findPromises(text: string, sentAt: Date, timeZone = "UTC"): FoundPromise[] {
  const body = ownWords(text).replace(/\s+/g, " ").trim();
  if (!body) return [];
  const sentences = body.split(/(?<=[.!?])\s+(?=[A-Z0-9“"(])/).map((s) => s.trim()).filter((s) => s.length >= 8 && s.length <= 400);
  const seen = new Set<string>();
  const out: FoundPromise[] = [];
  for (const s of sentences) {
    if (!PROMISE.some((r) => r.test(s)) || NOT_A_PROMISE.some((r) => r.test(s))) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ sentence: s, due: dueDate(s, sentAt, timeZone) });
    if (out.length >= 10) break;
  }
  return out;
}

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The calendar date (YYYY-MM-DD) in the sender's day that the time is in. */
function localDay(d: Date, timeZone: string) {
  try {
    const p = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
    return new Date(`${p}T00:00:00Z`);
  } catch { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); }
}
const iso = (d: Date) => d.toISOString().slice(0, 10);
const plus = (d: Date, n: number) => new Date(d.getTime() + n * 864e5);

/** A date a sentence names ("by Friday", "tomorrow", "15 Dec", "within 3 days"), counted from the day it was sent. */
export function dueDate(sentence: string, sentAt: Date, timeZone = "UTC"): string | null {
  const s = sentence.toLowerCase();
  const day = localDay(sentAt, timeZone);
  const dow = day.getUTCDay();
  if (/\b(today|tonight|eod|end of (the )?day|this evening|this afternoon|in an? hour|in \d+ hours?|asap|right away|shortly)\b/.test(s)) return iso(day);
  if (/\b(tomorrow|tmrw|tmr)\b/.test(s)) return iso(plus(day, 1));
  if (/\bday after tomorrow\b/.test(s)) return iso(plus(day, 2));
  let m = /\b(?:in|within) (\d{1,2}|a|one|two|three|four|five|six|seven|ten|fourteen) (business |working )?(days?|weeks?)\b/.exec(s);
  if (m) {
    const words: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, fourteen: 14 };
    const n = words[m[1]] ?? Number(m[1]);
    if (m[3].startsWith("week")) return iso(plus(day, n * 7));
    if (!m[2]) return iso(plus(day, n));
    let d = day, left = n;
    while (left > 0) { d = plus(d, 1); if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) left--; }
    return iso(d);
  }
  if (/\b(end of (the |this )?week|eow|this week)\b/.test(s)) return iso(plus(day, (5 - dow + 7) % 7));
  if (/\bnext week\b/.test(s)) return iso(plus(day, ((5 - dow + 7) % 7) + 7));
  if (/\b(end of (the |this )?month|eom|this month)\b/.test(s)) return iso(new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)));
  m = /\b(next )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b/.exec(s);
  if (m) {
    const target = DAYS.findIndex((d) => d.startsWith(m![2].slice(0, 3)));
    let ahead = (target - dow + 7) % 7 || 7;
    // "Next Friday" said on a Wednesday is the Friday of next week; "next Monday" is simply the coming Monday.
    if (m[1] && (target + 6) % 7 > (dow + 6) % 7) ahead += 7;
    return iso(plus(day, ahead));
  }
  // 2026-12-15
  m = /\b(20\d\d)-(\d\d)-(\d\d)\b/.exec(s);
  if (m) return valid(+m[1], +m[2], +m[3]);
  // 15 Dec, 15th December, Dec 15, December 15th
  m = /\b(\d{1,2})(?:st|nd|rd|th)? (?:of )?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?: (20\d\d))?\b/.exec(s)
    ?? null;
  let dd: number | null = null, mm: number | null = null, yy: number | null = null;
  if (m) { dd = +m[1]; mm = MONTHS.indexOf(m[2]) + 1; yy = m[3] ? +m[3] : null; }
  else {
    m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?(?:,? (20\d\d))?\b/.exec(s);
    if (m) { dd = +m[2]; mm = MONTHS.indexOf(m[1]) + 1; yy = m[3] ? +m[3] : null; }
    else {
      // 15/12 or 15/12/2026: day first, as written in India and most of the world.
      m = /\b(?:by|on|before|until|till|due) (\d{1,2})[/.](\d{1,2})(?:[/.](20\d\d|\d\d))?\b/.exec(s);
      if (m) { dd = +m[1]; mm = +m[2]; yy = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null; }
    }
  }
  if (dd && mm) {
    let y = yy ?? day.getUTCFullYear();
    // A date without a year that has already passed means next year's.
    if (!yy && new Date(Date.UTC(y, mm - 1, dd)) < plus(day, -1)) y++;
    return valid(y, mm, dd);
  }
  return null;
}

function valid(y: number, m: number, d: number) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? iso(t) : null;
}

/** Senders that are machines, not people: left out of the relationship map and promise tracking. */
export function automated(address: string) {
  const a = address.toLowerCase();
  return /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|alerts?|news(letter)?|marketing|updates?)([+@._-]|$)/.test(a.split("@")[0] ?? "") || /^(bounce|bounces|em|mail|email|mailer)\./.test(a.split("@")[1] ?? "");
}
