/**
 * Stand-in for SampMail's model server in browser tests: the OpenAI-compatible /v1/chat/completions API that vLLM
 * serves, answering with fixed text built from the request. It is not a language model; it shows the app's plumbing
 * works end to end. Run: AI_STUB_PORT=8790 AI_STUB_MODEL=qwen2.5-14b-instruct node e2e/ai-stub.mjs
 */
import { createServer } from "node:http";
const MODEL = process.env.AI_STUB_MODEL ?? "qwen2.5-14b-instruct";
createServer((req, res) => {
  let raw = ""; req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const send = (s, d) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
    if (req.url !== "/v1/chat/completions") return send(404, { error: "not found" });
    const body = JSON.parse(raw || "{}");
    if (body.model !== MODEL) return send(404, { error: { message: `The model ${body.model} does not exist.` } });
    const system = body.messages?.[0]?.content ?? "", user = body.messages?.[1]?.content ?? "";
    let out;
    if (system.includes("five different subject lines")) out = "1. Your order ships Monday\n2. Good news about order 4471\n3. Order 4471: on its way soon\n4. A quick update on your order\n5. Thanks for waiting, Priya";
    else if (system.includes("Summarise the email conversation")) { const m = user.match(/Customer \(([^)]*)\) wrote:\n([^\n]*)/); out = `- ${m ? `${m[1]} asks: ${m[2]}` : "Customer question"}\n- Open: needs an answer`; }
    else if (system.includes("JSON for SampMail")) {
      const list = /“([^”]+)”/.exec(user);
      out = "```json\n" + JSON.stringify({ name: "Panel welcome series", trigger: { type: "list_joined", list: list?.[1] ?? "" }, steps: [
        { type: "email", subject: "Welcome to the panel, {{first_name}}", html: "<p>Hi {{first_name}},</p><p>Thanks for joining. Your first survey is waiting: <a href=\"https://surveys.example/first\">start it here</a>.</p>" },
        { type: "wait", amount: 3, unit: "days" },
        { type: "condition", check: "opened", yes: 4, no: "next" },
        { type: "email", subject: "Did you see your first survey?", html: "<p>Hi {{first_name}}, your first survey is still waiting for you.</p>" },
        { type: "set_field", field: "stage", value: "engaged" },
      ] }) + "\n```";
    }
    else if (system.includes("reply to the customer")) { const k = user.match(/<knowledge title="([^"]*)">\n([^.\n]*)/); out = `Hello,\n\nThanks for writing to us. ${k ? `${k[2]}.` : "We'll check and come back to you shortly."}\n\nIs there anything else we can help with?`; }
    else out = `Hello Priya,\n\nGood news: your order #4471 ships on Monday. We're sorry it took longer than planned, and thank you for your patience.\n\n[Your name]`;
    send(200, { choices: [{ message: { role: "assistant", content: out } }], usage: { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: Math.ceil(out.length / 4) } });
  });
}).listen(Number(process.env.AI_STUB_PORT ?? 8790), "127.0.0.1", () => console.log("AI stand-in listening"));
