import { test } from "node:test";
import assert from "node:assert/strict";
import { blueprintSteps, understand } from "../../src/workspace/setup.js";
import { BLUEPRINTS } from "../../src/workspace/blueprints.js";

const kinds = (s: { kind: string }[]) => s.map((x) => x.kind);

test("the master spec's example: ten employee emails and a website connected for OTP", () => {
  const u = understand("I want to create ten employee emails and connect my website for OTP verification.");
  assert.equal(u.steps.filter((s) => s.kind === "mailbox").length, 10);
  const mod = u.steps.find((s) => s.kind === "module")!;
  assert.equal(mod.slug, "otp"); assert.equal(mod.key, true); assert.equal(mod.fromLocal, "verify");
  assert.equal(u.domain, null);
  assert.match(u.notes[0], /Which domain/);
});

test("domains, named people, shared inboxes, newsletters and industries", () => {
  const u = understand("Set up frequentresearch.com with mailboxes for Anita Rao, Ravi and Meena, a support inbox, and a monthly newsletter for our panel");
  assert.equal(u.domain, "frequentresearch.com");
  assert.equal(u.steps[0].kind, "domain");
  assert.deepEqual(u.steps.filter((s) => s.kind === "mailbox").map((s) => [s.localPart, s.name]), [["anita", "Anita Rao"], ["ravi", "Ravi"], ["meena", "Meena"]]);
  assert.deepEqual(u.steps.filter((s) => s.kind === "inbox").map((s) => s.localPart), ["support"]);
  assert.ok(kinds(u.steps).includes("list"));
  assert.equal(u.industry, "market-research");
  const e = understand("create sales@acme.in and hr@acme.in as shared team inboxes, plus kunal@acme.in");
  assert.equal(e.domain, "acme.in");
  assert.deepEqual(e.steps.filter((s) => s.kind === "inbox").map((s) => s.localPart), ["sales", "hr"]);
  assert.deepEqual(e.steps.filter((s) => s.kind === "mailbox").map((s) => s.localPart), ["kunal"]);
  assert.equal(understand("hello there").steps.length, 0);
  assert.equal(understand("create 200 mailboxes").steps.length, 50);
});

test("every blueprint becomes a plan", () => {
  assert.equal(BLUEPRINTS.length, 10);
  for (const b of BLUEPRINTS) {
    const s = blueprintSteps(b);
    assert.ok(s.some((x) => x.kind === "industry" && x.industry === b.id), b.id);
    assert.equal(new Set(s.map((x) => x.id)).size, s.length);
  }
});
