import { test } from "node:test";
import assert from "node:assert/strict";
import { render, variablesIn } from "../../src/mailer/render.js";

test("variables are found across subject, HTML and text", () => {
  assert.deepEqual(variablesIn("Code {{ code }}", "<p>{{name}}</p>", "{{code}} {{expires_minutes}}"), ["code", "expires_minutes", "name"]);
});

test("HTML values are escaped, text values aren't, and subjects can't inject headers", () => {
  const r = render({ subject: "Hi {{name}}", html: "<b>{{name}}</b>", text_body: "Hi {{name}}" }, { name: "<a href='x'>&\r\nBcc: evil@x" });
  assert.equal(r.html, "<b>&lt;a href=&#39;x&#39;&gt;&amp;\r\nBcc: evil@x</b>");
  assert.equal(r.text, "Hi <a href='x'>&\r\nBcc: evil@x");
  assert.ok(!/[\r\n]/.test(r.subject));
});
