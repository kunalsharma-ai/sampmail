import { test } from "node:test";
import assert from "node:assert/strict";
import { occurrences } from "../../src/dav/rrule.js";
import { readContact, writeContact } from "../../src/dav/vcard.js";
import { summarise } from "../../src/dav/ical.js";

const cal = (ev: string, extra = "") => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x\r\n${ev}END:VEVENT\r\n${extra}END:VCALENDAR\r\n`;
const iso = (o: { start: Date }[]) => o.map((x) => x.start.toISOString());

test("weekly on two days, keeping wall-clock time across a DST change", () => {
  const ics = cal("DTSTART;TZID=Europe/Berlin:20261020T090000\r\nDTEND;TZID=Europe/Berlin:20261020T100000\r\nRRULE:FREQ=WEEKLY;BYDAY=TU,TH;COUNT=6\r\n");
  const o = occurrences(ics, null, new Date("2026-10-01Z"), new Date("2026-12-01Z"));
  assert.deepEqual(iso(o), ["2026-10-20T07:00:00.000Z", "2026-10-22T07:00:00.000Z", "2026-10-27T08:00:00.000Z", "2026-10-29T08:00:00.000Z", "2026-11-03T08:00:00.000Z", "2026-11-05T08:00:00.000Z"]);
});

test("monthly on the last Friday, with an exception and a moved occurrence", () => {
  const ics = cal("DTSTART:20261030T100000Z\r\nDURATION:PT1H\r\nRRULE:FREQ=MONTHLY;BYDAY=-1FR\r\nEXDATE:20261127T100000Z\r\n",
    "BEGIN:VEVENT\r\nUID:x\r\nRECURRENCE-ID:20261225T100000Z\r\nDTSTART:20261224T100000Z\r\nDTEND:20261224T110000Z\r\nSUMMARY:moved\r\nEND:VEVENT\r\n");
  const o = occurrences(ics, null, new Date("2026-10-01Z"), new Date("2027-02-01Z"));
  assert.deepEqual(iso(o), ["2026-10-30T10:00:00.000Z", "2026-12-24T10:00:00.000Z", "2027-01-29T10:00:00.000Z"]);
  assert.equal(o[1].title, "moved");
});

test("daily with UNTIL, all-day, and a window in the middle", () => {
  const ics = cal("DTSTART;VALUE=DATE:20261201\r\nRRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261210\r\n");
  assert.deepEqual(iso(occurrences(ics, "UTC", new Date("2026-12-04Z"), new Date("2026-12-30Z"))), ["2026-12-05T00:00:00.000Z", "2026-12-07T00:00:00.000Z", "2026-12-09T00:00:00.000Z"]);
  assert.equal(summarise(ics)?.allDay, true);
});

test("vCard: phone-written cards keep fields SampMail doesn't edit", () => {
  const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:a\r\nFN:Old\r\nEMAIL:old@x.example\r\nPHOTO;ENCODING=b;TYPE=JPEG:AAAA\r\nADR;TYPE=WORK:;;1 Road;Pune;;411001;India\r\nEND:VCARD\r\n";
  const out = writeContact({ name: "Meena Shah, PhD", firstName: "Meena", lastName: "Shah", emails: [{ type: "work", value: "m@x.example" }], phones: [{ type: "cell", value: "+91 1" }], org: "Client; Co", title: "", note: "line1\nline2", birthday: null }, "a", card);
  assert.match(out, /PHOTO;ENCODING=b;TYPE=JPEG:AAAA/); assert.match(out, /ADR;TYPE=WORK/); assert.doesNotMatch(out, /old@x/);
  const r = readContact(out)!;
  assert.deepEqual([r.name, r.org, r.note, r.emails[0].value, r.phones[0].type], ["Meena Shah, PhD", "Client; Co", "line1\nline2", "m@x.example", "cell"]);
});
