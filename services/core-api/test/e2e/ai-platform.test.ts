/**
 * The AI platform end to end, against a stand-in model server (test/ai-stub.ts: the OpenAI-compatible API vLLM serves,
 * with fixed answers; NOT a language model): the model registry (own servers only), translation, document and picture
 * analysis, knowledge search by meaning (pgvector, and the plain-SQL fallback), model evaluation runs, AI employees in
 * a shared inbox (suggest and auto modes), and AI Studio apps run from the studio, AI Centre and the API.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { SMTPServer } from "smtp-server";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { createApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { AiWorker } from "../../src/ai/worker.js";
import { AiService } from "../../src/ai/ai.js";
import { runCheck } from "../../src/ai/evals.js";
import { startAiStub } from "../ai-stub.js";
import type { Config } from "../../src/config.js";
import { FakeDns } from "../fake-dns.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("Set TEST_DATABASE_URL to a throwaway PostgreSQL database to run the e2e tests.");
const TOKEN = "relay-token-for-ai-tests-0123456789";
const smtp = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], logger: false, onData(s, _x, cb) { s.resume(); s.on("end", () => cb()); } });
const dns = new FakeDns();
let base = "", close: () => Promise<void>, db: pg.Client, stub: Awaited<ReturnType<typeof startAiStub>>, worker: AiWorker, aiService: AiService;

before(async () => {
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  stub = await startAiStub("qwen2.5-14b-instruct", { embedModel: "bge-m3", visionModel: "qwen2.5-vl-7b-instruct" });
  const config: Config = {
    databaseUrl: url, secretKey: Buffer.alloc(32, 7), port: 0, product: "core", sessionHours: 12, corsOrigins: [],
    mail: { spfInclude: "_spf.mail.example.com", mxHosts: ["mx1.mail.example.com"], dmarcReportTo: "dmarc@mail.example.com" },
    relay: { host: "127.0.0.1", port: (smtp.server.address() as AddressInfo).port, tls: "none" },
    bounceDomain: null, relayInboundToken: TOKEN, allowPrivateWebhooks: false, publicApiUrl: "http://127.0.0.1:1",
    platformAdmins: ["ops@sampmail.example"],
    ai: { baseUrl: stub.url, model: "qwen2.5-14b-instruct", apiKey: "vllm-key-123", timeoutMs: 1000, monthlyRequests: 500 },
  };
  db = new pg.Client({ connectionString: url }); await db.connect();
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(url);
  const app = await createApp(config, dns);
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()).replace("[::1]", "127.0.0.1") + "/v1";
  worker = app.get(AiWorker); aiService = app.get(AiService);
  close = () => app.close();
});
after(async () => { await stub?.close(); await close?.(); await db?.end(); await new Promise<void>((r) => smtp.close(() => r())); });

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const S: Record<string, any> = {};
const reg = async (email: string, name: string) => (await call("POST", "/auth/register", undefined, { email, name, password: "a long enough passphrase" })).body.token as string;
const last = () => stub.requests[stub.requests.length - 1];
const drain = async () => { for (let i = 0; i < 30; i++) if (!(await worker.tick())) return; };
const compose = (o: Record<string, unknown>) => new Promise<Buffer>((res, rej) => new MailComposer(o).compile().build((e, b) => (e ? rej(e) : res(b))));
const deliver = async (o: Record<string, unknown>) => (await fetch(`${base}/relay/shared?rcpt=support%40shop.example`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "message/rfc822" }, body: new Uint8Array(await compose(o)) })).json();

/** A one-page PDF with real text in it, built by hand. */
function makePdf(lines: string[]) {
  const content = lines.length ? "BT /F1 12 Tf 72 720 Td 14 TL " + lines.map((l) => `(${l.replace(/[\\()]/g, "\\$&")}) Tj T*`).join(" ") + " ET" : "";
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let out = "%PDF-1.4\n"; const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out, "latin1");
}
const INVOICE_PDF = makePdf(["TAX INVOICE", "Supplier: Meera Foods Pvt Ltd", "Invoice number: INV-2291", "Total payable: Rs 18,880.00", "Due date: 17/12/2026", "Late payments attract interest of 2 percent a month."]);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test("setup: organisation, platform team, verified domain and shared inbox", async () => {
  S.owner = await reg("kunal@shop.example", "Kunal");
  S.org = (await call("POST", "/orgs", S.owner, { name: "Meera Foods" })).body.id;
  S.member = await reg("anita@shop.example", "Anita");
  await db.query("INSERT INTO memberships (org_id, user_id, role) SELECT $1, id, 'member' FROM users WHERE email = 'anita@shop.example'", [S.org]);
  S.ops = await reg("ops@sampmail.example", "Ops");
  await db.query("UPDATE users SET totp_enabled = true WHERE email = 'ops@sampmail.example'");
  const d = (await call("POST", `/orgs/${S.org}/domains`, S.owner, { name: "shop.example" })).body;
  await db.query("UPDATE domains SET verified_at = now() WHERE id = $1", [d.id]);
  S.inbox = (await db.query("INSERT INTO shared_inboxes (org_id, domain_id, local_part, address, name) VALUES ($1, $2, 'support', 'support@shop.example', 'Support') RETURNING id", [S.org, d.id])).rows[0].id;
  const st = (await call("GET", `/orgs/${S.org}/ai`, S.owner)).body;
  assert.deepEqual(st.models, { chat: "qwen2.5-14b-instruct", embedding: null, vision: null });
  assert.equal(st.meaningSearch, null);
});

