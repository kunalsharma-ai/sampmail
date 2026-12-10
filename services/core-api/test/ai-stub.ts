/**
 * A stand-in for SampMail's model server in tests: the same OpenAI-compatible /v1/chat/completions API that vLLM
 * serves, answering with fixed text built from the request, so tests can check what SampMail sends and how it handles
 * the answer. It is not a language model.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubRequest { model: string; messages: { role: string; content: string }[]; max_tokens: number; auth: string | null }

export async function startAiStub(model: string) {
  const requests: StubRequest[] = [];
  let mode: "ok" | "error" | "slow" = "ok";
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      requests.push({ ...body, auth: req.headers.authorization ?? null });
      const send = (status: number, data: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      if (req.url !== "/v1/chat/completions") return send(404, { error: "not found" });
      if (body.model !== model) return send(404, { error: { message: `The model ${body.model} does not exist.` } });
      if (mode === "error") return send(500, { error: { message: "CUDA out of memory" } });
      const answer = () => send(200, { choices: [{ message: { role: "assistant", content: reply(body.messages) } }], usage: { prompt_tokens: Math.ceil(JSON.stringify(body.messages).length / 4), completion_tokens: 42 } });
      if (mode === "slow") setTimeout(answer, 1500); else answer();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests, setMode: (m: typeof mode) => { mode = m; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function reply(messages: { role: string; content: string }[]) {
  const system = messages[0]?.content ?? "", user = messages[1]?.content ?? "";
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
  return `Sure! Here's the email:\n\n**Hello** there,\n${user.replace(/<\/?(notes|email)>/g, "").trim().slice(0, 80)}`;
}
