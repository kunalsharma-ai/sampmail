import { BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import type pg from "pg";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import type { Seller } from "../config.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { BillingService, settleInvoice } from "./billing.js";
import type { GatewayPayment } from "./gateway.js";
import { paymentMethods } from "./payment-methods.js";
import { BillingSettings } from "./settings.js";

/**
 * Paying invoices three ways:
 * - Online, through a payment gateway (Razorpay: cards, UPI apps, net banking, wallets). The gateway confirms the
 *   payment, so the invoice is marked paid straight away; a webhook covers people who close the page too early.
 * - UPI to SampMail's own UPI ID, from a QR code. A plain UPI ID doesn't tell anyone that money arrived, so the
 *   customer enters the UPI reference (UTR) and the platform team confirms it against the bank statement.
 * - Bank transfer (NEFT, RTGS, IMPS): the same, with the bank reference.
 * Nothing is marked paid until money is confirmed: a claim is only "waiting for confirmation".
 */

// --- Service --------------------------------------------------------------------------------------------------------

type InvoiceRow = { id: string; org_id: string; number: string; status: string; total_paise: string | number; currency: string; buyer: { legalName: string; email: string } };
const UTR = /^[A-Za-z0-9]{6,30}$/;

@Injectable()
export class PaymentsService {
  private log = new Logger("Payments");
  constructor(private db: Db, private audit: AuditService, private access: AccessService, private billing: BillingService,
    private settings: BillingSettings) {}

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
  upiUri(s: Seller, i: InvoiceRow) {
    const q = [["pa", s.upiId!], ["pn", s.legalName.slice(0, 50)], ["am", (Number(i.total_paise) / 100).toFixed(2)], ["cu", "INR"], ["tn", `Invoice ${i.number}`]];
    return "upi://pay?" + q.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  }

  async options(user: AuthUser, orgId: string, id: string) {
    const i = await this.invoiceFor(user, orgId, id);
    const seller = await this.settings.seller(), gateway = await this.settings.gateway();
    const m = paymentMethods(seller, gateway, i.currency);
    const payments = (await this.db.query(
      `SELECT id, method, status, amount_paise::int, reference, note, reject_reason, gateway_payment_id, created_at, decided_at
         FROM payments WHERE invoice_id = $1 AND status <> 'created' ORDER BY created_at DESC`, [id])).rows;
    return {
      invoice: { id: i.id, number: i.number, status: i.status, totalPaise: Number(i.total_paise), currency: i.currency },
      methods: m.methods,
      online: m.online,
      upi: m.upi && i.status === "open" ? { ...m.upi, uri: this.upiUri(seller!, i) } : m.upi,
      bank: m.bank,
      payments,
      waiting: payments.some((p) => p.status === "claimed"),
    };
  }

  /** "I've paid": a UPI or bank transfer reference for the platform team to confirm. */
  async claim(user: AuthUser, orgId: string, id: string, b: z.infer<typeof ClaimBody>, ip: string | null) {
    const i = await this.invoiceFor(user, orgId, id);
    this.requireOpen(i);
    const m = paymentMethods(await this.settings.seller(), await this.settings.gateway(), i.currency);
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

  private async requireOnline() {
    const g = await this.settings.gateway(), seller = await this.settings.seller();
    if (!g || !seller) throw new ServiceUnavailableException({ error: "online_unavailable", message: "Online payment isn't set up on this server. Pay by UPI or bank transfer." });
    return { g, seller };
  }

  async startOnline(user: AuthUser, orgId: string, id: string, ip: string | null) {
    const { g, seller } = await this.requireOnline();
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
      name: seller.legalName, description: `Invoice ${i.number}`, prefill: { name: i.buyer.legalName, email: i.buyer.email },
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
    const { g } = await this.requireOnline();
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
    const g = await this.settings.gateway();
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
