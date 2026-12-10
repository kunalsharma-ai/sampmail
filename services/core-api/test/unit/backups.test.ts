import { test } from "node:test";
import assert from "node:assert/strict";
import { anomaly, compare, mboxEntry, type Manifest } from "../../src/security/backups.js";

const man = (msgs: [string, string | null][]): Manifest => ({ v: 1, mailbox: "a@b.c", at: "", folders: [{ path: "INBOX", uidValidity: "1", specialUse: null, messages: msgs.map(([id, mid], i) => ({ uid: i + 1, id, flags: [], date: null, size: 10, mid })) }] });
const many = (n: number, p = "x") => Array.from({ length: n }, (_, i) => [`${p}${i}`, `<m${i}@x>`] as [string, string]);

test("compare tells additions, deletions and rewrites apart", () => {
  const prev = man(many(40));
  assert.deepEqual(compare(null, prev), { previous: 0, current: 40, added: 40, deleted: 0, rewritten: 0 });
  assert.deepEqual(compare(prev, man([...many(40), ["new", "<new@x>"]])), { previous: 40, current: 41, added: 1, deleted: 0, rewritten: 0 });
  const rewritten = man([...many(40).slice(15), ...many(15).map(([, mid], i) => [`enc${i}`, mid] as [string, string])]);
  assert.deepEqual(compare(prev, rewritten), { previous: 40, current: 40, added: 0, deleted: 0, rewritten: 15 });
  assert.deepEqual(compare(prev, man(many(40).slice(20))), { previous: 40, current: 20, added: 0, deleted: 20, rewritten: 0 });
});

test("anomaly thresholds", () => {
  assert.equal(anomaly({ previous: 40, current: 40, added: 0, deleted: 0, rewritten: 15 }, 30), "mass_rewrite");
  assert.equal(anomaly({ previous: 40, current: 20, added: 0, deleted: 20, rewritten: 0 }, 30), "mass_deletion");
  assert.equal(anomaly({ previous: 40, current: 35, added: 0, deleted: 5, rewritten: 0 }, 30), null);
  assert.equal(anomaly({ previous: 10, current: 0, added: 0, deleted: 10, rewritten: 0 }, 30), null, "tiny mailboxes don't alert");
});

test("mbox entries escape From lines", () => {
  const e = mboxEntry(Buffer.from("Subject: x\r\n\r\nFrom here on\r\n"), "MAILER-DAEMON", new Date(Date.UTC(2025, 2, 3, 10)), "INBOX").toString();
  assert.match(e, /^From MAILER-DAEMON Mon Mar 03 10:00:00 2025\nX-SampMail-Folder: INBOX\n/);
  assert.ok(e.includes("\n>From here on\n"));
});
