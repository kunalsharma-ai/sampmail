import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sampledgeDocs } from "../../src/mailer/sampledge.docs.js";
import { buildTemplate, SAMPLEDGE } from "../../src/mailer/sampledge.catalogue.js";

test("the checked-in Sampledge guides match the catalogue (run npm run docs:sampledge -w @sampmail/core-api)", () => {
  const dir = resolve(process.cwd(), "../../docs/sampledge");
  for (const [name, body] of Object.entries(sampledgeDocs())) assert.equal(readFileSync(resolve(dir, name), "utf8"), body, `docs/sampledge/${name} is out of date`);
});

test("catalogue: unique ids, slugs and template names; every product has sign-in templates", () => {
  assert.equal(new Set(SAMPLEDGE.map((p) => p.id)).size, SAMPLEDGE.length);
  assert.equal(new Set(SAMPLEDGE.map((p) => p.slug)).size, SAMPLEDGE.length);
  for (const p of SAMPLEDGE) {
    assert.match(p.id, /^[a-z0-9][a-z0-9-]{1,40}$/);
    assert.equal(new Set(p.templates.map((t) => t.slug)).size, p.templates.length, p.id);
    assert.ok(p.hourlyLimit <= p.dailyLimit, p.id);
    for (const s of ["verify-email", "password-reset"]) assert.ok(p.templates.some((t) => t.slug === s), `${p.id} has ${s}`);
    for (const t of p.templates) {
      const b = buildTemplate(p, t);
      assert.ok(b.subject.length <= 200 && !/[\r\n]/.test(b.subject), `${p.id}/${t.slug} subject`);
      assert.doesNotMatch(b.html, /<script|javascript:/i);
      if (t.kind === "otp") assert.match(b.html + b.text, /\{\{code\}\}/);
    }
  }
});
