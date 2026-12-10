import { all, first, parse, unescapeText, type Component } from "./content-lines.js";
import { durationMs, readDate, validZone, zoned } from "./ical.js";

export interface Occurrence { start: Date; end: Date; allDay: boolean; recurring: boolean; title: string; location: string; overridden: boolean }

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const MAX = 1000;

/** Wall-clock parts of a DATE or DATE-TIME value, and the zone it's in. */
function wall(v: string, tz: string | null) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v.trim());
  if (!m) return null;
  return { y: +m[1], mo: +m[2], d: +m[3], h: +(m[4] ?? 0), mi: +(m[5] ?? 0), s: +(m[6] ?? 0), zone: m[7] ? "UTC" : tz, allDay: m[4] === undefined };
}

/**
 * The occurrences of a calendar object within [from, to), expanding the common RRULE forms (DAILY, WEEKLY with BYDAY,
 * MONTHLY by day of month or BYDAY like 2TU / -1FR, YEARLY; INTERVAL, COUNT, UNTIL), EXDATE, and RECURRENCE-ID overrides.
 * Wall-clock times are kept across daylight-saving changes.
 */
export function occurrences(ics: string, defaultTz: string | null, from: Date, to: Date): Occurrence[] {
  const cal = parse(ics);
  if (!cal) return [];
  const items = cal.children.filter((c) => c.name === "VEVENT");
  const master = items.find((c) => !first(c, "RECURRENCE-ID"));
  const overrides = items.filter((c) => c !== master);
  const out: Occurrence[] = [];
  const info = (c: Component) => ({ title: unescapeText(first(c, "SUMMARY")?.value ?? ""), location: unescapeText(first(c, "LOCATION")?.value ?? "") });
  const span = (c: Component) => {
    const s = readDate(first(c, "DTSTART"), defaultTz);
    if (!s) return null;
    const e = readDate(first(c, "DTEND"), defaultTz)?.at ?? (first(c, "DURATION") ? new Date(s.at.getTime() + durationMs(first(c, "DURATION")!.value)) : new Date(s.at.getTime() + (s.allDay ? 86400_000 : 0)));
    return { start: s.at, end: e, allDay: s.allDay };
  };
  const overriddenAt = new Set(overrides.map((o) => readDate(first(o, "RECURRENCE-ID"), defaultTz)?.at.getTime()).filter((x): x is number => x !== undefined));
  for (const o of overrides) {
    const sp = span(o);
    if (sp && sp.start < to && (sp.end > from || sp.start >= from)) out.push({ ...sp, recurring: true, overridden: true, ...info(o) });
  }
  if (!master) return out;
  const sp = span(master);
  if (!sp) return out;
  const dur = sp.end.getTime() - sp.start.getTime();
  const rrule = first(master, "RRULE")?.value;
  const push = (start: Date, recurring: boolean) => {
    if (overriddenAt.has(start.getTime())) return;
    const end = new Date(start.getTime() + dur);
    if (start < to && (end > from || (dur === 0 && start >= from))) out.push({ start, end, allDay: sp.allDay, recurring, overridden: false, ...info(master) });
  };
  if (!rrule) { push(sp.start, false); return out; }

  const p = first(master, "DTSTART")!;
  const tz = p.params.TZID?.[0] && validZone(p.params.TZID[0]) ? p.params.TZID[0] : validZone(defaultTz) ? defaultTz : "UTC";
  const w = wall(p.value, tz)!;
  const zone = w.allDay ? (validZone(defaultTz) ? defaultTz : "UTC") : (w.zone ?? tz);
  const at = (y: number, mo: number, d: number) => zoned(y, mo, d, w.h, w.mi, w.s, zone!);
  const rule = Object.fromEntries(rrule.split(";").map((kv) => kv.split("=")).map(([k, v]) => [k.toUpperCase(), v ?? ""]));
  const freq = rule.FREQ, interval = Math.max(1, +(rule.INTERVAL || 1)), count = rule.COUNT ? +rule.COUNT : Infinity;
  const until = rule.UNTIL ? readDate({ name: "UNTIL", params: {}, value: rule.UNTIL }, zone)?.at ?? null : null;
  const exdates = new Set(all(master, "EXDATE").flatMap((x) => x.value.split(",").map((v) => readDate({ ...x, value: v }, defaultTz)?.at.getTime())).filter((x): x is number => x !== undefined));
  const byday = (rule.BYDAY || "").split(",").filter(Boolean).map((x: string) => { const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(x.toUpperCase()); return m ? { n: m[1] ? +m[1] : 0, day: DAYS.indexOf(m[2]) } : null; }).filter(Boolean) as { n: number; day: number }[];
  const bymonthday = (rule.BYMONTHDAY || "").split(",").filter(Boolean).map(Number);

  let made = 0, guard = 0;
  const emit = (y: number, mo: number, d: number) => {
    const start = at(y, mo, d);
    if (start < sp.start) return true;
    if (until && start > until) return false;
    if (made >= count) return false;
    made++;
    if (!exdates.has(start.getTime())) push(start, true);
    return start < to;
  };
  const dim = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const dow = (y: number, mo: number, d: number) => new Date(Date.UTC(y, mo - 1, d)).getUTCDay();

  if (freq === "DAILY") {
    for (let i = 0; guard++ < 20000; i += interval) {
      const t = new Date(Date.UTC(w.y, w.mo - 1, w.d + i));
      if (!emit(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()) || out.length > MAX) break;
    }
  } else if (freq === "WEEKLY") {
    const days = byday.length ? byday.map((b) => b.day).sort((a, b) => ((a - 1 + 7) % 7) - ((b - 1 + 7) % 7)) : [dow(w.y, w.mo, w.d)];
    // Weeks start on Monday (WKST default).
    const startDow = (dow(w.y, w.mo, w.d) + 6) % 7;
    outer: for (let wk = 0; guard++ < 5000; wk += interval) {
      for (const dd of days) {
        const t = new Date(Date.UTC(w.y, w.mo - 1, w.d - startDow + wk * 7 + ((dd + 6) % 7)));
        if (!emit(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()) || out.length > MAX) break outer;
      }
    }
  } else if (freq === "MONTHLY" || freq === "YEARLY") {
    const months = freq === "YEARLY" ? 12 * interval : interval;
    outer: for (let k = 0; guard++ < 3000; k += months) {
      const y = w.y + Math.floor((w.mo - 1 + k) / 12), mo = ((w.mo - 1 + k) % 12) + 1;
      let dates: number[] = [];
      if (byday.length) {
        for (const b of byday) {
          const matching = Array.from({ length: dim(y, mo) }, (_, i) => i + 1).filter((d) => dow(y, mo, d) === b.day);
          if (b.n === 0) dates.push(...matching); else { const d = b.n > 0 ? matching[b.n - 1] : matching[matching.length + b.n]; if (d) dates.push(d); }
        }
      } else if (bymonthday.length) dates = bymonthday.map((d) => (d < 0 ? dim(y, mo) + d + 1 : d)).filter((d) => d >= 1 && d <= dim(y, mo));
      else if (w.d <= dim(y, mo)) dates = [w.d];
      for (const d of [...new Set(dates)].sort((a, b) => a - b)) if (!emit(y, mo, d) || out.length > MAX) break outer;
    }
  } else {
    push(sp.start, true); // An unusual rule: show the first one.
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}
