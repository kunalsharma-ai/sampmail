/**
 * Browser test of the HTML mail editor in My Email: the ribbon (font, size, bold, colour, highlight, bullets, centre,
 * link, table, picture), an HTML signature with a logo, Reply / Reply all / Forward keeping the original formatted
 * under a From / Sent / To / Subject block, drafts keeping their formatting, and what reaches the SMTP sink
 * (multipart/alternative with a text part, inline cid: picture, nothing unsafe from the quoted mail).
 *   WEB_URL=http://127.0.0.1:8766/ DATABASE_URL=postgres://… IMAP_PORT=… MAIL_DIR=/tmp/mail node e2e/live-html-editor.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync, existsSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL || !process.env.IMAP_PORT) throw new Error("set DATABASE_URL and IMAP_PORT");
const fail = (m) => { throw new Error(m); };
// A 4×4 red PNG (the "logo") and a 2×2 blue PNG (a picture in the message).
const LOGO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8CAB+GTG8HSALfKY52fTcuYAAAAAElFTkSuQmCC", "base64");
const PIC = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGNgYPj/n4GBgYEBAA0EAf+pWbfRAAAAAElFTkSuQmCC", "base64");

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|about:srcdoc|Content Security Policy/.test(m.text())) errs.push(m.text()); });
const tracked = []; p.on("request", (r) => { if (r.url().startsWith("https://images.partner.example/")) tracked.push(r.url()); });
await p.route("https://images.partner.example/**", (r) => r.fulfill({ status: 200, contentType: "image/gif", body: Buffer.from("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==", "base64") }));
const shot = async (n) => { await p.waitForTimeout(600); return p.screenshot({ path: `${OUT}/${n}.png` }); };
const sinkFor = (rcpt, marker) => existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.startsWith(`${rcpt}.`)).map((f) => readFileSync(`${MAIL_DIR}/${f}`, "utf8")).find((s) => s.includes(marker)) : undefined;
const waitSink = async (rcpt, marker) => { for (let i = 0; i < 40; i++) { const s = sinkFor(rcpt, marker); if (s) return s; await p.waitForTimeout(250); } fail(`nothing reached ${rcpt} with ${marker}`); };
/** Selects the text `s` inside the editor `sel`. */
const select = (sel, s) => p.evaluate(([sel, s]) => {
  const root = document.querySelector(sel); const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) { const i = n.data.indexOf(s); if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + s.length); const x = getSelection(); x.removeAllRanges(); x.addRange(r); document.dispatchEvent(new Event("selectionchange")); return true; } }
  return false;
}, [sel, s]);
const ribbon = (name) => p.click(`.html-editor >> role=button[name='${name}']`);

