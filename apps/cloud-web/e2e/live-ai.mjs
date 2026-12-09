/**
 * Browser test of the live AI Centre and "Suggest a reply" in shared inboxes, against an API whose AI_BASE_URL points
 * at e2e/ai-stub.mjs (a stand-in for the vLLM model server: fixed answers, not a language model) and e2e/smtp-sink.mjs.
 * Writing help, subject lines, knowledge base, a suggested reply grounded in an article (edited and sent), a summary,
 * usage and turning AI off.
 *   WEB_URL=… API_URL=… DATABASE_URL=… RELAY_TOKEN=… MAIL_DIR=/tmp/mail node e2e/live-ai.mjs
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const MailComposer = require("nodemailer/lib/mail-composer");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
const MAIL_DIR = process.env.MAIL_DIR ?? "/tmp/mail";
function fail(m) { throw new Error(m); }
const TOKEN = process.env.RELAY_TOKEN ?? fail("set RELAY_TOKEN to the API's RELAY_INBOUND_TOKEN");
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `shop${RUN}.example`, SUPPORT = `support@${DOMAIN}`, CUSTOMER = `priya${RUN}@gmail.example`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL");
const until = async (fn, what, ms = 40_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 500)); } fail(`timed out: ${what}`); };
const mails = (rcpt) => existsSync(MAIL_DIR) ? readdirSync(MAIL_DIR).filter((f) => f.startsWith(`${rcpt}.`)).map((f) => readFileSync(`${MAIL_DIR}/${f}`, "utf8")) : [];
const compose = (o) => new Promise((res, rej) => new MailComposer(o).compile().build((e, b) => (e ? rej(e) : res(b))));

if (!(await (await fetch(`${API}/v1/meta`)).json()).ai) fail("the API needs AI_BASE_URL and AI_MODEL (point them at e2e/ai-stub.mjs)");
const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => void d.accept());
const shot = async (n, full = true) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Meera Iyer"); await p.fill("#email", `meera+${RUN}@${DOMAIN}`); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Meera Foods ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");

// Writing assistant.
await p.goto(base + "#ai"); await p.waitForSelector("text=Live · qwen2.5-14b-instruct");
await p.fill("textarea[aria-label=Text]", "tell Priya order 4471 ships Monday, sorry for the delay");
await p.click("form[aria-label='Writing assistant'] button.btn-primary");
await p.waitForSelector("pre[aria-label='Suggested text'] >> text=your order #4471 ships on Monday");
await shot("01-writing-assistant");
await p.click("role=tab[name='Subject lines']"); await p.fill("textarea[aria-label=Text]", "Good news: your order #4471 ships on Monday.");
await p.click("form[aria-label='Writing assistant'] button.btn-primary"); await p.waitForSelector("ul[aria-label='Suggested subject lines'] >> text=Good news about order 4471");
if ((await p.$$("ul[aria-label='Suggested subject lines'] li")).length !== 5) fail("expected 5 subject lines");

// Knowledge base.
await p.click("role=tab[name^='Knowledge base']"); await p.waitForSelector("text=No articles yet.");
await p.click("text=New article");
await p.fill("#kb-title", "Returns and refunds");
await p.fill("#kb-body", "Refunds reach your original payment method within 5 working days of the parcel arriving at our warehouse. Start a return from My Orders on our website.");
await p.fill("#kb-tags", "returns, refunds"); await p.click("text=Add article"); await p.waitForSelector("text=Article added.");
await p.click("text=New article"); await p.fill("#kb-title", "Opening hours"); await p.fill("#kb-body", "Our support team answers Monday to Saturday, 9am to 7pm India time."); await p.click("text=Add article");
await p.fill("input[aria-label='Search articles']", "when will my refund come?"); await p.click("form[role=search] >> text=Search");
await p.waitForSelector("section[aria-label=Articles] >> text=Returns and refunds");
if (await p.isVisible("section[aria-label=Articles] >> text=Opening hours")) fail("search should not match opening hours");
await shot("02-knowledge-base");

// A shared inbox with a customer question.
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const orgId = (await db.query("SELECT id FROM organisations WHERE name = $1", [`Meera Foods ${RUN}`])).rows[0].id;
const call = async (method, path, body) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };
const d = (await call("POST", `/orgs/${orgId}/domains`, { name: DOMAIN })).body;
await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.id]);
const ib = await call("POST", `/orgs/${orgId}/inboxes`, { domainId: d.id, localPart: "support", name: "Meera Foods Support" });
if (ib.status !== 201) fail("inbox " + JSON.stringify(ib.body));
const raw = await compose({ from: `Priya Nair <${CUSTOMER}>`, to: SUPPORT, subject: "Refund for order 4471", messageId: `<r1-${RUN}@gmail.example>`, text: "Hi, I sent the parcel back last week. When will I get my refund?" });
const rr = await fetch(`${API}/v1/relay/shared?rcpt=${encodeURIComponent(SUPPORT)}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "message/rfc822" }, body: raw });
if (rr.status !== 200) fail("relay " + rr.status);

await p.goto(base + "#inbox"); await p.click("role=tab[name='Shared inboxes']");
await p.click("role=region[name=Conversations] >> text=Priya Nair");
await p.click("text=Suggest a reply");
await p.waitForSelector("text=Based on: Returns and refunds");
const suggested = await p.inputValue("textarea[aria-label=Reply]");
if (!suggested.includes("Refunds reach your original payment method within 5 working days")) fail("reply not grounded: " + suggested);
await p.click("button:has-text('Summarise')"); await p.waitForSelector("[aria-label=Summary] >> text=Priya Nair asks:");
await shot("03-suggested-reply");
// The person edits the suggestion and sends it.
await p.fill("textarea[aria-label=Reply]", suggested + "\n\nPS: your return was received on Friday.");
await p.click("button:has-text('Send reply')"); await p.waitForSelector("text=Reply sent.");
await until(() => mails(CUSTOMER).some((m) => m.replace(/=\r?\n/g, "").replace(/\s+/g, " ").includes("return was received on Friday")), "reply delivered");

// Usage, and turning AI off.
await p.goto(base + "#ai"); await p.click("role=tab[name='Usage and settings']");
await p.waitForSelector("section[aria-label='This month'] >> text=Requests this month");
await p.waitForSelector("text=Suggested replies");
await shot("04-usage");
await p.click("text=Turn AI off for this organisation"); await p.waitForSelector("text=AI is turned off for");
await p.click("role=tab[name='Writing assistant']"); await p.fill("textarea[aria-label=Text]", "hello");
if (!(await p.isDisabled("form[aria-label='Writing assistant'] button.btn-primary"))) fail("Write should be disabled while AI is off");
const off = await call("POST", `/orgs/${orgId}/ai/write`, { task: "rewrite", text: "hello" });
if (off.body.error !== "ai_off") fail("API still answered with AI off");
await p.click("role=tab[name='Usage and settings']"); await p.click("text=Turn AI on"); await p.waitForSelector("text=AI is on.");

const stored = (await db.query("SELECT count(*)::int n FROM ai_requests WHERE org_id = $1", [orgId])).rows[0].n;
if (stored < 4) fail(`expected at least 4 counted requests, got ${stored}`);
await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live AI: ok");