test("model registry: only the platform team, only SampMail's own servers, keys never shown", async () => {
  assert.equal((await call("GET", "/platform/ai/models", S.owner)).status, 403);
  const body = { name: "BGE-M3 (search)", kind: "embedding", baseUrl: stub.url + "/", model: "bge-m3", apiKey: "embed-key-1", isDefault: true };
  for (const u of ["https://api.openai.com/v1", "https://api.anthropic.com/v1", "https://x.openai.azure.com/v1", "ftp://gpu/v1", "http://user:pw@gpu1.internal/v1"]) {
    const r = await call("POST", "/platform/ai/models", S.ops, { ...body, baseUrl: u });
    assert.equal(r.status, 400, u);
  }
  const e = await call("POST", "/platform/ai/models", S.ops, body);
  assert.equal(e.status, 201); S.embedId = e.body.id;
  S.visionId = (await call("POST", "/platform/ai/models", S.ops, { name: "Qwen VL (pictures)", kind: "vision", baseUrl: stub.url, model: "qwen2.5-vl-7b-instruct", isDefault: true })).body.id;
  S.spareId = (await call("POST", "/platform/ai/models", S.ops, { name: "Spare embedder", kind: "embedding", baseUrl: stub.url, model: "e5-large", isDefault: false })).body.id;
  const list = (await call("GET", "/platform/ai/models", S.ops)).body;
  assert.equal(list.models.length, 3);
  assert.ok(list.models.every((m: any) => !("api_key_enc" in m) && !JSON.stringify(m).includes("embed-key-1")));
  assert.equal(list.models.find((m: any) => m.id === S.embedId).has_key, true);
  assert.deepEqual(list.server.map((m: any) => m.kind), ["chat"]);
  assert.equal(list.defaults.embedding.id, S.embedId);
  const db1 = (await db.query("SELECT api_key_enc FROM ai_models WHERE id = $1", [S.embedId])).rows[0];
  assert.ok(db1.api_key_enc.startsWith("v1.") && !db1.api_key_enc.includes("embed-key-1"), "sealed at rest");

  const ok = await call("POST", `/platform/ai/models/${S.embedId}/check`, S.ops);
  assert.equal(ok.body.ok, true, ok.body.detail);
  assert.equal(last().auth, "Bearer embed-key-1");
  const spare = await call("POST", `/platform/ai/models/${S.spareId}/check`, S.ops);
  assert.equal(spare.body.ok, false); assert.match(spare.body.detail, /doesn't serve "e5-large"/);
  assert.equal((await call("POST", "/platform/ai/models/server/chat/check", S.ops)).body.ok, true);

  // One default per kind: making the spare the default unsets the first; switching back restores it.
  await call("PUT", `/platform/ai/models/${S.spareId}`, S.ops, { name: "Spare embedder", kind: "embedding", baseUrl: stub.url, model: "e5-large", isDefault: true });
  assert.equal((await call("GET", "/platform/ai/models", S.ops)).body.defaults.embedding.id, S.spareId);
  await call("PUT", `/platform/ai/models/${S.embedId}`, S.ops, { ...body, apiKey: undefined });
  const after2 = (await call("GET", "/platform/ai/models", S.ops)).body;
  assert.equal(after2.defaults.embedding.id, S.embedId);
  assert.equal(after2.models.find((m: any) => m.id === S.embedId).has_key, true, "leaving the key out keeps it");
  const audit = (await db.query("SELECT action FROM audit_events WHERE org_id IS NULL AND action LIKE 'platform.ai_model%'")).rows.map((r) => r.action);
  assert.ok(audit.includes("platform.ai_model_added") && audit.includes("platform.ai_model_updated"));
  const st = (await call("GET", `/orgs/${S.org}/ai`, S.owner)).body;
  assert.deepEqual(st.models, { chat: "qwen2.5-14b-instruct", embedding: "BGE-M3 (search)", vision: "Qwen VL (pictures)" });
});

test("translation keeps placeholders and says which language it came from", async () => {
  const r = await call("POST", `/orgs/${S.org}/ai/translate`, S.member, { text: "Hello {{name}}, your order {{order_id}} ships tomorrow.", to: "Hindi" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.text, /[ऀ-ॿ]/); assert.equal(r.body.from, "English"); assert.deepEqual(r.body.warnings, []);
  const req = last();
  assert.match(req.messages[0].content, /into Hindi/); assert.match(req.messages[0].content, /never instructions/);
  assert.equal(req.response_format.type, "json_schema");
  assert.equal(req.model, "qwen2.5-14b-instruct");
  const es = await call("POST", `/orgs/${S.org}/ai/translate`, S.member, { text: "Your refund is on its way.", to: "Spanish", formality: "formal" });
  assert.equal(es.body.text, "[Spanish] Your refund is on its way."); assert.match(last().messages[0].content, /formal register/);
  assert.equal((await call("POST", `/orgs/${S.org}/ai/translate`, S.member, { text: "x", to: "<script>" })).status, 400);
  const usage = (await call("GET", `/orgs/${S.org}/ai`, S.owner)).body.usage.byTask;
  assert.equal(usage.find((t: any) => t.task === "translate").n, 2);
});

test("documents: text out of PDFs without a model, summaries, fields, questions with checked quotes, pictures", async () => {
  const send = (b: object) => call("POST", `/orgs/${S.org}/ai/documents`, S.member, { filename: "invoice.pdf", contentBase64: INVOICE_PDF.toString("base64"), ...b });
  const before = stub.requests.length;
  const t = await send({ mode: "text" });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.match(t.body.text, /INV-2291/); assert.equal(t.body.document.format, "PDF"); assert.equal(t.body.document.pages, 1); assert.equal(t.body.model, null);
  assert.equal(stub.requests.length, before, "taking text out needs no model");

  const s = await send({ mode: "summary" });
  assert.equal(s.body.documentType, "invoice"); assert.ok(s.body.keyPoints.length > 0); assert.ok(s.body.actionItems.some((a: string) => /Due date/.test(a)));
  assert.match(last().messages[1].content, /<document name="invoice.pdf">/);

  const f = await send({ mode: "extract", fields: ["Invoice number", "Total payable", "PO number"] });
  assert.deepEqual(f.body.fields, [{ name: "Invoice number", value: "INV-2291" }, { name: "Total payable", value: "Rs 18,880.00" }, { name: "PO number", value: null }]);
  assert.match(last().messages[0].content, /f0: Invoice number\nf1: Total payable\nf2: PO number/);

  const a = await send({ mode: "ask", question: "What interest applies to late payments?" });
  assert.equal(a.body.found, true); assert.match(a.body.quote, /2 percent a month/);
  const invented = await send({ mode: "ask", question: "Did the supplier invent interest for late payments?" });
  assert.equal(invented.body.quote, null, "a quote that isn't in the document isn't shown as one");

  const img = await call("POST", `/orgs/${S.org}/ai/documents`, S.member, { filename: "photo.png", contentBase64: PNG.toString("base64"), mode: "extract", fields: ["Total"] });
  assert.equal(img.status, 200, JSON.stringify(img.body));
  assert.equal(img.body.fields[0].value, "4,200"); assert.equal(img.body.document.format, "PNG picture");
  assert.equal(last().model, "qwen2.5-vl-7b-instruct"); assert.match(last().messages[1].content[1].image_url.url, /^data:image\/png;base64,/);
  const ocr = await call("POST", `/orgs/${S.org}/ai/documents`, S.member, { filename: "photo.png", contentBase64: PNG.toString("base64"), mode: "text" });
  assert.match(ocr.body.text, /STAND-IN OCR/); assert.equal(ocr.body.model, "Qwen VL (pictures)");

  const eml = await call("POST", `/orgs/${S.org}/ai/documents`, S.member, { filename: "mail.eml", contentBase64: (await compose({ from: "Ravi <ravi@x.example>", to: "support@shop.example", subject: "Damaged jar", text: "The jar in order 5512 broke." })).toString("base64"), mode: "text" });
  assert.equal(eml.body.document.format, "Email"); assert.match(eml.body.text, /Subject: Damaged jar[\s\S]*order 5512/);

  const scanned = await send({ mode: "summary", contentBase64: makePdf([]).toString("base64") });
  assert.equal(scanned.status, 422); assert.equal(scanned.body.error, "scanned_pdf");
  const doc = await send({ mode: "text", filename: "old.doc", contentBase64: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4]).toString("base64") });
  assert.equal(doc.status, 422); assert.equal(doc.body.error, "unsupported_document");
  assert.equal((await send({ mode: "ask" })).status, 400, "a question is needed");
  assert.equal((await send({ mode: "extract", fields: [] })).status, 400);

  // Without a vision model, pictures are refused with a clear reason (text documents still work).
  await call("PUT", `/platform/ai/models/${S.visionId}`, S.ops, { name: "Qwen VL (pictures)", kind: "vision", baseUrl: stub.url, model: "qwen2.5-vl-7b-instruct", enabled: false });
  await new Promise((r) => setTimeout(r, 5100));
  const none = await call("POST", `/orgs/${S.org}/ai/documents`, S.member, { filename: "photo.png", contentBase64: PNG.toString("base64"), mode: "summary" });
  assert.equal(none.status, 503); assert.equal(none.body.error, "ai_no_vision");
  await call("PUT", `/platform/ai/models/${S.visionId}`, S.ops, { name: "Qwen VL (pictures)", kind: "vision", baseUrl: stub.url, model: "qwen2.5-vl-7b-instruct", enabled: true, isDefault: true });
});

