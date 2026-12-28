import { createHmac, timingSafeEqual } from "node:crypto";
import type { Config } from "../config.js";

export interface GatewayPayment { id: string; orderId: string | null; amountPaise: number; currency: string; status: "captured" | "authorized" | "failed" | "other" }
/** What SampMail needs from a payment gateway. Razorpay today; another gateway is a new class. */
export interface PaymentGateway {
  readonly name: string;
  /** Public key the browser's checkout uses. */
  readonly publicKey: string;
  createOrder(amountPaise: number, receipt: string, notes: Record<string, string>, currency?: string): Promise<{ id: string }>;
  /** Checks the signature the browser checkout hands back after paying. */
  checkoutSignatureValid(orderId: string, paymentId: string, signature: string): boolean;
  /** Asks the gateway itself, and captures an authorised payment. */
  confirm(paymentId: string, expectedPaise: number, currency?: string): Promise<GatewayPayment>;
  webhookSignatureValid(body: Buffer, signature: string): boolean;
  /** Reads a webhook into the payment it's about, if it's one SampMail acts on. */
  parseWebhook(body: Buffer): GatewayPayment | null;
}

const hmacHex = (secret: string, data: string | Buffer) => createHmac("sha256", secret).update(data).digest("hex");
const sameHex = (a: string, b: string) => a.length === b.length && /^[0-9a-f]+$/i.test(a) && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

export class RazorpayGateway implements PaymentGateway {
  readonly name = "razorpay";
  constructor(private c: NonNullable<Config["payments"]>) {}
  get publicKey() { return this.c.keyId; }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.c.apiUrl}/v1${path}`, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Basic ${Buffer.from(`${this.c.keyId}:${this.c.keySecret}`).toString("base64")}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null) as any;
    if (!res.ok) throw new Error(data?.error?.description ?? `Razorpay answered ${res.status}`);
    return data as T;
  }
  private read(p: any): GatewayPayment {
    return { id: p.id, orderId: p.order_id ?? null, amountPaise: Number(p.amount), currency: p.currency, status: p.status === "captured" ? "captured" : p.status === "authorized" ? "authorized" : p.status === "failed" ? "failed" : "other" };
  }
  async createOrder(amountPaise: number, receipt: string, notes: Record<string, string>, currency = "INR") {
    return this.call<{ id: string }>("POST", "/orders", { amount: amountPaise, currency, receipt: receipt.slice(0, 40), notes });
  }
  checkoutSignatureValid(orderId: string, paymentId: string, signature: string) {
    return sameHex(hmacHex(this.c.keySecret, `${orderId}|${paymentId}`), signature);
  }
  async confirm(paymentId: string, expectedPaise: number, currency = "INR") {
    let p = this.read(await this.call("GET", `/payments/${encodeURIComponent(paymentId)}`));
    if (p.status === "authorized" && p.amountPaise === expectedPaise && p.currency === currency) p = this.read(await this.call("POST", `/payments/${encodeURIComponent(paymentId)}/capture`, { amount: expectedPaise, currency }));
    return p;
  }
  webhookSignatureValid(body: Buffer, signature: string) {
    return !!this.c.webhookSecret && sameHex(hmacHex(this.c.webhookSecret, body), signature);
  }
  parseWebhook(body: Buffer) {
    const e = JSON.parse(body.toString("utf8"));
    if (!["payment.captured", "order.paid", "payment.failed"].includes(e.event)) return null;
    const p = e.payload?.payment?.entity;
    return p ? this.read(p) : null;
  }
}
