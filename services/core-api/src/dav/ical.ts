import { all, escapeText, first, parse, serialize, unescapeText, type Component, type Prop } from "./content-lines.js";

/** Milliseconds a time zone is ahead of UTC at a given UTC instant. */
function offsetAt(tz: string, utc: number): number {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(new Date(utc)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utc;
}

export function validZone(tz: string | undefined | null): tz is string {
  if (!tz) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

/** A wall-clock time in a zone, as a UTC Date. */
export function zoned(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const o1 = offsetAt(tz, guess - offsetAt(tz, guess));
  return new Date(guess - o1);
}

/** DTSTART/DTEND/DUE etc. All-day values are taken at midnight in the calendar's zone (or UTC). */
export function readDate(p: Prop | undefined, defaultTz?: string | null): { at: Date; allDay: boolean } | null {
  if (!p) return null;
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(p.value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  const tz = p.params.TZID?.[0];
  if (h === undefined) {
    const zone = validZone(defaultTz) ? defaultTz : null;
    return { at: zone ? zoned(+y, +mo, +d, 0, 0, 0, zone) : new Date(Date.UTC(+y, +mo - 1, +d)), allDay: true };
  }
  if (z) return { at: new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)), allDay: false };
  const zone = validZone(tz) ? tz : validZone(defaultTz) ? defaultTz : null;
  return { at: zone ? zoned(+y, +mo, +d, +h, +mi, +s, zone) : new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)), allDay: false };
}

/** ISO 8601 duration (P1D, PT1H30M, -P1W…) in milliseconds. */
export function durationMs(v: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return 0;
  const ms = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
  return m[1] === "-" ? -ms : ms;
}

export interface CalendarSummary { uid: string | null; component: "VEVENT" | "VTODO" | "VJOURNAL" | null; title: string; startsAt: Date | null; endsAt: Date | null; recurring: boolean; done: boolean; allDay: boolean }

/** The fields stored beside an iCalendar object, for listing and for calendar-query time ranges. */
export function summarise(ics: string, defaultTz?: string | null): CalendarSummary | null {
  const cal = parse(ics);
  if (!cal || cal.name !== "VCALENDAR") return null;
  const items = cal.children.filter((c) => c.name === "VEVENT" || c.name === "VTODO" || c.name === "VJOURNAL");
  if (!items.length) return null;
  // The master item (without RECURRENCE-ID) describes the series; overrides only widen the range.
  const master = items.find((c) => !first(c, "RECURRENCE-ID")) ?? items[0];
  const uid = first(master, "UID")?.value ?? null;
  if (items.some((c) => (first(c, "UID")?.value ?? null) !== uid || c.name !== master.name)) return null;
  const start = readDate(first(master, "DTSTART"), defaultTz) ?? (master.name === "VTODO" ? readDate(first(master, "DUE"), defaultTz) : null);
  let end: Date | null = null;
  const dtend = readDate(first(master, master.name === "VTODO" ? "DUE" : "DTEND"), defaultTz);
  if (dtend) end = dtend.at;
  else if (first(master, "DURATION") && start) end = new Date(start.at.getTime() + durationMs(first(master, "DURATION")!.value));
  else if (start) end = new Date(start.at.getTime() + (start.allDay ? 86400_000 : 0));
  const rrule = first(master, "RRULE")?.value;
  let recurring = !!rrule || all(master, "RDATE").length > 0;
  if (rrule) {
    const until = /UNTIL=([0-9TZ]+)/i.exec(rrule)?.[1];
    const count = /COUNT=(\d+)/i.exec(rrule)?.[1];
    // A series with no end runs forever; one with UNTIL ends then; COUNT is treated as open (rare; clients filter).
    end = until ? (readDate({ name: "UNTIL", params: {}, value: until }, defaultTz)?.at ?? null) : null;
    if (end && start) end = new Date(Math.max(end.getTime(), start.at.getTime()) + 86400_000);
    if (count) end = null;
  }
  for (const o of items) {
    if (o === master) continue;
    const s = readDate(first(o, "DTSTART"), defaultTz)?.at;
    const e = readDate(first(o, "DTEND"), defaultTz)?.at ?? s;
    if (end && e && e > end) end = e;
    if (start && s && s < start.at) start.at = s;
    recurring = true;
  }
  const status = first(master, "STATUS")?.value.toUpperCase();
  return {
    uid, component: master.name as CalendarSummary["component"], title: unescapeText(first(master, "SUMMARY")?.value ?? ""),
    startsAt: start?.at ?? null, endsAt: end, recurring, allDay: start?.allDay ?? false,
    done: master.name === "VTODO" && (status === "COMPLETED" || !!first(master, "COMPLETED")),
  };
}