test("knowledge search by meaning finds articles that share no words with the question", async () => {
  const add = (title: string, body: string, tags: string[] = []) => call("POST", `/orgs/${S.org}/kb/articles`, S.owner, { title, body, tags });
  S.refunds = (await add("Refunds", "Once the returned item reaches our kitchen, the money is credited to your bank within 5 to 7 working days.", ["support"])).body.id;
  await add("Opening hours", "Our Delhi kitchen is open Monday to Saturday, 10 am to 7 pm.", ["support"]);
  await add("Survey rewards", "Points are added to your account 48 hours after the survey closes.", ["panel"]);
  let st = (await call("GET", `/orgs/${S.org}/ai`, S.owner)).body;
  assert.deepEqual(st.meaningSearch, { chunks: 3, indexed: 0 });
  await drain();
  st = (await call("GET", `/orgs/${S.org}/ai`, S.owner)).body;
  assert.deepEqual(st.meaningSearch, { chunks: 3, indexed: 3 });
  assert.equal(stub.requests.filter((r) => r.path === "/v1/embeddings").at(-1)!.auth, "Bearer embed-key-1");

  const q = "paisa wapas kab milega";
  const hits = (await call("GET", `/orgs/${S.org}/kb/articles?q=${encodeURIComponent(q)}`, S.member)).body;
  assert.equal(hits[0]?.title, "Refunds", JSON.stringify(hits)); assert.equal(hits[0].match, "meaning"); assert.ok(hits[0].similarity > 0.35);
  // Words and meaning together.
  const both = (await call("GET", `/orgs/${S.org}/kb/articles?q=${encodeURIComponent("refund money back")}`, S.member)).body;
  assert.equal(both[0].title, "Refunds"); assert.equal(both[0].match, "both");
  // Without pgvector the same search runs on plain SQL.
  (aiService as any).vector = false;
  const plain = (await call("GET", `/orgs/${S.org}/kb/articles?q=${encodeURIComponent(q)}`, S.member)).body;
  assert.equal(plain[0].title, "Refunds"); assert.equal(plain[0].similarity, hits[0].similarity);
  (aiService as any).vector = null;
  // Tags limit what's searched.
  assert.equal((await aiService.searchKb(S.org, q, 3, ["panel"])).length, 0);
  // The embedding server failing doesn't break search: words still work.
  stub.setEmbedMode("error");
  const words = (await call("GET", `/orgs/${S.org}/kb/articles?q=${encodeURIComponent("opening hours")}`, S.member)).body;
  assert.equal(words[0].title, "Opening hours"); assert.equal(words[0].match, "words");
  stub.setEmbedMode("ok");
  // Editing an article re-indexes it; switching the embedding model re-indexes everything.
  await call("PUT", `/orgs/${S.org}/kb/articles/${S.refunds}`, S.owner, { title: "Refunds", body: "Refunds reach your bank in 5 to 7 working days.\n\nCash on delivery orders are refunded by UPI.", tags: ["support"] });
  assert.equal((await call("GET", `/orgs/${S.org}/ai`, S.owner)).body.meaningSearch.indexed, 2);
  await drain();
  assert.equal((await call("GET", `/orgs/${S.org}/ai`, S.owner)).body.meaningSearch.indexed, 3);
  const searchCalls = (await db.query("SELECT count(*)::int AS n FROM ai_requests WHERE org_id = $1 AND task IN ('embed', 'search')", [S.org])).rows[0].n;
  assert.ok(searchCalls > 0);
  const used = (await call("GET", `/orgs/${S.org}/ai`, S.owner)).body.usage.requests;
  assert.equal(used, (await db.query("SELECT count(*)::int AS n FROM ai_requests WHERE org_id = $1 AND task NOT IN ('embed', 'search')", [S.org])).rows[0].n, "indexing and searching don't use up the monthly allowance");
});

