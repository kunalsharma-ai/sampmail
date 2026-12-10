/**
 * Browser test of the AI platform screens against a live API whose models are the stand-in model server
 * (services/core-api/dist/test/ai-stub.js: the vLLM API with fixed answers, NOT a language model):
 * Super Admin → AI models (add, check, evaluate), knowledge search by meaning, translation, documents, an AI employee
 * whose suggested reply is used in a shared inbox, and an AI Studio app built from a template, tried, published and used.
 *   API needs: AI_BASE_URL=http://127.0.0.1:8790/v1 AI_MODEL=qwen2.5-14b-instruct PLATFORM_ADMIN_EMAILS=ops@sampmail.example
 *              RELAY_INBOUND_TOKEN=… CORS_ORIGINS=<web origin>; stand-in: node services/core-api/dist/test/ai-stub.js 8790
 *   WEB_URL=… API_URL=… DATABASE_URL=… RELAY_TOKEN=… AI_STUB_URL=http://127.0.0.1:8790/v1 node e2e/live-ai-platform.mjs
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const MailComposer = require("nodemailer/lib/mail-composer");
const OUT = process.env.SHOTS_DIR ?? "e2e-shots";
const API = process.env.API_URL ?? "http://127.0.0.1:4100";
const STUB = process.env.AI_STUB_URL ?? "http://127.0.0.1:8790/v1";
function fail(m) { throw new Error(m); }
const TOKEN = process.env.RELAY_TOKEN ?? fail("set RELAY_TOKEN to the API's RELAY_INBOUND_TOKEN");
if (!process.env.DATABASE_URL) fail("set DATABASE_URL");
mkdirSync(OUT, { recursive: true });
const RUN = Date.now(), DOMAIN = `foods${RUN}.example`, SUPPORT = `support@${DOMAIN}`;
const base = process.env.WEB_URL ?? "http://127.0.0.1:8766/";
const compose = (o) => new Promise((res, rej) => new MailComposer(o).compile().build((e, b) => (e ? rej(e) : res(b))));
const until = async (fn, what, ms = 40_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 500)); } fail(`timed out: ${what}`); };

function makePdf(lines) {
  const content = "BT /F1 13 Tf 72 720 Td 18 TL " + lines.map((l) => `(${l}) Tj T*`).join(" ") + " ET";
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let out = "%PDF-1.4\n"; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out, "latin1");
}
writeFileSync("/tmp/invoice-INV-2291.pdf", makePdf(["TAX INVOICE", "Supplier: Meera Foods Pvt Ltd", "Invoice number: INV-2291", "Invoice date: 03/12/2026", "Total payable: Rs 18,880.00", "Due date: 17/12/2026"]));

const b = await chromium.launch({ args: ["--no-sandbox"] });
const p = await (await b.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d/.test(m.text())) errs.push(m.text()); });
p.on("dialog", (d) => void d.accept());
const shot = async (n, full = true) => { await p.waitForTimeout(700); return p.screenshot({ path: `${OUT}/${n}.png`, fullPage: full }); };
const pg = require("pg"); const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();

await p.goto(base); await p.click("text=New to SampMail? Create an account");
await p.fill("#name", "Kunal Sharma"); await p.fill("#email", "ops@sampmail.example"); await p.fill("#password", "a long enough passphrase");
await p.click("button[type=submit]"); await p.waitForSelector("text=Set up your organisation");
await p.fill("#org", `Meera Foods ${RUN}`); await p.click("button[type=submit]"); await p.waitForSelector("text=Sign out");
await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
const token = await p.evaluate(() => sessionStorage.getItem("sampmail.session"));
const orgId = (await db.query("SELECT id FROM organisations WHERE name = $1", [`Meera Foods ${RUN}`])).rows[0].id;
const call = async (method, path, body) => { const r = await fetch(`${API}/v1${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null }; };

// Super Admin → AI models: add the search and picture models, check one, run an evaluation.
await p.goto(base + "#admin"); await p.reload(); await p.click("role=tab[name='AI models']");
await p.waitForSelector("text=From the server settings");
for (const [name, kind, model] of [["BGE-M3 (search)", "embedding", "bge-m3"], ["Qwen 2.5 VL 7B (pictures)", "vision", "qwen2.5-vl-7b-instruct"]]) {
  await p.click("text=Add a model");
  await p.fill("#am-name", name); await p.selectOption("#am-kind", kind); await p.fill("#am-url", STUB); await p.fill("#am-model", model);
  await p.fill("#am-notes", "Stand-in model server for testing (not real inference) until the GPU servers arrive.");
  await p.check("text=Default for"); await p.click("button:has-text('Add model')"); await p.waitForSelector(`text=${name}`);
}
await p.click("div.glass:has-text('BGE-M3 (search)') >> button:has-text('Check')"); await p.waitForSelector("text=serves bge-m3");
await p.selectOption("#ev-suite", "builtin-writing"); await p.click("button:has-text('Run evaluation')");
await until(async () => (await call("GET", "/platform/ai/evals")).body.every((r) => r.status === "done"), "evaluation finished");
await p.click("role=tab[name='AI models']"); await p.waitForTimeout(800);
await p.click("table[aria-label='Evaluation runs'] tbody tr >> nth=0"); await p.waitForSelector("text=SampMail writing and translation on qwen2.5-14b-instruct");
await shot("02-evaluation");
await p.click("button:has-text('Evaluations')");
await p.selectOption("#ev-suite", "builtin-search"); await p.click("button:has-text('Run evaluation')");
await until(async () => (await call("GET", "/platform/ai/evals")).body.every((r) => r.status === "done"), "search evaluation finished");
await p.click("role=tab[name='Features']"); await p.click("role=tab[name='AI models']"); await p.waitForSelector("table[aria-label='Evaluation runs'] >> text=100%");
await shot("01-ai-models");

// Knowledge search by meaning.
for (const [title, body] of [["Refunds", "Once the returned item reaches our kitchen, the money is credited to your bank within 5 to 7 working days."], ["Opening hours", "Our Delhi kitchen is open Monday to Saturday, 10 am to 7 pm."], ["Delivery times", "Orders reach metro cities in 2 to 3 days and other towns in 4 to 6 days."]]) {
  if ((await call("POST", `/orgs/${orgId}/kb/articles`, { title, body, tags: ["support"] })).status !== 201) fail("article");
}
await until(async () => { const s = (await call("GET", `/orgs/${orgId}/ai`)).body.meaningSearch; return s && s.indexed === s.chunks && s.chunks > 0; }, "articles indexed");
await p.goto(base + "#ai"); await p.click("role=tab[name^='Knowledge base']");
await p.fill("input[aria-label='Search articles']", "paisa wapas kab milega?"); await p.click("form[role=search] >> text=Search");
await p.waitForSelector("section[aria-label=Articles] >> text=similar meaning");
const firstHit = await p.textContent("section[aria-label=Articles] button >> nth=0");
if (!firstHit.includes("Refunds")) fail("meaning search should find Refunds first: " + firstHit);
await shot("03-meaning-search");

// Translation.
await p.click("role=tab[name='Translate']");
await p.fill("textarea[aria-label='Text to translate']", "Hello {{name}}, your order {{order_id}} will reach you tomorrow between 10 am and 1 pm.");
await p.fill("#tr-to", "Hindi"); await p.click("button:has-text('Translate') >> nth=-1");
await p.waitForSelector("text=Translated from English"); await shot("04-translate");

// Documents.
await p.click("role=tab[name='Documents']");
await p.setInputFiles("input[aria-label=Document]", "/tmp/invoice-INV-2291.pdf");
await p.click("role=tab[name='Find details']"); await p.fill("#doc-f", "Invoice number, Total payable, Due date, PO number");
await p.click("button:has-text('Read it')"); await p.waitForSelector("table[aria-label='Details found'] >> text=INV-2291");
if (!(await p.isVisible("text=Not in the document"))) fail("PO number should be missing");
await shot("05-documents");

// An AI employee in a shared inbox.
const d = (await call("POST", `/orgs/${orgId}/domains`, { name: DOMAIN })).body;
await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.id]);
if ((await call("POST", `/orgs/${orgId}/inboxes`, { domainId: d.id, localPart: "support", name: "Meera Foods Support" })).status !== 201) fail("inbox");
await p.click("role=tab[name='AI employees']"); await p.click("text=New AI employee");
await p.check(`text=Meera Foods Support · ${SUPPORT}`); await p.fill("#em-tags", "support");
await p.click("button:has-text('Start work')"); await p.waitForSelector("article[aria-label=Asha]");
await shot("06-ai-employees");
const raw = await compose({ from: `Priya Nair <priya${RUN}@gmail.example>`, to: SUPPORT, subject: "Refund for my cake order", messageId: `<p1-${RUN}@gmail.example>`, text: "Hi, I returned the cake box last week. When will I get my refund?" });
const rr = await fetch(`${API}/v1/relay/shared?rcpt=${encodeURIComponent(SUPPORT)}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "message/rfc822" }, body: raw });
if (rr.status !== 200) fail("relay " + rr.status);
await until(async () => (await db.query("SELECT 1 FROM ai_employee_jobs WHERE status = 'drafted'")).rows.length > 0, "AI employee drafted a reply");
await p.goto(base + "#inbox"); await p.click("role=tab[name='Shared inboxes']");
await p.click("role=region[name=Conversations] >> text=Priya Nair");
await p.waitForSelector("section[aria-label='AI employees'] >> text=Suggested a reply");
await shot("07-inbox-suggestion");
await p.click("button:has-text('Use this reply')"); await p.waitForSelector("text=From an AI employee's suggestion");
await p.click("button:has-text('Send reply')"); await p.waitForSelector("text=Reply sent.");
await until(async () => (await db.query("SELECT status FROM ai_employee_jobs")).rows[0].status === "approved", "suggestion recorded as approved");

// AI Studio: from a ready-made app to a published one.
await p.goto(base + "#ai"); await p.click("role=tab[name='AI Studio']");
await p.click("text=Survey open-end coder"); await p.click("button:has-text('Save')"); await p.waitForSelector("text=Saved.");
await p.fill("#run-question", "Why did you choose this brand of tea?");
await p.fill("#run-answer", "Taste is great but the price feels a bit negative for me");
await p.click("form[aria-label='Try it'] button:has-text('Run')"); await p.waitForSelector("section[aria-label=Answer] >> text=Negative");
await shot("08-studio-builder");
await p.click("button:has-text('Publish')"); await p.waitForSelector("text=Published version 1");
await p.waitForSelector("section[aria-label='Use it from your apps']");
await p.click("role=button[name='Back to AI Studio']"); await p.click("article[aria-label='Survey open-end coder'] >> button:has-text('Use')");
await p.fill("#run-question", "What would you improve?"); await p.fill("#run-answer", "Delivery was positive and quick");
await p.click("button:has-text('Run')"); await p.waitForSelector("section[aria-label=Answer] >> text=Positive");
await shot("09-studio-use");

// AI Centre usage counts the new work.
await p.click("role=button[name='Back to AI Studio']"); await p.click("role=tab[name='Usage and settings']"); await p.waitForSelector("text=AI Studio apps");
await shot("10-usage", false);
await db.end();
if (errs.length) fail("page errors: " + errs.join(" | "));
await b.close();
console.log("live AI platform: ok");
