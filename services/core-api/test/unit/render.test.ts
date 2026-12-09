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

test("htmlToText keeps words, line breaks and link targets, drops styles", async () => {
  const { htmlToText } = await import("../../src/mailer/render.js");
  const t = htmlToText('<html><head><style>p{color:red}</style></head><body><p>Hi Anita,</p><p>Your code is <b>482913</b>.</p><a href="https://mfr.example/verify">Verify</a><br>Thanks &amp; regards</body></html>');
  assert.equal(t, "Hi Anita,\nYour code is 482913.\nVerify (https://mfr.example/verify)\nThanks & regards");
});
