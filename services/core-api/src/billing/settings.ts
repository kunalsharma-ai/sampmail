import { BadRequestException, Body, Controller, Get, Inject, Injectable, NotFoundException, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { CONFIG, GSTIN, INVOICE_PREFIX, RAZORPAY_API, RAZORPAY_KEY, UPI_ID, type Config, type Seller } from "../config.js";
import { open, seal } from "../crypto/secretbox.js";
import { Db, type Queryable } from "../db/db.service.js";
import { PlatformAccess } from "../platform/staff.js";
import { RazorpayGateway, type PaymentGateway } from "./gateway.js";

/**
 * SampMail's own invoice details and payment gateway. Super Admin sets them; until it has, the SELLER_* and RAZORPAY_*
 * environment variables apply, so servers set up that way keep working. Once saved there, only the saved values count.
 */

interface Row { seller: Seller; razorpay_key_id: string | null; razorpay_secret_enc: string | null; razorpay_webhook_enc: string | null }
type Razorpay = NonNullable<Config["payments"]>;
const SECRET_AAD = "billing:razorpay_secret", WEBHOOK_AAD = "billing:razorpay_webhook";

@Injectable()
export class BillingSettings {
  constructor(private db: Db, private audit: AuditService, private staff: PlatformAccess, @Inject(CONFIG) private config: Config) {}

  /** q: inside a transaction pass its client, so it doesn't wait for a second connection. */
  private async row(q: Queryable = this.db.pool): Promise<Row | null> {
    return (await q.query("SELECT seller, razorpay_key_id, razorpay_secret_enc, razorpay_webhook_enc FROM platform_billing_settings")).rows[0] ?? null;
  }

  private razorpay(row: Row | null): Razorpay | null {
    if (!row) return this.config.payments ?? null;
    if (!row.razorpay_key_id) return null;
    const key = this.config.secretKey;
    return {
      gateway: "razorpay", keyId: row.razorpay_key_id, keySecret: open(key, row.razorpay_secret_enc!, SECRET_AAD),
      webhookSecret: row.razorpay_webhook_enc ? open(key, row.razorpay_webhook_enc, WEBHOOK_AAD) : null, apiUrl: this.config.razorpayApiUrl ?? RAZORPAY_API,
    };
  }

  async seller(q?: Queryable): Promise<Seller | null> {
    const row = await this.row(q);
    return row ? row.seller : this.config.seller ?? null;
  }

  async gateway(): Promise<PaymentGateway | null> {
    const r = this.razorpay(await this.row());
    return r && new RazorpayGateway(r);
  }

  private async require(user: AuthUser) {
    await this.staff.require(user, "platform.billing");
    if (this.config.product !== "cloud") throw new NotFoundException({ error: "not_found", message: "Billing is part of SampMail Cloud only." });
  }

  /** Secrets are never sent back, only whether they're set. */
  async view(user: AuthUser) {
    await this.require(user);
    const row = await this.row(), r = this.razorpay(row);
    return {
      seller: row ? row.seller : this.config.seller ?? null,
      razorpay: r && { keyId: r.keyId, webhookSecretSet: !!r.webhookSecret },
      webhookUrl: this.config.publicApiUrl ? `${this.config.publicApiUrl}/v1/payments/razorpay/webhook` : null,
      savedHere: !!row,
    };
  }

  async save(user: AuthUser, b: z.infer<typeof SettingsBody>, ip: string | null) {
    await this.require(user);
    const seller: Seller = { ...b.seller, stateCode: b.seller.gstin.slice(0, 2) };
    let secret: string | null = null, webhook: string | null = null;
    if (b.razorpay) {
      // A secret left empty keeps the current one, unless the key it belongs to changes.
      const now = this.razorpay(await this.row()), same = now?.keyId === b.razorpay.keyId ? now : null;
      secret = b.razorpay.keySecret || same?.keySecret || null;
      if (!secret) throw new BadRequestException({ error: "invalid_request", message: "Enter the key secret that belongs to this Razorpay key.", fields: [{ field: "razorpay.keySecret", problem: "Required for a new key." }] });
      webhook = b.razorpay.webhookSecret || same?.webhookSecret || null;
    }
    const key = this.config.secretKey;
    await this.db.query(
      `INSERT INTO platform_billing_settings (seller, razorpay_key_id, razorpay_secret_enc, razorpay_webhook_enc) VALUES ($1, $2, $3, $4)
       ON CONFLICT (only_row) DO UPDATE SET seller = $1, razorpay_key_id = $2, razorpay_secret_enc = $3, razorpay_webhook_enc = $4, updated_at = now()`,
      [seller, b.razorpay?.keyId ?? null, secret && seal(key, secret, SECRET_AAD), webhook && seal(key, webhook, WEBHOOK_AAD)]);
    await this.audit.record({ actorId: user.id, action: "platform.billing_settings_saved", target: seller.legalName, ip,
      detail: { seller, razorpayKeyId: b.razorpay?.keyId ?? null, secretChanged: !!b.razorpay?.keySecret, webhookSecretChanged: !!b.razorpay?.webhookSecret } });
    return this.view(user);
  }
}

const optional = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
const SettingsBody = z.object({
  seller: z.object({
    legalName: z.string().trim().min(2, "Enter the legal name.").max(200),
    gstin: z.string().trim().toUpperCase().regex(GSTIN, "Enter the 15-character GSTIN."),
    address: z.string().trim().min(5, "Enter the address.").max(500),
    email: z.string().trim().max(254).email("Enter an email address."),
    invoicePrefix: z.string().trim().toUpperCase().regex(INVOICE_PREFIX, "1 to 5 letters or digits."),
    bankDetails: optional(1000),
    upiId: optional(330).refine((v) => !v || UPI_ID.test(v), "Enter a UPI ID like name@bank."),
    lut: optional(60),
  }),
  razorpay: z.object({
    keyId: z.string().trim().max(100).regex(RAZORPAY_KEY, "Looks like rzp_live_… or rzp_test_…"),
    keySecret: optional(200), webhookSecret: optional(200),
  }).nullable(),
});

@Controller("platform/billing-settings")
export class BillingSettingsController {
  constructor(private s: BillingSettings) {}
  @Get() get(@CurrentUser() u: AuthUser) { return this.s.view(u); }
  @Put() save(@CurrentUser() u: AuthUser, @Body(new Zod(SettingsBody)) b: z.infer<typeof SettingsBody>, @Req() r: Request) { return this.s.save(u, b, clientIp(r)); }
}
