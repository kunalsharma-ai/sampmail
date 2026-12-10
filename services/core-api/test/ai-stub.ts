/**
 * A stand-in for SampMail's model servers in tests: the same OpenAI-compatible API that vLLM serves
 * (/v1/chat/completions, /v1/embeddings, /v1/models), answering with fixed text built from the request, so tests can
 * check what SampMail sends and how it handles the answer. It is NOT a language model and its answers say nothing
 * about writing quality. Embeddings come from a small fixed word list (refunds, delivery, passwords…), enough to
 * show that search by meaning finds an article that shares no words with the question.
 *
 * Run on its own for browser tests: node dist/test/ai-stub.js 8790 [chat-model] [embedding-model] [vision-model]
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubRequest { path: string; model: string; messages: { role: string; content: any }[]; max_tokens: number; auth: string | null; response_format?: any; input?: string[] }
type Mode = "ok" | "error" | "slow" | "garbage";

export async function startAiStub(model: string, opts: { embedModel?: string; visionModel?: string; port?: number } = {}) {
  const requests: StubRequest[] = [];
  let mode: Mode = "ok", embedMode: Mode = "ok";
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const send = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      if (req.method === "GET" && req.url === "/v1/models") requests.push({ path: req.url, auth: req.headers.authorization ?? null } as StubRequest);
      if (req.method === "GET" && req.url === "/v1/models") return send(200, { object: "list", data: [model, opts.embedModel, opts.visionModel].filter(Boolean).map((id) => ({ id, object: "model" })) });
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ ...body, path: req.url ?? "", auth: req.headers.authorization ?? null });
      if (req.url === "/v1/embeddings") {
        if (body.model !== opts.embedModel) return send(404, { error: { message: `The model ${body.model} does not exist.` } });
        if (embedMode === "error") return send(500, { error: { message: "CUDA out of memory" } });
        const input: string[] = Array.isArray(body.input) ? body.input : [body.input];
        return send(200, { object: "list", data: input.map((t, index) => ({ object: "embedding", index, embedding: embed(t) })), usage: { prompt_tokens: input.join(" ").length / 4 } });
      }
      if (req.url !== "/v1/chat/completions") return send(404, { error: "not found" });
      if (body.model !== model && body.model !== opts.visionModel) return send(404, { error: { message: `The model ${body.model} does not exist.` } });
      const hasImage = body.messages.some((m: { content: unknown }) => Array.isArray(m.content) && m.content.some((p: { type: string }) => p.type === "image_url"));
      if (hasImage && body.model !== opts.visionModel) return send(400, { error: { message: `${body.model} is not a multimodal model` } });
      if (mode === "error") return send(500, { error: { message: "CUDA out of memory" } });
      const content = mode === "garbage" ? "I think the answer is probably yes" : answer(body);
      const reply = () => send(200, { choices: [{ message: { role: "assistant", content } }], usage: { prompt_tokens: Math.ceil(JSON.stringify(body.messages).length / 4), completion_tokens: 42 } });
      if (mode === "slow") setTimeout(reply, 1500); else reply();
    });
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests, setMode: (m: Mode) => { mode = m; }, setEmbedMode: (m: Mode) => { embedMode = m; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const text = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p.type === "text").map((p) => p.text).join("\n") : "";

// Concepts the stand-in "understands", in English, Hindi and Hinglish; every other word lands in a hashed slot.
const CONCEPTS: string[][] = [
  ["refund", "refunds", "money", "back", "reimburse", "पैसा", "वापस", "paisa", "wapas"],
  ["delivery", "deliver", "delivered", "shipping", "ship", "ships", "parcel", "courier", "reach"],
  ["password", "passwords", "login", "log", "sign", "forgot", "reset"],
  ["survey", "surveys", "points", "reward", "rewards", "milenge"],
  ["open", "opening", "hours", "office", "timings"],
];
function embed(t: string): number[] {
  const v = new Array(48).fill(0);
  for (const w of t.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
    const c = CONCEPTS.findIndex((ws) => ws.includes(w));
    if (c >= 0) v[c] += 1;
    else { let h = 0; for (const ch of w) h = (h * 31 + ch.codePointAt(0)!) >>> 0; v[8 + (h % 40)] += 0.15; }
  }
  return v;
}

function answer(body: { messages: { role: string; content: unknown }[]; response_format?: { type: string; json_schema?: { schema: any } } }): string {
  const system = text(body.messages[0]?.content), user = text(body.messages[body.messages.length - 1]?.content);
  const rf = body.response_format;
  if (rf) return JSON.stringify(jsonAnswer(system, user, rf.json_schema?.schema ?? null, body.messages.some((m) => Array.isArray(m.content))));
  if (system.includes("SampMail's security copilot")) {
    // Not a model: cites the first two facts it was given (and one that doesn't exist, which SampMail must drop).
    const facts = body.messages.map((m) => text(m.content)).join("\n").match(/^\[F\d+\] .*$/gm) ?? [];
    const pick = facts.filter((f) => /OPEN ALERT|WITHOUT two-step|CAN receive/.test(f)).slice(0, 2);
    const use = pick.length ? pick : facts.slice(0, 2);
    return `Stand-in answer to "${user.slice(0, 80)}":\n${use.map((f) => `- ${f.replace(/^\[(F\d+)\] \([a-z]+\) /, "")} [${f.match(/^\[(F\d+)\]/)![1]}]`).join("\n")}\n- An invented claim [F999]`;
  }
  if (system.includes("five different subject lines")) return '1. "Your order is on its way"\n2. Order update from Meera Foods\n- Track your parcel\n4) Delivery this week\n5. A note about your order';
  if (system.includes("Summarise the email conversation")) return `- Customer: ${(user.match(/Customer \(([^)]*)\) wrote:\n([^\n]*)/) ?? ["", "", ""]).slice(1).join(": ")}\n- Open: needs an answer`;
  if (system.includes("JSON for SampMail")) {
    // Not a model: a fixed workflow that echoes the list named in quotes, so tests can check the matching and checks.
    if (user.includes("nonsense")) return "I'm not sure what you mean.";
    if (user.includes("loop")) return JSON.stringify({ name: "Loop", trigger: { type: "event", event: "user.registered" }, steps: [{ type: "email", subject: "Hi", html: "<p>Hi</p>" }, { type: "condition", check: "opened", yes: 0, no: "stop" }] });
    const list = /“([^”]+)”|"([^"]+)"/.exec(user.replace(/<\/?description>/g, ""));
    return "Here is the workflow:\n```json\n" + JSON.stringify({
      name: "Welcome series", trigger: { type: "list_joined", list: list?.[1] ?? list?.[2] ?? "" },
      steps: [
        { type: "email", subject: "Welcome, {{first_name}}", html: "<p>Welcome to the panel, {{first_name}}.</p><script>alert(1)</script>" },
        { type: "wait", amount: 3, unit: "days" },
        { type: "condition", check: "opened", yes: 4, no: "next" },
        { type: "email", subject: "Did you see our welcome?", html: "<p>Just checking you got our welcome email.</p>" },
        { type: "set_field", field: "stage", value: "welcomed" },
      ],
    }, null, 2) + "\n```";
  }
  if (system.includes("reply to the customer")) {
    const k = user.match(/<knowledge title="([^"]*)">\n([^.\n]*)/);
    return `Hello,\n\nThanks for writing to us. ${k ? `As our guide "${k[1]}" says: ${k[2]}.` : "We'll check and come back to you shortly."}`;
  }
  if (system.includes('an AI app built on SampMail')) {
    const k = user.match(/<knowledge title="([^"]*)">\n[^\n]*\n\n([^.\n]*)/) ?? user.match(/<knowledge title="([^"]*)">\n([^.\n]*)/);
    const first = user.match(/<input name="[^"]*" label="[^"]*">\n([^\n]*)/);
    return `**Stand-in answer** for: ${first?.[1] ?? ""}${k ? `\nFrom "${k[1]}": ${k[2]}.` : ""}`;
  }
  return `Sure! Here's the email:\n\n**Hello** there,\n${user.replace(/<\/?(notes|email)>/g, "").trim().slice(0, 80)}`;
}

function jsonAnswer(system: string, user: string, schema: any, image: boolean): unknown {
  const body = user.replace(/<\/?(text|document[^>]*)>/g, "").trim();
  if (system.startsWith("You translate")) {
    const to = system.match(/Translate it into ([\p{L} ()-]+?)(?: from|\.)/u)?.[1] ?? "?";
    return { detected: /[ऀ-ॿ]/.test(body) ? "Hindi" : "English", translation: to === "Hindi" ? `नमस्ते, अनुवाद: ${body}` : `[${to}] ${body}` };
  }
  if (system.includes("Write out all the text you can read in the picture")) return { text: "STAND-IN OCR\nInvoice INV-77\nTotal 4,200" };
  if (system.includes("Find these items in the document")) {
    const out: Record<string, string | null> = {};
    for (const [, key, label] of system.matchAll(/^(f\d+): (.+)$/gm)) {
      const line = image ? null : body.split("\n").find((l) => l.toLowerCase().includes(label.toLowerCase()));
      out[key] = image ? (label.toLowerCase().includes("total") ? "4,200" : null) : line ? (line.split(/:\s*/).slice(1).join(":").trim() || null) : null;
    }
    return out;
  }
  if (system.includes("Say what kind of document this is")) {
    const lines = body.split("\n").map((l) => l.trim()).filter(Boolean);
    return { documentType: /invoice/i.test(body) ? "invoice" : image ? "picture" : "document", summary: `Stand-in summary: ${lines[0] ?? ""}`, keyPoints: lines.slice(1, 4), actionItems: lines.filter((l) => /due|by /i.test(l)) };
  }
  if (system.includes("Answer this question from the document")) {
    const q: string[] = (system.match(/question from the document: "([^"]*)"/)?.[1] ?? "").toLowerCase().match(/\p{L}{4,}/gu) ?? [];
    const sentences = body.split(/(?<=[.!?\n])\s+/).map((s) => s.trim()).filter(Boolean);
    const best = sentences.map((s) => ({ s, n: q.filter((w) => s.toLowerCase().includes(w)).length })).sort((a, b) => b.n - a.n)[0];
    return best && best.n > 0 ? { found: true, answer: best.s, quote: q.includes("invent") ? "A sentence that is not in the document." : best.s } : { found: false, answer: "The document doesn't say.", quote: "" };
  }
  if (system.includes("working in their shared inbox")) {
    const latest = [...user.matchAll(/Customer \([^)]*\) wrote:\n([^\n]*)/g)].pop()?.[1] ?? "";
    const k = user.match(/<knowledge title="([^"]*)">\n([^.\n]*)/);
    return {
      category: /refund|money back/i.test(latest) ? "Refund!" : /deliver|parcel/i.test(latest) ? "delivery" : "general",
      priority: /urgent|immediately/i.test(latest) ? "urgent" : "normal",
      sentiment: /angry|terrible|worst|unacceptable/i.test(latest) ? "negative" : "neutral",
      summary: `Customer asks: ${latest.slice(0, 120)}`,
      reply: k ? `Hello,\n\nThanks for writing to us. ${k[2]}.\n\nIs there anything else we can help with?` : "Hello,\n\nThanks for writing. We'll check and come back to you shortly.",
      answered: !!k, needsHuman: k ? "" : "Check the order and reply.",
    };
  }
  if (!schema) return /translat/i.test(system) ? { detected: "English", translation: `[stand-in] ${body}` } : { ok: true };
  return fill(schema, user);
}

/** Any JSON schema: a value of the right shape (enum: one mentioned in the input, else the first). */
function fill(s: any, user: string, key = ""): unknown {
  const t = Array.isArray(s.type) ? s.type[0] : s.type;
  if (s.enum) return s.enum.find((e: string) => user.toLowerCase().includes(e.toLowerCase())) ?? s.enum[0];
  if (t === "object") return Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, fill(v, user, k)]));
  if (t === "array") return [`stand-in ${key}`];
  if (t === "boolean") return true;
  if (t === "number" || t === "integer") return 42;
  return `Stand-in ${key}`;
}

if (process.argv[1]?.endsWith("ai-stub.js") && process.argv[2]) {
  const [port, chat = "qwen2.5-14b-instruct", embedModel = "bge-m3", visionModel = "qwen2.5-vl-7b-instruct"] = process.argv.slice(2);
  const s = await startAiStub(chat, { embedModel, visionModel, port: Number(port) });
  console.log(`AI stand-in (NOT a language model) on ${s.url}: chat ${chat}, embedding ${embedModel}, vision ${visionModel}`);
}
