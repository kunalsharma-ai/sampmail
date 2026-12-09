import { Controller, Headers, HttpCode, Inject, Injectable, Post, Query, Req, UnauthorizedException, BadRequestException } from "@nestjs/common";
import type { Request } from "express";
import { timingSafeEqual } from "node:crypto";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Public } from "../common/auth.js";
import { sha256 } from "../crypto/tokens.js";
import { parseReport, shouldSuppress } from "./reports.js";
import { WebhookService } from "./webhooks.js";

@Injectable()
export class InboundService {
  constructor(private db: Db, private hooks: WebhookService) {}

  /** Applies one bounce or complaint report. Returns what was done, for the relay's logs. */
  async apply(raw: string, rcpt: string | null) {
    const r = parseReport(raw, rcpt);
    if (r.kind === "unknown" || !r.messageId) return { handled: false, reason: r.kind === "unknown" ? "Not a bounce or complaint report" : "No SampMail message id found" };
    return this.db.tx(async (c) => {
      const m = (await c.query("SELECT id, org_id, to_email, status FROM messages WHERE id = $1 FOR UPDATE", [r.messageId])).rows[0];
      if (!m) return { handled: false, reason: "Unknown message id" };
      const ev = (type: string, detail: string) => c.query("INSERT INTO message_events (message_id, type, detail) VALUES ($1,$2,$3)", [m.id, type, detail]);

      if (r.kind === "delay") {
        await ev("delayed", `The receiving server is delaying it (${r.status}${r.diagnostic ? `: ${r.diagnostic}` : ""}). The relay keeps trying.`);
        await this.hooks.enqueue(c, m.id, "message.delayed", { status: r.status, diagnostic: r.diagnostic });
        return { handled: true, kind: "delay" };
      }
      if (r.kind === "bounce") {
        const suppress = shouldSuppress(r.status, r.diagnostic);
        await c.query("UPDATE messages SET status = 'bounced', relay_response = $2 WHERE id = $1", [m.id, `${r.status} ${r.diagnostic ?? ""}`.trim()]);
        await ev("bounced", `The receiving server refused it (${r.status}${r.diagnostic ? `: ${r.diagnostic}` : ""}).`);
        if (suppress) {
          await c.query("INSERT INTO suppressions (org_id, email, reason) VALUES ($1,$2,'hard_bounce') ON CONFLICT DO NOTHING", [m.org_id, m.to_email]);
          await ev("suppressed", "The address doesn't exist, so it was added to the suppression list.");
        }
        await this.hooks.enqueue(c, m.id, "message.bounced", { status: r.status, diagnostic: r.diagnostic, suppressed: suppress });
        return { handled: true, kind: "bounce", suppressed: suppress };
      }
      await c.query("UPDATE messages SET status = 'complained' WHERE id = $1", [m.id]);
      await c.query("INSERT INTO suppressions (org_id, email, reason) VALUES ($1,$2,'complaint') ON CONFLICT DO NOTHING", [m.org_id, m.to_email]);
      await ev("complained", `The recipient marked it as spam (${r.feedbackType}). They won't be emailed again.`);
      await this.hooks.enqueue(c, m.id, "message.complained", { feedbackType: r.feedbackType });
      return { handled: true, kind: "complaint", suppressed: true };
    });
  }
}

/**
 * The relay (Postfix) posts bounce and complaint mail here, e.g. from a pipe transport:
 *   curl -sf -X POST "https://core-api/v1/relay/inbound?rcpt=${recipient}" -H "Authorization: Bearer $TOKEN" -H "Content-Type: message/rfc822" --data-binary @-
 */
@Controller("relay")
export class InboundController {
  private tokenHash: Buffer | null;
  constructor(private inbound: InboundService, @Inject(CONFIG) config: Config) {
    this.tokenHash = config.relayInboundToken ? sha256(config.relayInboundToken) : null;
  }

  @Public() @Post("inbound") @HttpCode(200)
  async receive(@Headers("authorization") auth: string | undefined, @Query("rcpt") rcpt: string | undefined, @Req() req: Request) {
    const given = /^Bearer (\S+)$/.exec(auth ?? "")?.[1];
    if (!this.tokenHash || !given || !timingSafeEqual(sha256(given), this.tokenHash)) throw new UnauthorizedException({ error: "unauthenticated", message: "Relay token missing or wrong." });
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : typeof req.body === "string" ? req.body : null;
    if (!raw) throw new BadRequestException({ error: "invalid_request", message: "Send the report as the raw message with Content-Type: message/rfc822." });
    return this.inbound.apply(raw, rcpt ?? null);
  }
}