/** Whether an object can fall within [from, to): open-ended series and undated tasks always can. */
export function overlaps(s: { startsAt: Date | null; endsAt: Date | null; component: string | null }, from: Date | null, to: Date | null) {
  if (!s.startsAt) return true;
  const end = s.endsAt ?? null;
  if (to && s.startsAt >= to) return false;
  if (from && end && end <= from && !(end.getTime() === s.startsAt.getTime() && end >= from)) return false;
  return true;
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const ymd = (s: string) => s.replace(/-/g, "");

export interface EventFields { title: string; start: string; end: string; allDay: boolean; timezone: string; location: string; description: string; attendees: string[] }
export interface TaskFields { title: string; due: string | null; done: boolean; description: string; priority: number }

/** Local "2026-12-10T10:00" in a zone → iCal "20261210T100000". */
const localStamp = (s: string) => s.replace(/[-:]/g, "").slice(0, 15).padEnd(15, "0");

/** A VEVENT for the web app's event form. Keeps unknown properties (alarms, attachments) of an existing object. */
export function writeEvent(f: EventFields, uid: string, organizer: { name: string; address: string }, existing?: string): string {
  const cal = existing ? parse(existing) : null;
  const old = cal?.children.find((c) => c.name === "VEVENT" && !first(c, "RECURRENCE-ID"));
  const MANAGED = new Set(["SUMMARY", "DTSTART", "DTEND", "DURATION", "LOCATION", "DESCRIPTION", "DTSTAMP", "LAST-MODIFIED", "ATTENDEE", "ORGANIZER", "SEQUENCE"]);
  const ev: Component = { name: "VEVENT", props: old ? old.props.filter((p) => !MANAGED.has(p.name)) : [{ name: "UID", params: {}, value: uid }], children: old?.children ?? [] };
  const seq = Number(old ? first(old, "SEQUENCE")?.value ?? 0 : -1) + 1;
  const p = (name: string, value: string, params: Record<string, string[]> = {}) => ev.props.push({ name, params, value });
  p("DTSTAMP", stamp(new Date()));
  p("SEQUENCE", String(seq));
  p("SUMMARY", escapeText(f.title));
  if (f.allDay) { p("DTSTART", ymd(f.start).slice(0, 8), { VALUE: ["DATE"] }); p("DTEND", ymd(f.end).slice(0, 8), { VALUE: ["DATE"] }); }
  else { p("DTSTART", localStamp(f.start), { TZID: [f.timezone] }); p("DTEND", localStamp(f.end), { TZID: [f.timezone] }); }
  if (f.location) p("LOCATION", escapeText(f.location));
  if (f.description) p("DESCRIPTION", escapeText(f.description));
  if (f.attendees.length) {
    p("ORGANIZER", `mailto:${organizer.address}`, organizer.name ? { CN: [organizer.name] } : {});
    for (const a of f.attendees) p("ATTENDEE", `mailto:${a}`, { ROLE: ["REQ-PARTICIPANT"], PARTSTAT: ["NEEDS-ACTION"], RSVP: ["TRUE"] });
  }
  const others = cal?.children.filter((c) => c !== old) ?? [];
  return serialize({ name: "VCALENDAR", props: cal?.props ?? [{ name: "VERSION", params: {}, value: "2.0" }, { name: "PRODID", params: {}, value: "-//SampMail//Calendar//EN" }], children: [...others.filter((c) => c.name !== "VEVENT"), ev, ...others.filter((c) => c.name === "VEVENT")] });
}

export function writeTask(f: TaskFields, uid: string, existing?: string): string {
  const cal = existing ? parse(existing) : null;
  const old = cal?.children.find((c) => c.name === "VTODO");
  const MANAGED = new Set(["SUMMARY", "DUE", "STATUS", "COMPLETED", "PERCENT-COMPLETE", "DESCRIPTION", "PRIORITY", "DTSTAMP", "LAST-MODIFIED"]);
  const t: Component = { name: "VTODO", props: old ? old.props.filter((p) => !MANAGED.has(p.name)) : [{ name: "UID", params: {}, value: uid }], children: old?.children ?? [] };
  const p = (name: string, value: string, params: Record<string, string[]> = {}) => t.props.push({ name, params, value });
  p("DTSTAMP", stamp(new Date())); p("LAST-MODIFIED", stamp(new Date()));
  p("SUMMARY", escapeText(f.title));
  if (f.due) p("DUE", ymd(f.due).slice(0, 8), { VALUE: ["DATE"] });
  if (f.description) p("DESCRIPTION", escapeText(f.description));
  if (f.priority) p("PRIORITY", String(f.priority));
  if (f.done) { p("STATUS", "COMPLETED"); p("COMPLETED", stamp(new Date())); p("PERCENT-COMPLETE", "100"); }
  else p("STATUS", "NEEDS-ACTION");
  return serialize({ name: "VCALENDAR", props: cal?.props ?? [{ name: "VERSION", params: {}, value: "2.0" }, { name: "PRODID", params: {}, value: "-//SampMail//Tasks//EN" }], children: [...(cal?.children.filter((c) => c !== old) ?? []), t] });
}

/** Fields of the master VEVENT/VTODO for the web app's forms. */
export function readItem(ics: string) {
  const cal = parse(ics);
  const c = cal?.children.find((x) => (x.name === "VEVENT" || x.name === "VTODO") && !first(x, "RECURRENCE-ID"));
  if (!c) return null;
  const dt = (n: string) => { const p = first(c, n); if (!p) return null; const allDay = !p.value.includes("T"); return { value: p.value, tz: p.params.TZID?.[0] ?? (p.value.endsWith("Z") ? "UTC" : null), allDay }; };
  return {
    title: unescapeText(first(c, "SUMMARY")?.value ?? ""), location: unescapeText(first(c, "LOCATION")?.value ?? ""), description: unescapeText(first(c, "DESCRIPTION")?.value ?? ""),
    start: dt("DTSTART"), end: dt("DTEND"), due: dt("DUE"), rrule: first(c, "RRULE")?.value ?? null,
    attendees: all(c, "ATTENDEE").map((a) => ({ address: a.value.replace(/^mailto:/i, ""), name: a.params.CN?.[0] ?? "", status: (a.params.PARTSTAT?.[0] ?? "NEEDS-ACTION").toUpperCase() })),
    organizer: first(c, "ORGANIZER")?.value.replace(/^mailto:/i, "") ?? null,
    priority: Number(first(c, "PRIORITY")?.value ?? 0),
  };
}
