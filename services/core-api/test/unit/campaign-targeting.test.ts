import { test } from "node:test";
import assert from "node:assert/strict";
import { ruleProblem, segmentSql } from "../../src/campaigns/segments.js";
import { addTracking } from "../../src/campaigns/tracking.js";
import { pickWinner, versionFor } from "../../src/campaigns/campaigns.js";

test("segments: rules become parameterised SQL; values never enter the SQL text", () => {
  const params: unknown[] = ["list"];
  const sql = segmentSql({ match: "all", rules: [
    { type: "field", field: "attribute", attribute: "country", op: "is", value: "India'; DROP TABLE x;--" },
    { type: "field", field: "email_domain", op: "contains", value: "50%_off" },
    { type: "activity", activity: "opened", days: 30, negate: false },
    { type: "list", listId: "00000000-0000-4000-8000-000000000000", member: false },
    { type: "field", field: "attribute", attribute: "age", op: "greater_than", value: "30" },
  ] }, params);
  assert.ok(!sql.includes("DROP") && !sql.includes("India"));
  assert.match(sql, /^\(.* AND .* AND .* AND NOT EXISTS .* AND .*\)$/s);
  assert.deepEqual(params, ["list", "country", "India'; DROP TABLE x;--", "%50\\%\\_off%", 30, "00000000-0000-4000-8000-000000000000", "age", 30]);
  assert.equal(segmentSql({ match: "any", rules: [] }, []), "TRUE");
  assert.match(segmentSql({ match: "any", rules: [{ type: "added", days: 7, negate: false }, { type: "field", field: "name", op: "is_set" }] }, []), / OR /);
});

test("segments: rules that can't work are explained", () => {
  assert.match(ruleProblem({ match: "all", rules: [{ type: "field", field: "attribute", op: "is", value: "x" }] })!, /choose which field/);
  assert.match(ruleProblem({ match: "all", rules: [{ type: "field", field: "name", op: "is" }] })!, /enter a value/);
  assert.match(ruleProblem({ match: "all", rules: [{ type: "field", field: "name", op: "less_than", value: "abc" }] })!, /numbers/);
  assert.equal(ruleProblem({ match: "all", rules: [{ type: "field", field: "name", op: "is_not_set" }] }), null);
});

test("tracking: links go through the signed redirect, unsubscribe and mailto links don't, and a pixel is added", () => {
  const secret = Buffer.alloc(32, 1), messageId = "11111111-2222-4333-8444-555555555555";
  const unsub = "https://api.example/v1/unsubscribe/abc";
  const html = `<html><body><p><a href="https://shop.example/a?x=1&amp;y=2">Shop</a> <a class="b" href='mailto:x@y.example'>Mail</a> <a href="${unsub}">Unsubscribe</a></p></body></html>`;
  const out = addTracking(html, { base: "https://api.example", secret, messageId, skip: [unsub] });
  assert.match(out, /href="https:\/\/api\.example\/v1\/t\/c\/11111111-2222-4333-8444-555555555555\.[A-Za-z0-9_-]{22}\?u=https%3A%2F%2Fshop\.example%2Fa%3Fx%3D1%26y%3D2&amp;s=[A-Za-z0-9_-]{16}"/);
  assert.ok(out.includes("href='mailto:x@y.example'") && out.includes(`href="${unsub}"`));
  assert.match(out, /<img src="https:\/\/api\.example\/v1\/t\/o\/[^"]+\.gif"[^>]*><\/body>/);
});

test("A/B: versions are assigned evenly and stably; the best rate wins, ties go to the earlier version", () => {
  const counts = [0, 0];
  for (let i = 0; i < 2000; i++) counts[versionFor(`c-${i}`, "camp", 2)]++;
  assert.ok(Math.abs(counts[0] - counts[1]) < 200, String(counts));
  assert.equal(versionFor("c-1", "camp", 3), versionFor("c-1", "camp", 3));
  const rows = [{ variant: "A", handed_over: 100, opened: 30, clicked: 5 }, { variant: "B", handed_over: 50, opened: 20, clicked: 2 }];
  assert.equal(pickWinner(rows, "opens", 2).winner, "B");
  assert.equal(pickWinner(rows, "clicks", 2).winner, "A");
  assert.equal(pickWinner([], "clicks", 3).winner, "A");
  assert.equal(pickWinner(rows, "clicks", 3).versions[2].handedOver, 0);
});
