/**
 * A stand-in for Razorpay's API in tests (orders, payments, capture) and for its checkout: `pay()` does what the
 * checkout does after someone pays, returning the IDs and the signature Razorpay would hand to the browser.
 * Run on its own for browser tests: node dist/test/razorpay-stub.js <port> <key-id> <key-secret>
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac, randomBytes } from "node:crypto";

type Order = { id: string; amount: number; currency: string; receipt: string; notes: Record<string, string> };
type Payment = { id: string; order_id: string; amount: number; currency: string; status: "authorized" | "captured" | "failed" };

export class RazorpayStub {
  url = "";
  orders = new Map<string, Order>();
  payments = new Map<string, Payment>();
  down = false;
  private server!: Server;
  constructor(public keyId: string, public keySecret: string, public webhookSecret = "whsec-test") {}

  async start(port = 0) {
    this.server = createServer((req, res) => {
      let raw = ""; req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const send = (code: number, v: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
        if (this.down) return send(503, { error: { description: "Service unavailable" } });
        if (req.headers.authorization !== `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64")}`) return send(401, { error: { description: "Authentication failed" } });
        const url = new URL(req.url!, "http://x");
        if (req.method === "POST" && url.pathname === "/v1/orders") {
          const b = JSON.parse(raw);
          const o = { id: `order_${randomBytes(7).toString("hex")}`, amount: b.amount, currency: b.currency, receipt: b.receipt, notes: b.notes ?? {} };
          this.orders.set(o.id, o); return send(200, { ...o, entity: "order", status: "created" });
        }
        const m = /^\/v1\/payments\/([^/]+)(\/capture)?$/.exec(url.pathname);
        const p = m && this.payments.get(m[1]);
        if (!p) return send(400, { error: { description: "The id provided does not exist" } });
        if (m![2] && req.method === "POST") { if (p.status === "authorized") p.status = "captured"; return send(200, { entity: "payment", ...p }); }
        return send(200, { entity: "payment", ...p });
      });
    });
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop() { return new Promise<void>((r) => this.server.close(() => r())); }

  /** Someone pays an order in the checkout. */
  pay(orderId: string, opts: { status?: Payment["status"]; amount?: number } = {}) {
    const o = this.orders.get(orderId)!;
    const p: Payment = { id: `pay_${randomBytes(7).toString("hex")}`, order_id: orderId, amount: opts.amount ?? o.amount, currency: "INR", status: opts.status ?? "captured" };
    this.payments.set(p.id, p);
    return { orderId, paymentId: p.id, signature: createHmac("sha256", this.keySecret).update(`${orderId}|${p.id}`).digest("hex") };
  }
  /** The webhook Razorpay would send for a payment, and its signature. */
  webhook(paymentId: string, event = "payment.captured") {
    const body = JSON.stringify({ entity: "event", event, payload: { payment: { entity: { entity: "payment", ...this.payments.get(paymentId) } } } });
    return { body, signature: createHmac("sha256", this.webhookSecret).update(body).digest("hex") };
  }
}

if (process.argv[1]?.endsWith("razorpay-stub.js") && process.argv[2]) {
  const s = await new RazorpayStub(process.argv[3] ?? "rzp_test_sampmail", process.argv[4] ?? "test-key-secret").start(Number(process.argv[2]));
  // Browser tests ask the stub to "pay" an order: POST /test/pay {orderId}.
  const { createServer: cs } = await import("node:http");
  cs((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.setHeader("access-control-allow-origin", "*"); res.setHeader("access-control-allow-headers", "content-type");
      if (req.method === "OPTIONS") return res.end();
      try { res.end(JSON.stringify(s.pay(JSON.parse(raw).orderId))); } catch (e) { res.statusCode = 400; res.end(String(e)); }
    });
  }).listen(Number(process.argv[2]) + 1, "127.0.0.1");
  console.log(`Razorpay stand-in on ${s.url} (checkout helper on port ${Number(process.argv[2]) + 1})`);
}