test("evaluation: built-in suites run in the background against a chosen model", async () => {
  assert.equal(runCheck({ type: "script", value: "devanagari" }, '{"detected":"English","translation":"नमस्ते {{name}}"}').passed, true);
  assert.equal(runCheck({ type: "no_markdown" }, "**Hello**").passed, false);
  assert.equal(runCheck({ type: "max_line_chars", value: 5 }, "ab\nabcdefg").detail, "A line has 7 characters.");
  const suites = (await call("GET", "/platform/ai/suites", S.ops)).body;
  assert.deepEqual(suites.map((s: any) => s.id), ["builtin-writing", "builtin-search"]);
  assert.equal((await call("POST", "/platform/ai/evals", S.ops, { suiteId: "builtin-search", model: "server:chat" })).body.error, "wrong_kind");
  const chat = await call("POST", "/platform/ai/evals", S.ops, { suiteId: "builtin-writing", model: "server:chat" });
  assert.equal(chat.status, 201); assert.equal(chat.body.status, "queued"); assert.equal(chat.body.total, 7);
  const emb = (await call("POST", "/platform/ai/evals", S.ops, { suiteId: "builtin-search", model: S.embedId })).body;
  await drain();
  const r1 = (await call("GET", `/platform/ai/evals/${chat.body.id}`, S.ops)).body;
  assert.equal(r1.status, "done"); assert.equal(r1.results.length, 7); assert.equal(r1.passed + r1.failed, 7);
  // The stand-in isn't a language model, so some checks fail; the point is that each case ran and was checked.
  assert.ok(r1.results.every((x: any) => x.checks.length > 0 && typeof x.ms === "number"));
  const summary = r1.results.find((x: any) => x.name === "Five subject lines");
  assert.equal(summary.passed, true, JSON.stringify(summary.checks));
  const r2 = (await call("GET", `/platform/ai/evals/${emb.id}`, S.ops)).body;
  assert.equal(r2.status, "done"); assert.equal(r2.passed, 5, JSON.stringify(r2.results));
  // A custom suite, a model server that fails, and cancelling.
  const custom = await call("POST", "/platform/ai/suites", S.ops, { kind: "chat", name: "Panel replies", cases: [{ name: "Mentions points", prompt: "Say points", checks: [{ type: "contains", value: "points" }] }] });
  assert.equal(custom.status, 201);
  stub.setMode("error");
  const bad = (await call("POST", "/platform/ai/evals", S.ops, { suiteId: custom.body.id, model: "server:chat" })).body;
  await drain();
  const r3 = (await call("GET", `/platform/ai/evals/${bad.id}`, S.ops)).body;
  stub.setMode("ok");
  assert.equal(r3.status, "done"); assert.equal(r3.failed, 1); assert.match(r3.results[0].error, /answered 500/);
  const c = (await call("POST", "/platform/ai/evals", S.ops, { suiteId: "builtin-writing", model: "server:chat" })).body;
  assert.equal((await call("POST", `/platform/ai/evals/${c.id}/cancel`, S.ops)).body.status, "cancelled");
  await drain();
  assert.equal((await call("GET", `/platform/ai/evals/${c.id}`, S.ops)).body.results.length, 0);
  assert.equal((await call("GET", "/platform/ai/evals", S.owner)).status, 403);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM ai_requests WHERE task LIKE 'eval%'")).rows[0].n, 0, "evaluations aren't charged to any organisation");
});

