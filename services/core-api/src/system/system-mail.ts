import { Inject, Injectable, Logger } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { SendService } from "../mailer/send.service.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A simple, accessible email layout for SampMail's own messages. All values passed in are escaped here. */
export function layout(o: { heading: string; paragraphs: string[]; button?: { label: string; url: string }; footer: string }) {
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f6fb;font-family:Segoe UI,Arial,sans-serif;color:#10182c">
<table role="presentation" width="100%" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
<tr><td><p style="font-size:14px;color:#315cf5;font-weight:700;margin:0 0 16px">SampMail</p>
<h1 style="font-size:22px;margin:0 0 16px">${esc(o.heading)}</h1>
${o.paragraphs.map((p) => `<p style="font-size:15px;line-height:1.55;margin:0 0 14px">${esc(p)}</p>`).join("\n")}
${o.button ? `<p style="margin:22px 0"><a href="${esc(o.button.url)}" style="background:#315cf5;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600;display:inline-block">${esc(o.button.label)}</a></p>
<p style="font-size:13px;color:#5b6478;margin:0 0 14px">Or paste this link into your browser:<br><span style="word-break:break-all">${esc(o.button.url)}</span></p>` : ""}
<p style="font-size:13px;color:#5b6478;margin:20px 0 0">${esc(o.footer)}</p></td></tr></table></body></html>`;
  const text = [o.heading, "", ...o.paragraphs.flatMap((p) => [p, ""]), ...(o.button ? [`${o.button.label}: ${o.button.url}`, ""] : []), o.footer].join("\n");
  return { html, text };
}

export type SystemSend = { sent: true; messageId: string } | { sent: false; reason: string };

/**
 * Sends SampMail's own emails (password resets, invitations) through a normal module, so they get the same DKIM
 * signing, retries, bounce handling and message log as any other mail. The module is chosen in Super
 * Admin → Services (or by SYSTEM_MAIL_MODULE).
 */
@Injectable()
export class SystemMail {
  private log = new Logger("SystemMail");
  constructor(private db: Db, private sender: SendService, @Inject(CONFIG) private config: Config) {}

  get configured() { return !!this.config.systemMail && !!this.config.webAppUrl; }

  link(kind: "reset" | "invite" | "mailbox-confirm" | "mailbox-reset", token: string) {
    return `${this.config.webAppUrl}/#${kind}=${encodeURIComponent(token)}`;
  }

  async send(to: string, subject: string, body: { html: string; text: string }, idempotencyKey: string, expiresIn?: number): Promise<SystemSend> {
    const sm = this.config.systemMail;
    if (!sm || !this.config.webAppUrl) return { sent: false, reason: "Email from SampMail isn't set up on this server (Super Admin → Services)." };
    const m = await this.db.one(
      "SELECT md.id, md.slug, md.org_id FROM mail_modules md JOIN organisations o ON o.id = md.org_id WHERE o.slug = $1 AND md.slug = $2",
      [sm.orgSlug, sm.moduleSlug]);
    if (!m) {
      this.log.error(`SampMail's own sender ${sm.orgSlug}/${sm.moduleSlug} doesn't exist.`);
      return { sent: false, reason: "The module for SampMail's own email doesn't exist. Ask the administrator to choose one in Super Admin → Services." };
    }
    try {
      const r = await this.sender.send({ keyId: "", orgId: m.org_id, moduleId: m.id, moduleSlug: m.slug }, { to, content: { subject, ...body }, vars: {}, idempotencyKey, expiresIn }, { billed: false, source: "system" });
      if (r.status === "suppressed") return { sent: false, reason: "This address is on the suppression list (it bounced or reported spam before)." };
      return { sent: true, messageId: r.id };
    } catch (e) {
      const msg = (e as { response?: { message?: string } }).response?.message ?? (e as Error).message;
      this.log.error(`System email to ${to} not queued: ${msg}`);
      return { sent: false, reason: msg };
    }
  }
}
