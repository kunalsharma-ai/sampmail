import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTemplate, fill, renderHtml, renderText, variablesIn, type Template } from "./index.ts";

const t: Template = {
  name: "OTP", subject: "Your code, {{first_name}}", preheader: "Expires in 5 minutes",
  blocks: [
    { id: "h", type: "header", brand: "MyFrequentRewards", color: "#315CF5" },
    { id: "o", type: "otp", code: "{{code}}", minutes: 5 },
    { id: "f", type: "footer", text: "Sent by MFR", unsubscribe: false },
  ],
};

test("fill replaces known variables and keeps unknown ones visible", () => {
  assert.equal(fill("Hi {{first_name}}, {{x}}", { first_name: "Priya" }), "Hi Priya, {{x}}");
});

test("renderHtml escapes user content and uses table layout", () => {
  const html = renderHtml({ ...t, blocks: [{ id: "x", type: "text", text: "<script>alert(1)</script>" }] });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes('role="presentation"'));
});

test("renderHtml blocks non-https links", () => {
  const html = renderHtml({ ...t, blocks: [{ id: "b", type: "button", label: "Go", url: "javascript:alert(1)", color: "#000" }] });
  assert.ok(!html.includes("javascript:"));
});

test("variables and plain text", () => {
  assert.deepEqual(variablesIn(t), ["code", "first_name"]);
  const txt = renderText(t, { code: "482913" });
  assert.match(txt, /Your code: 482913/);
});

test("checks: marketing needs unsubscribe, images need alt text", () => {
  const issues = checkTemplate({ ...t, blocks: [...t.blocks, { id: "i", type: "image", alt: "", caption: "" }] }, "marketing");
  assert.ok(issues.some((i) => i.message.includes("unsubscribe")));
  assert.ok(issues.some((i) => i.blockId === "i"));
  assert.equal(checkTemplate(t, "transactional").filter((i) => i.level === "error").length, 0);
});

test("pictures: https only, wrapped in a link when given", () => {
  const html = renderHtml({ ...t, blocks: [{ id: "p", type: "image", alt: "Team photo", caption: "", src: "https://cdn.example/a.png", href: "https://fr.example" }] });
  assert.match(html, /<a href="https:\/\/fr\.example"><img src="https:\/\/cdn\.example\/a\.png" alt="Team photo"/);
  const bad = renderHtml({ ...t, blocks: [{ id: "p", type: "image", alt: "x", caption: "", src: "http://x.example/a.png" }] });
  assert.ok(!bad.includes("<img"));
  assert.ok(checkTemplate({ ...t, blocks: [{ id: "p", type: "image", alt: "x", caption: "", src: "http://x.example/a.png" }] }, "transactional").some((i) => i.level === "error" && i.blockId === "p"));
});

test("the footer's unsubscribe link uses only {{unsubscribe_url}}", () => {
  const html = renderHtml({ ...t, blocks: [{ id: "f", type: "footer", text: "Bye", unsubscribe: true }] });
  assert.match(html, /\{\{unsubscribe_url\}\}/);
  assert.ok(!html.includes("preferences_url"));
});
