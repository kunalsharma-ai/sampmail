/** HTML from the My Email editor: cleaned before sending, pictures become inline attachments, a text part is made. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanMailHtml, inlineImages, textFromHtml } from "../../src/webmail/html.js";

test("keeps formatting mail apps show, drops anything that runs", () => {
  const out = cleanMailHtml(`<div style="font-family:Calibri;font-size:11pt"><b>Hi</b> <span style="color:#c00000;font-size:14pt">team</span>
    <table style="border-collapse:collapse"><tr><td style="border:1px solid #a6a6a6" colspan="2">cell</td></tr></table>
    <ul><li>one</li></ul><a href="https://example.com" onclick="steal()">link</a><a href="javascript:alert(1)">bad</a>
    <img src="x" onerror="alert(1)"><script>alert(1)</script><iframe src="https://evil"></iframe><form><input></form></div>`);
  for (const keep of ["<b>Hi</b>", "font-size:14pt", "color:#c00000", "<table", "colspan=\"2\"", "<li>one</li>", "href=\"https://example.com\""]) assert.ok(out.includes(keep), keep);
  for (const gone of ["onclick", "onerror", "<script", "alert(1)</script", "<iframe", "<form", "<input", "javascript:"]) assert.ok(!out.includes(gone), gone);
});

test("only pictures may be data: URLs", () => {
  assert.ok(cleanMailHtml(`<img src="data:image/png;base64,iVBORw0KGgo=">`).includes("data:image/png;base64"));
  assert.ok(!cleanMailHtml(`<img src="data:text/html;base64,PHNjcmlwdD4=">`).includes("data:text"));
  assert.ok(!cleanMailHtml(`<a href="data:text/html,hi">x</a>`).includes("data:"));
});

test("pictures in the editor become cid: inline attachments", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
  const { html, images } = inlineImages(`<p>Logo</p><img alt="logo" src="data:image/png;base64,${png}"><img src='data:image/jpeg;base64,${png}'>`, "example.com");
  assert.equal(images.length, 2);
  assert.match(images[0].cid, /@example\.com$/);
  assert.equal(images[0].contentType, "image/png"); assert.equal(images[1].filename, "image2.jpg");
  assert.deepEqual(images[0].content, Buffer.from(png, "base64"));
  assert.ok(html.includes(`src="cid:${images[0].cid}"`) && html.includes(`src='cid:${images[1].cid}'`));
  assert.ok(!html.includes("data:"));
});

test("the text part keeps lists and quotes readable", () => {
  const text = textFromHtml(`<div>Hello <b>Meera</b></div><ul><li>Fieldwork</li><li>Report</li></ul><blockquote>Earlier mail</blockquote>`);
  assert.match(text, /Hello MEERA|Hello Meera/);
  assert.match(text, /\* Fieldwork/); assert.match(text, /> Earlier mail/);
});
