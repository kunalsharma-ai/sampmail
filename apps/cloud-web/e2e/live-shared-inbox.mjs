/**
 * Browser test of shared inboxes against a running Core API (RELAY_INBOUND_TOKEN set) and e2e/smtp-sink.mjs as the
 * relay: add support@ for a verified domain, deliver mail the way Postfix would, then assign, tag, note and reply in the
 * app, check the reply reached the relay with thread headers, and bring the customer's answer back into the thread.
 *   WEB_URL=… API_URL=… DATABASE_URL=… MAIL_DIR=/tmp/mail RELAY_TOKEN=… node e2e/live-shared-inbox.mjs
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const MailComposer = require("nodemailer/lib/mail-composer");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
const TOKEN = process.env.RELAY_TOKEN ?? fail("set RELAY_TOKEN to the API's RELAY_INBOUND_TOKEN");
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `help${RUN}.example`, SUPPORT = `support@${DOMAIN}`, CUSTOMER = `rohit${RUN}@gmail.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
function fail(m) { throw new Error(m); }
const mails = (rcpt) => existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.startsWith(`${rcpt}.`)).sort().map((f) => readFileSync(`${MAIL_DIR}/${f}`, "utf8")) : [];
const until = async (fn, what, ms = 40_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 500)); } fail(`timed out: ${what}`); };
const header = (raw, name) => new RegExp(`^${name}: *(.*)$`, "mi").exec(raw.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " "))?.[1];
const compose = (o) => new Promise((res, rej) => new MailComposer(o).compile().build((e, b) => (e ? rej(e) : res(b))));
const deliver = async (o) => { const r = await fetch(`${API}/v1/relay/shared?rcpt=${encodeURIComponent(SUPPORT)}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "message/rfc822" }, body: await compose(o) }); if (r.status !== 200) fail(`relay ${r.status} ${await r.text()}`); return r.json(); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|ERR_/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => d.accept());
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]); await db.end();

// 1. Add support@ in the app.
await p.goto(base + "#inbox"); await p.click("role=tab[name='Shared inboxes']"); await p.waitForSelector("text=No shared inboxes yet");
await p.click("text=Add shared inbox"); await p.fill("#si-name", "MFR Support"); await p.click("role=button[name='Add inbox']");
await p.waitForSelector(`text=${SUPPORT}`); await p.waitForSelector("text=Nothing open.");
await p.click("role=button[name='Inbox settings']"); await p.fill("#is-sig", "MFR Support team"); await p.click("role=button[name=Save]"); await p.waitForSelector("text=Inbox settings saved.");

// 2. Mail arrives through the relay.
const first = await deliver({ from: `Rohit K <${CUSTOMER}>`, to: SUPPORT, subject: "Points not credited for survey FR-2291", messageId: `<q1-${RUN}@gmail.example>`,
  text: "I completed survey FR-2291 on 7 Dec but my 120 points still aren't showing.",
  html: "<p>I completed survey <b>FR-2291</b> on 7 Dec but my 120 points still aren't showing.</p><p><img src=\"https://tracker.example/open.gif\" alt=\"\"></p>",
  attachments: [{ filename: "screenshot.png", content: Buffer.from("png-bytes"), contentType: "image/png" }] });
await p.click("role=button[name=Refresh]");
await p.waitForSelector("role=region[name=Conversations] >> text=Points not credited for survey FR-2291");
await p.waitForSelector("role=region[name=Conversations] >> .chip:has-text('Needs reply')");
await p.click("role=region[name=Conversations] >> text=Rohit K");
await p.waitForSelector("text=Pictures from the internet are hidden");
await p.waitForSelector("role=button[name='Download screenshot.png']");
const frame = p.frameLocator("iframe[title='Message from Rohit K']");
await frame.locator("text=FR-2291").first().waitFor();

// 3. Assign, tag, note, reply.
await p.selectOption("role=combobox[name='Assigned to']", { label: "Kunal Sharma (me)" }); await p.waitForSelector("text=Assigned to Kunal Sharma.");
await p.fill("role=textbox[name='Add tag']", "Points"); await p.press("role=textbox[name='Add tag']", "Enter"); await p.waitForSelector("role=button[name='Remove tag Points']");
await p.click("role=tab[name='Internal note']"); await p.fill("role=textbox[name='Internal note']", "Checked Samptrek: in quality review."); await p.click("role=button[name='Add note']");
await p.waitForSelector("text=Internal note · the customer can't see this");
await p.click("role=tab[name='Reply to customer']"); await p.fill("role=textbox[name=Reply]", "Hi Rohit,\n\nYour points are in quality review and will show by 10 Dec.");
await p.click("role=button[name='Send reply']"); await p.waitForSelector("text=Reply sent.");
await until(() => mails(CUSTOMER).length === 1, "reply at the relay");
const out = mails(CUSTOMER)[0];
if (!header(out, "From").includes(SUPPORT)) fail("from " + header(out, "From"));
if (header(out, "In-Reply-To") !== `<q1-${RUN}@gmail.example>`) fail("in-reply-to " + header(out, "In-Reply-To"));
if (!/MFR Support team/.test(out)) fail("signature missing");
await p.waitForSelector("role=list[name=Messages] >> .chip:has-text('Handed over')", { timeout: 20_000 });
await shot("s1-conversation");

// 4. The customer answers: back in the same conversation, open again.
const ours = header(out, "Message-ID");
const back = await deliver({ from: CUSTOMER, to: SUPPORT, subject: "Re: Points not credited for survey FR-2291", inReplyTo: ours, references: [`<q1-${RUN}@gmail.example>`, ours], text: "Thanks, I'll check on the 10th." });
if (back.conversation !== first.conversation) fail("answer started a new conversation");
await p.click("role=button[name=Refresh]");
await p.click("role=region[name=Conversations] >> text=Rohit K");
await p.waitForSelector("text=Thanks, I'll check on the 10th.");
if ((await p.inputValue("role=combobox[name=Status]")) !== "open") fail("not reopened");

// 5. Start a new email from the inbox.
await p.click("role=button[name='New email']"); await p.fill("#nc-to", `priya${RUN}@mail.example`); await p.fill("#nc-subject", "Your voucher"); await p.fill("#nc-text", "Hi Priya, your voucher is on its way.");
await p.click("role=form[name='New email'] >> role=button[name=Send]"); await p.waitForSelector(`text=Sent from ${SUPPORT}.`);
await until(() => mails(`priya${RUN}@mail.example`).length === 1, "new email at the relay");
await p.waitForSelector("role=region[name=Conversations] >> text=Your voucher");
await shot("s2-list");

// 6. Mobile.
await p.click("role=region[name=Conversations] >> text=Rohit K"); await p.waitForSelector("text=Thanks, I'll check on the 10th.");
await p.setViewportSize({ width: 390, height: 844 });
await p.waitForSelector("role=button[name=Conversations]");
await shot("s3-mobile");
if (errs.length) fail("console errors: " + errs.join(" | "));
await b.close();
console.log("live-shared-inbox: ok");