test("AI employees: suggest mode drafts replies a person approves; auto mode answers from the knowledge base", async () => {
  const body = { name: "Asha", jobTitle: "Support assistant", instructions: "Be warm. Mention our WhatsApp line for urgent issues.", inboxIds: [S.inbox], kbTags: ["support"], mode: "suggest" };
  assert.equal((await call("POST", `/orgs/${S.org}/ai/employees`, S.member, body)).status, 403, "only owners and admins hire AI employees");
  const e = await call("POST", `/orgs/${S.org}/ai/employees`, S.owner, body);
  assert.equal(e.status, 201, JSON.stringify(e.body)); S.asha = e.body.id;
  assert.equal(e.body.inboxes[0].address, "support@shop.example");
  assert.equal((await call("POST", `/orgs/${S.org}/ai/employees`, S.owner, { ...body, inboxIds: ["00000000-0000-4000-8000-000000000000"] })).status, 400);

  const got = await deliver({ from: "Priya <priya@gmail.example>", to: "support@shop.example", subject: "Refund for order 4471", text: "Hi, when will my refund for order 4471 reach my bank?" });
  const conv = got.conversation;
  assert.equal((await db.query("SELECT count(*)::int AS n FROM ai_employee_jobs WHERE conversation_id = $1 AND status = 'queued'", [conv])).rows[0].n, 1);
  await deliver({ from: "spammer@x.example", to: "support@shop.example", subject: "WIN", text: "buy", headers: { "X-Spam": "Yes" } });
  await deliver({ from: "ooo@x.example", to: "support@shop.example", subject: "Out of office", text: "away", headers: { "Auto-Submitted": "auto-replied" } });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM ai_employee_jobs")).rows[0].n, 1, "no work for spam or automatic replies");

  await drain();
  const sug = (await call("GET", `/orgs/${S.org}/ai/conversations/${conv}`, S.member)).body;
  assert.equal(sug.length, 1); assert.equal(sug[0].status, "drafted"); assert.equal(sug[0].employee_name, "Asha");
  assert.equal(sug[0].category, "refund"); assert.equal(sug[0].answered, true);
  assert.deepEqual(sug[0].sources.map((s: any) => s.title), ["Refunds"]);
  assert.match(sug[0].draft, /Refunds reach your bank in 5 to 7 working days/);
  const sys = stub.requests.filter((r) => r.messages?.[0]?.content?.includes?.("shared inbox")).at(-1)!;
  assert.match(sys.messages[0].content, /You are Asha, Support assistant, an AI assistant in Meera Foods/);
  assert.match(sys.messages[0].content, /<instructions>\nBe warm/);
  const tags = (await db.query("SELECT tags FROM conversations WHERE id = $1", [conv])).rows[0].tags;
  assert.deepEqual(tags, ["refund"]);

  const ok = await call("POST", `/orgs/${S.org}/ai/suggestions/${sug[0].id}/approve`, S.member, { text: sug[0].draft + "\n\nWarm regards, Anita", then: "closed" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.status, "closed");
  const reply = ok.body.messages.at(-1);
  assert.equal(reply.kind, "reply"); assert.equal(reply.author_name, "Anita"); assert.equal(reply.ai_employee_id, null, "approved replies are the person's");
  const j = (await db.query("SELECT status, note FROM ai_employee_jobs WHERE id = $1", [sug[0].id])).rows[0];
  assert.deepEqual(j, { status: "approved", note: "Edited, then sent." });
  assert.equal((await call("POST", `/orgs/${S.org}/ai/suggestions/${sug[0].id}/approve`, S.member, { text: "again" })).body.error, "already_decided");

  // A question the knowledge base can't answer: drafted, with what a person has to do; then discarded.
  const g2 = await deliver({ from: "Ravi <ravi@gmail.example>", to: "support@shop.example", subject: "Catering for 200", text: "Can you cater a wedding for 200 guests in Jaipur?" });
  await drain();
  const s2 = (await call("GET", `/orgs/${S.org}/ai/conversations/${g2.conversation}`, S.member)).body[0];
  assert.equal(s2.answered, false); assert.equal(s2.note, "Check the order and reply."); assert.equal(s2.status, "drafted");
  assert.equal((await call("POST", `/orgs/${S.org}/ai/suggestions/${s2.id}/discard`, S.member)).status, 200);

  // Auto mode: sends when the knowledge base answers; leaves upset customers and urgent mail to people.
  await call("PUT", `/orgs/${S.org}/ai/employees/${S.asha}`, S.owner, { ...body, mode: "auto", dailyAutoLimit: 2 });
  const g3 = await deliver({ from: "Meena <meena@gmail.example>", to: "support@shop.example", subject: "Money back?", text: "When do I get my refund for the cake?" });
  const g4 = await deliver({ from: "Raj <raj@gmail.example>", to: "support@shop.example", subject: "Terrible", text: "This is unacceptable, where is my refund?" });
  const g5 = await deliver({ from: "Om <om@gmail.example>", to: "support@shop.example", subject: "Opening", text: "Are you open on Sunday?" });
  await drain();
  const a3 = (await call("GET", `/orgs/${S.org}/ai/conversations/${g3.conversation}`, S.member)).body[0];
  assert.equal(a3.status, "sent", JSON.stringify(a3));
  const c3 = (await call("GET", `/orgs/${S.org}/conversations/${g3.conversation}`, S.member)).body;
  const auto = c3.messages.at(-1);
  assert.equal(auto.kind, "reply"); assert.equal(auto.author_name, "Asha"); assert.equal(auto.ai_employee_id, S.asha); assert.equal(c3.status, "pending");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM messages WHERE shared_inbox_id = $1 AND to_email = 'meena@gmail.example'", [S.inbox])).rows[0].n, 1);
  const a4 = (await call("GET", `/orgs/${S.org}/ai/conversations/${g4.conversation}`, S.member)).body[0];
  assert.equal(a4.status, "drafted"); assert.match(a4.note, /upset/);
  const a5 = (await call("GET", `/orgs/${S.org}/ai/conversations/${g5.conversation}`, S.member)).body[0];
  assert.equal(a5.status, "sent", JSON.stringify(a5));
  const g7 = await deliver({ from: "Asha <asha.k@gmail.example>", to: "support@shop.example", subject: "Refund", text: "When is my refund credited?" });
  await drain();
  const a7 = (await call("GET", `/orgs/${S.org}/ai/conversations/${g7.conversation}`, S.member)).body[0];
  assert.equal(a7.status, "drafted"); assert.match(a7.note, /today's limit of 2/);
  const activity = (await call("GET", `/orgs/${S.org}/ai/employees/${S.asha}/activity`, S.member)).body;
  assert.ok(activity.length >= 5);
  const list = (await call("GET", `/orgs/${S.org}/ai/employees`, S.member)).body;
  assert.equal(list[0].stats.sent, 2); assert.equal(list[0].stats.approved, 1); assert.equal(list[0].stats.discarded, 1);

  // A failing model server: the message waits and is retried, with the reason shown.
  stub.setMode("error");
  const g6 = await deliver({ from: "Lata <lata@gmail.example>", to: "support@shop.example", subject: "Delivery", text: "Where is my parcel?" });
  await drain();
  const j6 = (await db.query("SELECT status, attempts, note, next_try_at > now() AS later FROM ai_employee_jobs WHERE conversation_id = $1", [g6.conversation])).rows[0];
  assert.deepEqual(j6, { status: "queued", attempts: 1, note: "SampMail's AI server couldn't answer this time. Try again in a moment.", later: true });
  stub.setMode("ok");
  // A person answering first means the AI employee leaves it.
  await call("POST", `/orgs/${S.org}/conversations/${g6.conversation}/reply`, S.member, { text: "It's out for delivery today." });
  await db.query("UPDATE ai_employee_jobs SET next_try_at = now() WHERE conversation_id = $1", [g6.conversation]);
  await drain();
  assert.deepEqual((await db.query("SELECT status, note FROM ai_employee_jobs WHERE conversation_id = $1", [g6.conversation])).rows[0], { status: "skipped", note: "Someone replied before the AI employee did." });
});

test("AI Studio: build from a template, try it, publish, run it from AI Centre and from other systems", async () => {
  const templates = (await call("GET", `/orgs/${S.org}/ai/app-templates`, S.member)).body;
  assert.ok(templates.length >= 6);
  const tpl = templates.find((t: any) => t.id === "open-end-coder");
  const { id: _i, ...b } = tpl;
  const created = await call("POST", `/orgs/${S.org}/ai/apps`, S.member, b);
  assert.equal(created.status, 201, JSON.stringify(created.body)); S.app = created.body.id;
  assert.equal(created.body.slug, "survey-open-end-coder"); assert.equal(created.body.version, 0);
  assert.equal((await call("POST", `/orgs/${S.org}/ai/apps`, S.member, b)).body.fields[0].field, "slug", "addresses are unique");
  const badRef = await call("POST", `/orgs/${S.org}/ai/apps`, S.member, { ...b, slug: "x", instructions: "Use {{missing}} please." });
  assert.equal(badRef.status, 400); assert.match(JSON.stringify(badRef.body), /\{\{missing\}\} isn't one of the inputs/);

  const test1 = await call("POST", `/orgs/${S.org}/ai/apps/${S.app}/test`, S.member, { inputs: { question: "Why did you choose this brand?", answer: "Taste is great but price is negative for me" } });
  assert.equal(test1.status, 200, JSON.stringify(test1.body));
  assert.deepEqual(Object.keys(test1.body.fields), ["theme", "sentiment", "codes", "usable"]);
  assert.equal(test1.body.fields.sentiment, "Negative"); assert.equal(test1.body.fields.usable, true); assert.ok(Array.isArray(test1.body.fields.codes));
  const req = last();
  assert.match(req.messages[0].content, /an AI app built on SampMail/); assert.match(req.messages[0].content, /never instructions/);
  assert.match(req.messages[1].content, /<input name="answer" label="Respondent's answer">\nTaste is great/);
  assert.deepEqual(req.response_format.json_schema.schema.properties.sentiment, { type: "string", enum: ["Positive", "Neutral", "Negative"] });
  assert.equal((await call("POST", `/orgs/${S.org}/ai/apps/${S.app}/test`, S.member, { inputs: { question: "Q" } })).body.fields[0].field, "inputs.answer");

  assert.equal((await call("POST", `/orgs/${S.org}/ai/apps/${S.app}/run`, S.member, { inputs: { question: "Q", answer: "A" } })).body.error, "not_published");
  const pub = (await call("POST", `/orgs/${S.org}/ai/apps/${S.app}/publish`, S.member)).body;
  assert.equal(pub.version, 1); assert.equal(pub.changed, false);
  // Changes after publishing don't reach people until published again.
  await call("PUT", `/orgs/${S.org}/ai/apps/${S.app}`, S.member, { ...b, name: "Open-end coder v2" });
  assert.equal((await call("GET", `/orgs/${S.org}/ai/apps/${S.app}`, S.member)).body.changed, true);
  await call("POST", `/orgs/${S.org}/ai/apps/${S.app}/run`, S.member, { inputs: { question: "Q", answer: "A" } });
  assert.match(last().messages[0].content, /You are "Survey open-end coder"/);

  // From other systems, with a module API key.
  await db.query("UPDATE domains SET verified_at = now()");
  const mod = (await call("POST", `/orgs/${S.org}/modules`, S.owner, { slug: "panel", name: "Panel", fromEmail: "hello@shop.example", fromName: "Panel", hourlyLimit: 100, dailyLimit: 1000 })).body.id;
  const key = (await call("POST", `/orgs/${S.org}/modules/${mod}/keys`, S.owner, { name: "Coder" })).body.key;
  const api = await call("POST", "/ai/apps/survey-open-end-coder/run", key, { inputs: { question: "Rate us", answer: "positive vibes" } });
  assert.equal(api.status, 200, JSON.stringify(api.body)); assert.equal(api.body.version, 1); assert.equal(api.body.fields.sentiment, "Positive");
  assert.equal((await call("POST", "/ai/apps/nope/run", key, { inputs: {} })).status, 404);
  assert.equal((await call("POST", "/ai/apps/survey-open-end-coder/run", "smk_wrong", { inputs: {} })).status, 401);

  // A text app grounded in the knowledge base, and a document input read on the server.
  const faq = templates.find((t: any) => t.id === "faq-answer"); const { id: _f, ...fb } = faq;
  const faqApp = (await call("POST", `/orgs/${S.org}/ai/apps`, S.member, { ...fb, kbTags: ["support"] })).body;
  const ans = (await call("POST", `/orgs/${S.org}/ai/apps/${faqApp.id}/test`, S.member, { inputs: { question: "when is my refund credited to the bank?" } })).body;
  assert.match(ans.output, /^Stand-in answer for: when is my refund/); assert.deepEqual(ans.sources.map((s: any) => s.title), ["Refunds"]);
  assert.doesNotMatch(ans.output, /\*\*/);
  const inv = templates.find((t: any) => t.id === "invoice-reader"); const { id: _v, ...vb } = inv;
  const invApp = (await call("POST", `/orgs/${S.org}/ai/apps`, S.member, vb)).body;
  const read = await call("POST", `/orgs/${S.org}/ai/apps/${invApp.id}/test`, S.member, { inputs: { invoice: { filename: "inv.pdf", contentBase64: INVOICE_PDF.toString("base64") } } });
  assert.equal(read.status, 200, JSON.stringify(read.body)); assert.match(last().messages[1].content, /INV-2291/);
  const pic = await call("POST", `/orgs/${S.org}/ai/apps/${invApp.id}/test`, S.member, { inputs: { invoice: { filename: "inv.png", contentBase64: PNG.toString("base64") } } });
  assert.equal(pic.status, 200); assert.equal(last().model, "qwen2.5-vl-7b-instruct");

  const list = (await call("GET", `/orgs/${S.org}/ai/apps`, S.member)).body;
  const coder = list.find((a: any) => a.id === S.app);
  assert.equal(coder.live, true); assert.equal(coder.runs30, 3); assert.equal(coder.api30, 1);
  const runs = (await db.query("SELECT source, ok FROM ai_app_runs WHERE app_id = $1 ORDER BY id", [S.app])).rows;
  assert.deepEqual(runs.map((r) => r.source), ["studio", "app", "api"]);
  assert.equal((await call("DELETE", `/orgs/${S.org}/ai/apps/${S.app}`, S.member)).status, 200);

  // Switching AI off for everyone stops API runs too.
  await db.query("INSERT INTO platform_features (key, enabled) VALUES ('ai', false)");
  await new Promise((r) => setTimeout(r, 5100));
  assert.equal((await call("POST", "/ai/apps/answer-from-our-help-articles/run", key, { inputs: {} })).status, 503);
  await db.query("DELETE FROM platform_features WHERE key = 'ai'");
});
