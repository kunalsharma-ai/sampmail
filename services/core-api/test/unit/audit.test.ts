import { test } from "node:test";
import assert from "node:assert/strict";
import { eventHash } from "../../src/audit/audit.service.js";

test("audit hash is chained and independent of key order", () => {
  const base = { org_id: "o", actor_id: "a", action: "x", target: null, at: "2026-12-09T00:00:00.000Z" };
  const h1 = eventHash(null, { ...base, detail: { a: 1, b: 2 } });
  const h2 = eventHash(null, { ...base, detail: { b: 2, a: 1 } });
  assert.deepEqual(h1, h2);
  assert.notDeepEqual(eventHash(h1, { ...base, detail: {} }), eventHash(null, { ...base, detail: {} }));
  assert.notDeepEqual(h1, eventHash(null, { ...base, action: "y", detail: { a: 1, b: 2 } }));
});