// Account, organisation, verified domain and a mailbox.
await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Anita Rao"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]);
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.check("text=I'll type one");
await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${ADDRESS} created.`);

// A formatted message arrives, with a tracking picture and a script.
const imap = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ADDRESS, pass: PW }, logger: false });
await imap.connect();
await imap.append("INBOX", `From: Meera Shah <meera@partner.example>\r\nTo: ${ADDRESS}\r\nCc: Ops Team <ops@partner.example>\r\nSubject: Q4 fieldwork plan\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <plan-${RUN}@partner.example>\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hi Anita,</p><p>The plan is <span style="color:#00b050"><b>approved</b></span>:</p><ul><li>Delhi 400</li><li>Pune 300</li></ul><img src="https://images.partner.example/track.gif?u=anita" alt=""><img src="x" onerror="parent.document.title='pwned'"><script>parent.document.title='pwned'</script>\r\n`);
await imap.logout();

await p.goto(base + "#inbox"); await p.waitForSelector("text=Open your mailbox");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=navigation[name=Folders]");

// 1. HTML signature with a bold name, a colour and a logo.
await p.click("role=button[name='Mail settings']"); await p.waitForSelector("text=Mailbox settings");
await p.click("#sig-text"); await p.keyboard.type("Anita Rao"); await p.keyboard.press("Enter"); await p.keyboard.type("Research Lead, Frequent Research");
await select("#sig-text", "Anita Rao"); await ribbon("Bold");
await select("#sig-text", "Frequent Research"); await ribbon("Font colour"); await p.click(".rb-pop >> role=button[name='#315cf5']");
await p.click("#sig-text"); await p.keyboard.press("Control+End"); await p.keyboard.press("Enter");
await p.click("[data-editor='sig-text'] >> role=tab[name='Insert']");
await p.setInputFiles("#sig-text-pic", { name: "logo.png", mimeType: "image/png", buffer: LOGO });
await p.waitForSelector("#sig-text img");
await shot("he1-signature");
await p.click("text=Save signature"); await p.waitForSelector("text=Signature saved.");
const sigRow = (await db.query("SELECT s.signature, s.signature_html FROM mailbox_settings s JOIN mailboxes m ON m.id = s.mailbox_id WHERE m.address = $1", [ADDRESS])).rows[0];
if (!sigRow?.signature_html || !/<b>Anita Rao<\/b>|font-weight:\s*bold/.test(sigRow.signature_html) || !sigRow.signature_html.includes("data:image/png")) fail("signature HTML not saved: " + JSON.stringify(sigRow));
if (!sigRow.signature.includes("Research Lead")) fail("no text copy of the signature: " + sigRow.signature);
await p.click("role=button[name='Mail settings']");

// 2. A new message using the ribbon.
await p.click("role=button[name=Write]"); await p.waitForSelector("#c-body img");
if (!(await p.innerText("#c-body")).includes("Research Lead")) fail("signature missing in a new message");
await p.fill("#c-to", "meera@partner.example"); await p.fill("#c-subject", `Formatted update ${RUN}`);
await p.click("#c-body"); await p.keyboard.press("Control+Home");
await p.keyboard.type("Fieldwork update"); await p.keyboard.press("Enter");
await p.keyboard.type("Delhi is done"); await p.keyboard.press("Enter"); await p.keyboard.type("Pune starts Monday"); await p.keyboard.press("Enter");
await p.keyboard.type("Budget: see the portal");
// Heading size and centred, bullets, highlight, link.
await select("#c-body", "Fieldwork update"); await p.selectOption(".html-editor >> select[aria-label='Font size']", "18"); await ribbon("Center"); await ribbon("Bold");
await select("#c-body", "Delhi is done"); await ribbon("Bullets");
await select("#c-body", "Pune starts Monday"); await ribbon("Bullets");
await select("#c-body", "Delhi"); await ribbon("Highlight"); await p.click(".rb-pop >> role=button[name='#ffff00']");
await select("#c-body", "Monday"); await p.selectOption(".html-editor >> select[aria-label='Font']", "Georgia"); await ribbon("Italic");
await select("#c-body", "the portal"); await p.keyboard.press("Control+k"); await p.fill("role=textbox[name='Web address or email']", "portal.frequentresearch.example/q4"); await p.click("role=button[name='Insert link']");
// A 2×3 table and a picture.
await p.click("#c-body"); await p.evaluate(() => { const el = document.querySelector("#c-body"); const t = [...el.querySelectorAll("div")].find((d) => d.textContent.includes("Budget")); const r = document.createRange(); r.selectNodeContents(t); r.collapse(false); getSelection().removeAllRanges(); getSelection().addRange(r); });
await p.keyboard.press("Enter");
await ribbon("Table"); await p.click("role=button[name='2 by 3 table']");
await p.keyboard.type("City"); await p.keyboard.press("Tab"); // Tab outside lists moves to the next cell
await p.click("[data-editor='c-body'] >> role=tab[name='Insert']");
await p.setInputFiles("#c-body-pic", { name: "chart.png", mimeType: "image/png", buffer: PIC });
await p.waitForFunction(() => document.querySelectorAll("#c-body img").length >= 2);
await p.click("[data-editor='c-body'] >> role=tab[name='Format text']");
await shot("he2-compose");
// The HTML view shows the code and edits it.
await p.click("role=button[name=/HTML/]"); await p.waitForSelector("role=textbox[name='HTML code']");
const code = await p.inputValue("role=textbox[name='HTML code']");
if (!code.includes("<table") || !code.includes("<ul>") || !code.includes("18pt")) fail("HTML view doesn't show the formatting: " + code.slice(0, 400));
await shot("he3-html-view");
await p.click("role=button[name=/HTML/]"); await p.waitForSelector("#c-body table");
await p.click("role=dialog >> role=button[name='Send']"); await p.waitForSelector("text=Sent.");
const sent = await simpleParser(await waitSink("meera@partner.example", `Formatted update ${RUN}`));
const html = sent.html || "", text = sent.text || "";
if (!/font-size:\s*18pt/.test(html)) fail("size missing");
if (!/text-align:\s*center/.test(html)) fail("centre missing");
const plain = (h) => h.replace(/<[^>]+>/g, "");
if (!/<ul>[\s\S]*<li>[\s\S]*<li>[\s\S]*<\/ul>/.test(html) || !/Delhi is done/.test(plain(html.match(/<ul>[\s\S]*<\/ul>/)?.[0] ?? "")) || !/Pune starts Monday/.test(plain(html.match(/<ul>[\s\S]*<\/ul>/)?.[0] ?? ""))) fail("bullets missing: " + html);
if (!/background-color:\s*(rgb\(255, 255, 0\)|#ffff00|yellow)/i.test(html)) fail("highlight missing");
if (!/Georgia/.test(html) || !/<i>Monday<\/i>|font-style:\s*italic/.test(html)) fail("font / italic missing");
if (!html.includes('href="https://portal.frequentresearch.example/q4"')) fail("link missing");
if (!/<table[^>]*border-collapse:\s*collapse[\s\S]*<td[^>]*border:\s*1px solid[^>]*>City</.test(html)) fail("table (with borders, City in the first cell) missing: " + html);
if (!/font-family:Calibri/.test(html)) fail("default font missing");
const inline = sent.attachments.filter((a) => a.contentDisposition === "inline" && a.cid);
if (inline.length !== 2 || !inline.some((a) => a.content.equals(PIC)) || !inline.some((a) => a.content.equals(LOGO))) fail("pictures should travel as 2 inline attachments: " + sent.attachments.map((a) => `${a.filename}:${a.contentDisposition}`).join(","));
const raw = sinkFor("meera@partner.example", `Formatted update ${RUN}`);
const withCids = (await simpleParser(raw, { keepCidLinks: true })).html || "";
if (/data:image/.test(withCids) || (withCids.match(/src="cid:/g) ?? []).length !== 2) fail("pictures should be cid: references, not data: URLs");
if (!text.includes("Fieldwork update") || !/Delhi is done/.test(text) || !text.includes("Research Lead")) fail("text part missing: " + text);

// 3. Reply all: the original stays formatted underneath (pictures load only once sent), nothing runs.
await p.click("role=button[name=/Meera Shah: Q4 fieldwork plan/]"); await p.waitForSelector("role=region[name=Message]");
tracked.length = 0;
await p.click("role=button[name='Reply all']"); await p.waitForSelector("#c-body");
const reply = await p.innerText("#c-body");
if (!/From:\s*Meera Shah <meera@partner\.example>/.test(reply) || !/Sent:/.test(reply) || !/Cc:\s*Ops Team/.test(reply) || !/Subject:\s*Q4 fieldwork plan/.test(reply)) fail("reply header block: " + reply);
if (!(await p.locator("#c-body li", { hasText: "Pune 300" }).count()) || !(await p.locator("#c-body b", { hasText: "approved" }).count())) fail("original formatting lost in the reply");
if (!(await p.innerHTML("#c-body")).includes("data-sm-src")) fail("the tracking picture should be parked");
if (tracked.length) fail("the tracking picture loaded while replying");
if (await p.title() === "pwned" || /onerror|<script/i.test(await p.innerHTML("#c-body"))) fail("unsafe content got into the editor");
await p.click("#c-body"); await p.keyboard.press("Control+Home"); await p.keyboard.type("Thanks Meera, starting Monday.");
await select("#c-body", "starting Monday"); await ribbon("Underline");
await shot("he4-reply-all");
await p.click("role=dialog >> role=button[name='Send']"); await p.waitForSelector("text=Sent.");
const r1 = await simpleParser(await waitSink("ops@partner.example", "Re: Q4 fieldwork plan"));
if (!/<u>starting Monday<\/u>|text-decoration(-line)?:\s*underline/.test(r1.html || "")) fail("reply formatting missing");
if (!/Pune 300/.test(r1.html || "") || !(r1.html || "").includes('src="https://images.partner.example/track.gif?u=anita"')) fail("quoted original (with its picture) missing in the sent reply");
if (/onerror|<script/i.test(r1.html || "")) fail("unsafe content was sent");
if (!/> ?Pune 300|Pune 300/.test(r1.text || "")) fail("reply text part");

// 4. Forward, saved as a draft, then reopened with its formatting.
await p.click("role=navigation[name=Folders] >> text=Inbox"); await p.click("role=button[name=/Meera Shah: Q4 fieldwork plan/]");
await p.click("role=region[name=Message] >> role=button[name=Forward]"); await p.waitForSelector("#c-body");
if (!/Subject:\s*Q4 fieldwork plan/.test(await p.innerText("#c-body"))) fail("forward header block");
await p.fill("#c-to", "ravi@partner.example");
await p.click("#c-body"); await p.keyboard.press("Control+Home"); await p.keyboard.type("FYI, see the plan below.");
await select("#c-body", "FYI"); await ribbon("Bold");
await p.click("role=button[name='Save draft']"); await p.waitForTimeout(800);
await p.click("role=button[name='Close']").catch(() => p.click("role=button[name='Close without sending']"));
await p.click("role=navigation[name=Folders] >> text=Drafts"); await p.click("role=button[name=/Fwd: Q4 fieldwork plan/]");
await p.click("role=button[name='Edit draft']"); await p.waitForSelector("#c-body");
const bold = "#c-body :is(b, strong, span[style*='font-weight: bold'], span[style*='font-weight:bold'], span[style*='font-weight: 700'])";
if (!(await p.locator(bold, { hasText: "FYI" }).count()) || !(await p.locator("#c-body li", { hasText: "Delhi 400" }).count())) fail("draft lost its formatting: " + await p.innerHTML("#c-body"));
await shot("he5-forward-draft");
await p.click("role=dialog >> role=button[name='Send']"); await p.waitForSelector("text=Sent.");
const f1 = await simpleParser(await waitSink("ravi@partner.example", "Fwd: Q4 fieldwork plan"));
if (!/<b>FYI<\/b>|font-weight/.test(f1.html || "") || !/Delhi 400/.test(f1.html || "")) fail("forward content");

await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live HTML editor flow OK");
