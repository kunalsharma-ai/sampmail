import { test } from "node:test";
import assert from "node:assert/strict";
import { automated, dueDate, findPromises, ownWords } from "../../src/webmail/promises.js";

// Wednesday 9 December 2026, 10:00 in India.
const WED = new Date("2026-12-09T04:30:00Z");

test("dates named in a promise, counted from the day it was sent", () => {
  const d = (s: string) => dueDate(s, WED, "Asia/Kolkata");
  assert.equal(d("I'll send it today"), "2026-12-09");
  assert.equal(d("I will share it by EOD"), "2026-12-09");
  assert.equal(d("I'll call you tomorrow"), "2026-12-10");
  assert.equal(d("We will deliver by Friday"), "2026-12-11");
  assert.equal(d("I'll confirm on Wednesday"), "2026-12-16");
  assert.equal(d("I'll confirm next Monday"), "2026-12-14");
  assert.equal(d("I'll confirm next Friday"), "2026-12-18");
  assert.equal(d("I'll revert within 3 working days"), "2026-12-14");
  assert.equal(d("I'll revert in 2 days"), "2026-12-11");
  assert.equal(d("I'll finish it by end of the week"), "2026-12-11");
  assert.equal(d("I'll finish it next week"), "2026-12-18");
  assert.equal(d("I'll pay by end of month"), "2026-12-31");
  assert.equal(d("I'll send it on 15 Dec"), "2026-12-15");
  assert.equal(d("I'll send it on December 15th"), "2026-12-15");
  assert.equal(d("I'll send it by 5 Jan"), "2027-01-05");
  assert.equal(d("I'll send it by 15/12"), "2026-12-15");
  assert.equal(d("I'll send it by 2027-02-01"), "2027-02-01");
  assert.equal(d("I'll send it by 31/02"), null);
  assert.equal(d("I'll send it soon"), null);
  // Late evening in UTC is already the next day in India.
  assert.equal(dueDate("I'll send it tomorrow", new Date("2026-12-09T20:00:00Z"), "Asia/Kolkata"), "2026-12-11");
});

test("promises in what the sender wrote, not in quoted text or questions", () => {
  const text = [
    "Hi Meena,",
    "Thanks for the brief. I'll send the revised quotation by Friday. Can you share the sample size?",
    "If you need it sooner, I will try. Let me check with the field team and get back to you.",
    "I'll be out of office on Monday.",
    "",
    "-- ",
    "Kunal | I will always answer",
    "",
    "On Tue, 8 Dec 2026 at 10:00, Meena <meena@client.example> wrote:",
    "> I'll pay the invoice tomorrow.",
  ].join("\n");
  const p = findPromises(text, WED, "Asia/Kolkata");
  assert.deepEqual(p.map((x) => x.sentence), ["I'll send the revised quotation by Friday.", "Let me check with the field team and get back to you."]);
  assert.equal(p[0].due, "2026-12-11");
  assert.equal(p[1].due, null);
  assert.equal(ownWords("hello\n> quoted\nbye"), "hello\nbye");
  assert.deepEqual(findPromises("", WED), []);
});

test("machine senders are recognised", () => {
  for (const a of ["noreply@x.com", "no-reply@x.com", "mailer-daemon@x.com", "notifications@github.com", "news@shop.com", "anyone@bounce.example.com"]) assert.ok(automated(a), a);
  for (const a of ["meena@client.example", "info@client.example", "newton@x.com", "nora@x.com"]) assert.ok(!automated(a), a);
});
