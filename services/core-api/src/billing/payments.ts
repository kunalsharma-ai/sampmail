import { BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, Inject, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import type pg from "pg";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { BillingService, settleInvoice } from "./billing.js";
import { paymentMethods } from "./payment-methods.js";

/**
 * Paying invoices three ways:
 * - Online, through a payment gateway (Razorpay: cards, UPI apps, net banking, wallets). The gateway confirms the
 *   payment, so the invoice is marked paid straight away; a webhook covers people who close the page too early.
 * - UPI to SampMail's own UPI ID, from a QR code. A plain UPI ID doesn't tell anyone that money arrived, so the
 *   customer enters the UPI reference (UTR) and the platform team confirms it against the bank statement.
 * - Bank transfer (NEFT, RTGS, IMPS): the same, with the bank reference.
 * Nothing is marked paid until money is confirmed: a claim is only "waiting for confirmation".
 */

// --- Gateways -------------------------------------------------------------------------------------------------------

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

export const PAYMENT_GATEWAY = Symbol("PAYMENT_GATEWAY");
export const gatewayFor = (config: Config): PaymentGateway | null => (config.payments?.gateway === "razorpay" ? new RazorpayGateway(config.payments) : null);

// --- Service --------------------------------------------------------------------------------------------------------

type InvoiceRow = { id: string; org_id: string; number: string; status: string; total_paise: string | number; currency: string; buyer: { legalName: string; email: string } };
const UTR = /^[A-Za-z0-9]{6,30}$/;

@Injectable()
export class PaymentsService {
  private log = new Logger("Payments");
  constructor(private db: Db, private audit: AuditService, private access: AccessService, private billing: BillingService,
    @Inject(CONFIG) private config: Config, @Inject(PAYMENT_GATEWAY) private gateway: PaymentGateway | null) {}

  private async invoiceFor(user: AuthUser, orgId: string, id: string) {
    await this.access.require(user, orgId, CAN.manageBilling);
    const i = await this.db.one<InvoiceRow>("SELECT id, org_id, number, status, total_paise, currency, buyer FROM invoices WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!i) throw new NotFoundException({ error: "not_found", message: "Invoice not found." });
    return i;
  }
  private requireOpen(i: InvoiceRow) {
    if (i.status !== "open") throw new ConflictException({ error: "not_open", message: i.status === "paid" ? `Invoice ${i.number} is already paid.` : `Invoice ${i.number} is ${i.status}.` });
  }

  /** The UPI payment link the QR code holds (NPCI's upi://pay format). */
  upiUri(i: InvoiceRow) {
    const s = this.config.seller!;
    const q = [["pa", s.upiId!], ["pn", s.legalName.slice(0, 50)], ["am", (Number(i.total_paise) / 100).toFixed(2)], ["cu", "INR"], ["tn", `Invoice ${i.number}`]];
    return "upi://pay?" + q.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  }

  async options(user: AuthUser, orgId: string, id: string) {
    const i = await this.invoiceFor(user, orgId, id);
    const m = paymentMethods(this.config, i.currency);
    const payments = (await this.db.query(
      `SELECT id, method, status, amount_paise::int, reference, note, reject_reason, gateway_payment_id, created_at, decided_at
         FROM payments WHERE invoice_id = $1 AND status <> 'created' ORDER BY created_at DESC`, [id])).rows;
    return {
      invoice: { id: i.id, number: i.number, status: i.status, totalPaise: Number(i.total_paise), currency: i.currency },
      methods: m.methods,
      online: m.online && this.gateway ? { gateway: this.gateway.name } : null,
      upi: m.upi && i.status === "open" ? { ...m.upi, uri: this.upiUri(i) } : m.upi,
      bank: m.bank,
      payments,
      waiting: payments.some((p) => p.status === "claimed"),
    };
  }

  /** "I've paid": a UPI or bank transfer reference for the platform team to confirm. */
  async claim(user: AuthUser, orgId: string, id: string, b: z.infer<typeof ClaimBody>, ip: string | null) {
    const i = await this.invoiceFor(user, orgId, id);
    this.requireOpen(i);
    const m = paymentMethods(this.config, i.currency);
    if (!m.methods.includes(b.method)) throw new BadRequestException({ error: "method_unavailable", message: "That way of paying isn't offered." });
    const ref = b.reference.replace(/\s+/g, "").toUpperCase();
    if (!UTR.test(ref) || (b.method === "upi" && !/^\d{12}$/.test(ref))) {
      throw new BadRequestException({ error: "invalid_request", message: "Check the reference.", fields: [{ field: "reference", problem: b.method === "upi" ? "Enter the 12-digit UPI reference (UTR) from your UPI app's payment details." : "Enter the transfer reference (UTR) from your bank, 6 to 30 letters and digits." }] });
    }
    try {
      const p = await this.db.one(
        "INSERT INTO payments (invoice_id, org_id, method, status, amount_paise, reference, note, created_by, currency) VALUES ($1,$2,$3,'claimed',$4,$5,$6,$7,$8) RETURNING id",
        [i.id, orgId, b.method, i.total_paise, ref, b.note ?? null, user.id, i.currency]);
      await this.audit.record({ orgId, actorId: user.id, action: "billing.payment_claimed", target: i.number, detail: { method: b.method, reference: ref }, ip });
      return { id: p!.id, status: "claimed", message: "Thanks. SampMail's team will check the payment against the bank statement, usually within one working day, and mark the invoice paid." };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ConflictException({ error: "reference_used", message: "That reference has already been entered for a payment. Check it, or contact SampMail billing." });
      throw e;
    }
  }

  // Online ----------------------------------------------------------------------------------------------------------

  private requireGateway() {
    if (!this.gateway || !this.config.seller) throw new ServiceUnavailableException({ error: "online_unavailable", message: "Online payment isn't set up on this server. Pay by UPI or bank transfer." });
    return this.gateway;
  }

  async startOnline(user: AuthUser, orgId: string, id: string, ip: string | null) {
    const g = this.requireGateway();
    const i = await this.invoiceFor(user, orgId, id);
    this.requireOpen(i);
    let order;
    try { order = await g.createOrder(Number(i.total_paise), i.number, { invoice_id: i.id, org_id: orgId }, i.currency); }
    catch (e) { throw new ServiceUnavailableException({ error: "gateway_unavailable", message: `The payment gateway didn't answer (${(e as Error).message}). Try again, or pay by UPI or bank transfer.` }); }
    await this.db.query("INSERT INTO payments (invoice_id, org_id, method, status, amount_paise, gateway, gateway_order_id, created_by, currency) VALUES ($1,$2,'online','created',$3,$4,$5,$6,$7)",
      [i.id, orgId, i.total_paise, g.name, order.id, user.id, i.currency]);
    await this.audit.record({ orgId, actorId: user.id, action: "billing.online_started", target: i.number, detail: { gateway: g.name, order: order.id }, ip });
    return {
      gateway: g.name, key: g.publicKey, orderId: order.id, amountPaise: Number(i.total_paise), currency: i.currency,
      name: this.config.seller!.legalName, description: `Invoice ${i.number}`, prefill: { name: i.buyer.legalName, email: i.buyer.email },
    };
  }

  /** Confirms a gateway payment: the gateway says it's captured, for this order and the full amount. Safe to repeat. */
  private async settleOnline(p: { gateway_order_id: string }, gp: GatewayPayment, actorId: string | null, ip: string | null) {
    return this.db.tx(async (c: pg.PoolClient) => {
      const pay = (await c.query("SELECT id, invoice_id, org_id, status, amount_paise, currency FROM payments WHERE gateway_order_id = $1 FOR UPDATE", [p.gateway_order_id])).rows[0];
      if (!pay) return { status: "unknown" as const };
      if (pay.status === "confirmed") return { status: "confirmed" as const, already: true };
      if (gp.status === "failed") {
        await c.query("UPDATE payments SET status = 'failed', gateway_payment_id = $2, updated_at = now() WHERE id = $1 AND status = 'created'", [pay.id, gp.id]);
        return { status: "failed" as const };
      }
      if (gp.status !== "captured" || gp.orderId !== p.gateway_order_id || gp.amountPaise !== Number(pay.amount_paise) || gp.currency !== pay.currency) return { status: "pending" as const };
      const inv = (await c.query("SELECT id, org_id, number, status FROM invoices WHERE id = $1 FOR UPDATE", [pay.invoice_id])).rows[0];
      await c.query("UPDATE payments SET status = 'confirmed', gateway_payment_id = $2, reference = $2, decided_at = now(), updated_at = now() WHERE id = $1", [pay.id, gp.id]);
      if (inv.status === "open") await settleInvoice(c, inv, `${gp.id} (online)`);
      // Paid twice (say, by UPI and then online): keep the money's trail and tell the platform team.
      await this.audit.record({ orgId: pay.org_id, actorId, action: inv.status === "open" ? "billing.invoice_paid" : "billing.duplicate_payment", target: inv.number, detail: { method: "online", payment: gp.id }, ip }, c);
      return { status: "confirmed" as const, duplicate: inv.status !== "open" };
    });
  }

  async verifyOnline(user: AuthUser, orgId: string, id: string, b: z.infer<typeof VerifyBody>, ip: string | null) {
    const g = this.requireGateway();
    const i = await this.invoiceFor(user, orgId, id);
    const p = await this.db.one("SELECT gateway_order_id FROM payments WHERE invoice_id = $1 AND gateway_order_id = $2", [i.id, b.orderId]);
    if (!p || !g.checkoutSignatureValid(b.orderId, b.paymentId, b.signature)) throw new BadRequestException({ error: "payment_unverified", message: "SampMail couldn't verify that payment. If money left your account, contact SampMail billing with the payment ID." });
    let gp;
    try { gp = await g.confirm(b.paymentId, Number(i.total_paise), i.currency); }
    catch (e) { throw new ServiceUnavailableException({ error: "gateway_unavailable", message: `Your payment went through to the gateway, but SampMail couldn't confirm it yet (${(e as Error).message}). It will be confirmed automatically shortly.` }); }
    const r = await this.settleOnline(p, gp, user.id, ip);
    if (r.status === "confirmed") return { paid: true, duplicate: !!r.duplicate, message: r.duplicate ? `Payment received, but invoice ${i.number} was already paid. SampMail billing will refund the extra payment.` : `Invoice ${i.number} is paid. Thank you.` };
    if (r.status === "failed") throw new BadRequestException({ error: "payment_failed", message: "The payment failed. Nothing was charged; try again or choose another way to pay." });
    return { paid: false, message: "The gateway hasn't confirmed the payment yet. It will be marked paid as soon as it does." };
  }

  /** Gateway webhook: payments confirmed even if the person closed the page. Signed with the webhook secret. */
  async webhook(body: unknown, signature: string | undefined) {
    const g = this.gateway;
    if (!g || !Buffer.isBuffer(body)) throw new NotFoundException();
    if (!signature || !g.webhookSignatureValid(body, signature)) throw new UnauthorizedException({ error: "bad_signature", message: "Signature doesn't match." });
    const gp = g.parseWebhook(body);
    if (!gp?.orderId) return { ok: true, ignored: true };
    const r = await this.settleOnline({ gateway_order_id: gp.orderId }, gp, null, null);
    if (r.status === "unknown") this.log.warn(`Webhook for an order SampMail didn't create: ${gp.orderId}`);
    return { ok: true, status: r.status };
  }

  // Platform team ---------------------------------------------------------------------------------------------------

  async pending(user: AuthUser, status: string) {
    await this.billing.requirePlatform(user);
    return (await this.db.query(
      `SELECT p.id, p.method, p.status, p.currency, p.amount_paise::int, p.reference, p.note, p.reject_reason, p.created_at, p.decided_at,
              i.id AS invoice_id, i.number, i.status AS invoice_status, i.total_paise::int, o.name AS org_name, u.email AS claimed_by
         FROM payments p JOIN invoices i ON i.id = p.invoice_id JOIN organisations o ON o.id = p.org_id LEFT JOIN users u ON u.id = p.created_by
        WHERE p.status = $1 AND p.method IN ('upi', 'bank_transfer') ORDER BY p.created_at LIMIT 500`, [status])).rows;
  }

  async decide(user: AuthUser, id: string, b: z.infer<typeof DecideBody>, ip: string | null) {
    await this.billing.requirePlatform(user);
    const r = await this.db.tx(async (c: pg.PoolClient) => {
      const p = (await c.query("SELECT id, invoice_id, org_id, method, status, reference FROM payments WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!p || p.method === "online") throw new NotFoundException({ error: "not_found", message: "Payment not found." });
      if (p.status !== "claimed") throw new ConflictException({ error: "decided", message: `This payment is already ${p.status}.` });
      const inv = (await c.query("SELECT id, org_id, number, status FROM invoices WHERE id = $1 FOR UPDATE", [p.invoice_id])).rows[0];
      if (b.confirm) {
        if (inv.status !== "open") throw new ConflictException({ error: "not_open", message: `Invoice ${inv.number} is ${inv.status}. Reject this claim, or refund it.` });
        await c.query("UPDATE payments SET status = 'confirmed', decided_by = $2, decided_at = now(), updated_at = now() WHERE id = $1", [id, user.id]);
        await settleInvoice(c, inv, `${p.reference} (${p.method === "upi" ? "UPI" : "bank transfer"})`);
        // Any other claims for this invoice are no longer needed.
        await c.query("UPDATE payments SET status = 'rejected', reject_reason = 'Invoice paid by another payment', decided_by = $2, decided_at = now(), updated_at = now() WHERE invoice_id = $1 AND status = 'claimed'", [inv.id, user.id]);
      } else {
        await c.query("UPDATE payments SET status = 'rejected', reject_reason = $2, decided_by = $3, decided_at = now(), updated_at = now() WHERE id = $1", [id, b.reason, user.id]);
      }
      return { p, inv };
    });
    await this.audit.record({ orgId: r.p.org_id, actorId: user.id, action: b.confirm ? "billing.invoice_paid" : "billing.payment_rejected", target: r.inv.number, detail: { method: r.p.method, reference: r.p.reference, ...(b.confirm ? {} : { reason: b.reason }) }, ip });
    return { status: b.confirm ? "confirmed" : "rejected", number: r.inv.number };
  }
}

const uuid = new ParseUUIDPipe();
const ClaimBody = z.object({ method: z.enum(["upi", "bank_transfer"]), reference: z.string().trim().min(6, "Enter the payment reference (UTR).").max(40), note: z.string().trim().max(300).optional() });
const VerifyBody = z.object({ orderId: z.string().min(5).max(60), paymentId: z.string().min(5).max(60), signature: z.string().min(10).max(200) });
const DecideBody = z.discriminatedUnion("confirm", [
  z.object({ confirm: z.literal(true) }),
  z.object({ confirm: z.literal(false), reason: z.string().trim().min(3, "Say why, for the customer.").max(300) }),
]);

@Controller()
export class PaymentsController {
  constructor(private p: PaymentsService) {}
  @Get("orgs/:orgId/billing/invoices/:id/payment") options(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.p.options(u, o, id); }
  @Post("orgs/:orgId/billing/invoices/:id/claim") claim(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ClaimBody)) b: z.infer<typeof ClaimBody>, @Req() r: Request) { return this.p.claim(u, o, id, b, clientIp(r)); }
  @Post("orgs/:orgId/billing/invoices/:id/online") @HttpCode(200) online(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.p.startOnline(u, o, id, clientIp(r)); }
  @Post("orgs/:orgId/billing/invoices/:id/online/verify") @HttpCode(200) verify(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(VerifyBody)) b: z.infer<typeof VerifyBody>, @Req() r: Request) { return this.p.verifyOnline(u, o, id, b, clientIp(r)); }
  @Public() @Post("payments/razorpay/webhook") @HttpCode(200) webhook(@Req() r: Request, @Headers("x-razorpay-signature") sig: string | undefined) { return this.p.webhook(r.body, sig); }
  @Get("platform/payments") pending(@CurrentUser() u: AuthUser, @Query("status") status?: string) { return this.p.pending(u, ["claimed", "confirmed", "rejected"].includes(status ?? "") ? status! : "claimed"); }
  @Post("platform/payments/:id/decision") @HttpCode(200) decide(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(DecideBody)) b: z.infer<typeof DecideBody>, @Req() r: Request) { return this.p.decide(u, id, b, clientIp(r)); }
}
