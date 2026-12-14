/**
 * Browser test of My Email (webmail) against a running Core API with WEBMAIL_* set, a Dovecot that reads the
 * API's mail_users view (see services/core-api/test/dovecot.ts) and an SMTP server for sending (e2e/smtp-sink.mjs).
 * The test drops two messages straight into the mailbox over IMAP (IMAP_PORT), then reads, downloads, replies,
 * attaches files, forwards with the original attachment through a saved draft, searches, flags and deletes through
 * the web app, and checks what reached the SMTP sink (MAIL_DIR).
 *   WEB_URL=http://127.0.0.1:8766/ DATABASE_URL=postgres://… IMAP_PORT=… MAIL_DIR=/tmp/mail node e2e/live-webmail.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, readdirSync, readFileSync, existsSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const { ImapFlow } = require("imapflow");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `fr${RUN}.example`, ADDRESS = `anita@${DOMAIN}`, PW = "anita mailbox passphrase";
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL || !process.env.IMAP_PORT) throw new Error("set DATABASE_URL and IMAP_PORT");
const fail = (m) => { throw new Error(m); };

const b = await chromium.launch({ args: ["--no-sandbox"] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const p = await ctx.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
const remoteImageRequests = []; p.on("request", (r) => { if (r.url().startsWith("https://images.partner.example/")) remoteImageRequests.push(r.url()); });
await p.route("https://images.partner.example/**", (r) => r.fulfill({ status: 200, contentType: "image/gif", body: Buffer.from("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==", "base64") }));
const shot = async (n) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png` }); };

// Account, organisation, verified domain and a mailbox (through the app, as in live-mailboxes.mjs).
await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Anita Rao"); await p.fill("#email", `kunal+${RUN}@fr.example`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Frequent Research ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await p.goto(base + "#domains"); await p.fill("#new-domain", DOMAIN); await p.click("text=Add domain"); await p.waitForSelector("text=Ownership not proved");
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
await db.query("UPDATE domains SET verified_at = now() WHERE name = $1", [DOMAIN]); await db.end();
await p.goto(base + "#accounts"); await p.waitForSelector("text=New mailbox");
await p.click("text=New mailbox"); await p.fill("#mb-name", "Anita Rao"); await p.fill("#mb-local", "anita"); await p.check("text=I'll type one");
await p.fill("#mb-pw", PW); await p.click("text=Create mailbox"); await p.waitForSelector(`text=${ADDRESS} created.`);

// Two messages arrive (written straight into the mailbox through Dovecot).
const imap = new ImapFlow({ host: "127.0.0.1", port: Number(process.env.IMAP_PORT), secure: false, auth: { user: ADDRESS, pass: PW }, logger: false });
await imap.connect();
const crlf = (s) => s.replace(/\r?\n/g, "\r\n");
await imap.append("INBOX", crlf(`From: Ravi Kumar <ravi@partner.example>
To: ${ADDRESS}
Subject: Lunch on Friday?
Date: ${new Date(Date.now() - 3600e3).toUTCString()}
Message-ID: <lunch-${RUN}@partner.example>
Content-Type: text/plain; charset=utf-8

Are you free for lunch on Friday?
`));
await imap.append("INBOX", crlf(`From: Meera Shah <meera@partner.example>
To: ${ADDRESS}
Cc: Ops Team <ops@partner.example>
Subject: Invoice 4471 for November
Date: ${new Date().toUTCString()}
Message-ID: <invoice-${RUN}@partner.example>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: text/html; charset=utf-8

<p>Hello Anita,</p><p>Please find the <b>November invoice</b> attached.</p><img src="https://images.partner.example/track.gif?u=anita" alt=""><script>parent.document.title='pwned'</script>
--b1
Content-Type: text/csv; name="invoice-4471.csv"
Content-Disposition: attachment; filename="invoice-4471.csv"

item,amount
Panel fieldwork,125000
--b1--
`));
await imap.logout();

// Open the mailbox.
await p.goto(base + "#inbox"); await p.waitForSelector("text=Open your mailbox"); await shot("w1-mailbox-sign-in");
await p.fill("#wm-address", ADDRESS); await p.fill("#wm-password", "not the password"); await p.click("text=Open mailbox");
await p.waitForSelector("form [role=alert]"); const bad = await p.locator("form [role=alert]").innerText();
if (!/password/i.test(bad)) fail("wrong password message: " + bad);
await p.fill("#wm-password", PW); await p.click("text=Open mailbox");
await p.waitForSelector("role=button[name=/Unread\\. Meera Shah: Invoice 4471/]"); await shot("w2-inbox");

// Read the HTML message: scripts never run, remote pictures stay blocked until asked for.
await p.click("role=button[name=/Meera Shah: Invoice 4471/]");
await p.waitForSelector("text=Pictures from the internet are hidden");
const frame = p.frameLocator("iframe[title=Message]"); await frame.locator("text=November invoice").waitFor();
await p.waitForTimeout(800);
if (remoteImageRequests.length) fail("remote image loaded before Show pictures");
if ((await p.title()) === "pwned") fail("message script ran");
await shot("w3-reading");
const [dl] = await Promise.all([p.waitForEvent("download"), p.click("role=button[name='Download invoice-4471.csv']")]);
if (dl.suggestedFilename() !== "invoice-4471.csv") fail("download name " + dl.suggestedFilename());
const csv = readFileSync(await dl.path(), "utf8"); if (!csv.includes("Panel fieldwork,125000")) fail("attachment content: " + csv);
await p.click("text=Show pictures"); await p.waitForSelector("text=Pictures from the internet are hidden", { state: "detached" });
await p.waitForTimeout(800); if (!remoteImageRequests.length) fail("Show pictures didn't load the picture");

// Reply all, which goes out through SMTP with the mailbox's own login.
await p.click("role=button[name='Reply all']");
await p.waitForSelector("role=dialog[name='Write a message']");
if ((await p.inputValue("#c-to")) !== "meera@partner.example") fail("reply-all To " + await p.inputValue("#c-to"));
if ((await p.inputValue("#c-cc")) !== "ops@partner.example") fail("reply-all Cc " + await p.inputValue("#c-cc"));
if ((await p.inputValue("#c-subject")) !== "Re: Invoice 4471 for November") fail("reply subject");
// The original sits under the reply, Outlook-style; type above it.
if (!/From:.*Meera Shah[\s\S]*Subject: Invoice 4471 for November/.test(await p.innerText("#c-body"))) fail("reply should quote the original under a From/Subject block: " + await p.innerText("#c-body"));
await p.click("#c-body"); await p.keyboard.press("Control+Home"); await p.keyboard.type("Thanks Meera, paying this week.");
await p.setInputFiles("#c-files", { name: "quote.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 quote for Meera") });
await p.waitForSelector("role=button[name='Remove quote.pdf']");
await shot("w4-reply");
await p.click("role=dialog >> role=button[name='Send']"); await p.waitForSelector("text=Sent.");
await p.waitForTimeout(500);
const sinkFor = (rcpt, marker) => existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.startsWith(`${rcpt}.`)).map((f) => readFileSync(`${MAIL_DIR}/${f}`, "utf8")).find((s) => s.includes(marker)) : undefined;
const sent = sinkFor("meera@partner.example", `invoice-${RUN}@partner.example`);
if (!sent) fail("reply didn't reach the SMTP server");
if (!sent.includes(`X-Sink-User: ${ADDRESS}`)) fail("reply wasn't submitted with the mailbox login");
if (!/^In-Reply-To: <invoice-/m.test(sent)) fail("reply has no In-Reply-To");
if (!/filename="?quote\.pdf/.test(sent) || !sent.includes(Buffer.from("%PDF-1.4 quote for Meera").toString("base64"))) fail("reply is missing its attachment");
await p.waitForSelector("role=button[name=/Meera Shah: Invoice 4471/] >> [aria-label=Replied]");

// The copy in Sent.
await p.click("role=navigation[name=Folders] >> text=Sent");
await p.waitForSelector("text=Re: Invoice 4471 for November"); await shot("w5-sent");

// Forward with the original attachment, saved as a draft first, then finished from Drafts.
await p.click("role=navigation[name=Folders] >> text=Inbox"); await p.click("role=button[name=/Meera Shah: Invoice 4471/]");
await p.click("role=region[name=Message] >> role=button[name=Forward]"); await p.waitForSelector("role=button[name='Remove invoice-4471.csv']");
await p.fill("#c-to", "accounts@partner.example");
await p.click("role=button[name='Save draft']"); await p.waitForSelector("text=Draft saved.");
await p.click("role=dialog >> role=button[name=Close]");
await p.click("role=navigation[name=Folders] >> text=Drafts"); await p.click("role=button[name=/Fwd: Invoice 4471/]");
await p.click("role=button[name='Edit draft']"); await p.waitForSelector("role=button[name='Remove invoice-4471.csv']");
if ((await p.inputValue("#c-to")) !== "accounts@partner.example") fail("draft lost its recipient");
await shot("w5b-draft");
await p.click("role=dialog >> role=button[name='Send']"); await p.waitForSelector("text=Sent.");
await p.waitForSelector("text=No messages here.");
await p.waitForTimeout(500);
const fwd = sinkFor("accounts@partner.example", "Fwd: Invoice 4471");
if (!fwd || !/filename="?invoice-4471\.csv/.test(fwd) || !fwd.includes(Buffer.from("item,amount").toString("base64").slice(0, 12))) fail("forward is missing the original attachment");

// Search, flag, mark unread, delete to Trash and for good.
await p.click("role=navigation[name=Folders] >> text=Inbox");
await p.fill("#wm-q", "lunch"); await p.click("role=button[name=Search]");
await p.waitForSelector("role=button[name=/Invoice 4471/]", { state: "detached" }); await p.waitForSelector("role=button[name=/Lunch on Friday/]");
await p.click("role=button[name='Clear search']"); await p.waitForSelector("role=button[name=/Invoice 4471/]");
await p.click("role=button[name=/Lunch on Friday/]"); await p.waitForSelector("text=Are you free for lunch");
await p.click("role=region[name=Message] >> role=button[name=Flag]"); await p.waitForSelector("role=button[name=/Lunch on Friday/] >> [aria-label=Flagged]");
await p.click("role=region[name=Message] >> role=button[name=Delete]"); await p.waitForSelector("text=Moved to Trash.");
await p.waitForSelector("role=button[name=/Lunch on Friday/]", { state: "detached" });
await p.click("role=navigation[name=Folders] >> text=Trash"); await p.click("role=button[name=/Lunch on Friday/]");
await p.click("role=button[name='Delete for good']"); await p.waitForSelector("text=Deleted for good.");
await p.waitForSelector("text=No messages here.");

// Mobile layout, then close the mailbox.
await p.click("role=navigation[name=Folders] >> text=Inbox");
await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(400);
await p.click("role=button[name=/Meera Shah: Invoice 4471/]"); await p.waitForSelector("role=button[name=Back]");
const ovf = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
await shot("w6-mobile");
await p.click("role=button[name=Back]"); await p.setViewportSize({ width: 1440, height: 900 });
await p.click("text=Close mailbox"); await p.waitForSelector("text=Open your mailbox");
const stored = await p.evaluate(() => sessionStorage.getItem("sampmail.webmail"));
if (stored) fail("webmail token left in sessionStorage");

const unexpected = errs.filter((e) => !/status of 4\d\d/.test(e));
await b.close();
if (ovf) fail("horizontal overflow on mobile");
if (unexpected.length) fail("console errors: " + unexpected.join(" | "));
console.log("live webmail flow OK");
