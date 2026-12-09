import { test } from "node:test";
import assert from "node:assert/strict";
import { searchIntents } from "./intent.ts";
import { guides } from "./guides.ts";

const top = (q: string) => searchIntents(q)[0]?.action.id;

test("plain-language requests map to the right action", () => {
  assert.equal(top("I want to create a new email address."), "create-email");
  assert.equal(top("How do I send an OTP from my website?"), "transactional");
  assert.equal(top("Why is my domain verification failing?"), "add-domain");
  assert.equal(top("How can I increase my mailbox storage?"), "storage");
  assert.equal(top("Where do I change my mailbox password?"), "password");
  assert.equal(top("send a newsletter to all customers"), "campaign");
  assert.equal(top("Why are my emails not being delivered?"), "delivery");
  assert.equal(top("customer says the OTP was not received"), "delivery");
});

test("empty and unrelated queries return nothing", () => {
  assert.deepEqual(searchIntents(""), []);
  assert.deepEqual(searchIntents("zzzz qqqq"), []);
});

test("every guide has all mandatory SampGuide sections", () => {
  for (const g of guides) {
    for (const k of ["what", "why", "where", "when", "who", "example", "result", "safety"] as const) {
      assert.ok(g[k] && g[k].length > 5, `${g.id} missing ${k}`);
    }
    assert.ok(g.how.length > 0, `${g.id} missing how`);
    assert.ok(g.requirements.length > 0, `${g.id} missing requirements`);
  }
  const ids = guides.map((g) => g.id);
  assert.equal(new Set(ids).size, ids.length, "guide ids are unique");
});
