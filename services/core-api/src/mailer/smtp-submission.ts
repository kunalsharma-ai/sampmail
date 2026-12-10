import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { SMTPServer, type SMTPServerSession } from "smtp-server";
import { simpleParser } from "mailparser";
import { CONFIG, type Config } from "../config.js";
import { SendService, type KeyContext } from "./send.service.js";

const MAX_RECIPIENTS = 50;
const MAX_SIZE = 10 * 1024 * 1024;

type SmtpError = Error & { responseCode?: number };
const smtpError = (code: number, message: string): SmtpError => Object.assign(new Error(message), { responseCode: code });
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** Plain-text-only messages still need an HTML part for the pipeline. */
export const textToHtml = (t: string) => `<div style="font-family:Arial,sans-serif;white-space:pre-wrap">${esc(t)}</div>`;

/** Maps an API error from SendService to an SMTP reply: limits and pauses are temporary (4xx), so clients retry. */
function toSmtp(e: unknown): SmtpError {
  const res = (e as { response?: { error?: string; message?: string } }).response;
  const msg = res?.message ?? (e as Error).message ?? "Something went wrong.";
  switch (res?.error) {
    case "rate_limited": return smtpError(451, `4.7.1 ${msg}`);
    case "module_paused": return smtpError(451, `4.3.2 ${msg}`);
    case "unauthenticated": return smtpError(535, `5.7.8 ${msg}`);
    case "ip_not_allowed": return smtpError(535, `5.7.8 ${msg}`);
    case "invalid_request": return smtpError(550, `5.6.0 ${msg}`);
    default: return smtpError(451, `4.3.0 Temporary problem, try again later.`);
  }
}

/**
 * SMTP submission (RFC 6409) for applications that can only send by SMTP. They sign in with any username and a
 * module API key as the password; every recipient becomes an ordinary message on that module, with the same
 * limits, suppression list, DKIM signing, retries and log as the HTTP API. The module's sender address is always used.
 */
@Injectable()
export class SmtpSubmission implements OnModuleDestroy {
  private server: SMTPServer | null = null;
  private log = new Logger("SmtpSubmission");
  constructor(@Inject(CONFIG) private config: Config, private sender: SendService) {}

  async start(port = this.config.smtpSubmission?.port, host = "0.0.0.0"): Promise<number> {
    const c = this.config.smtpSubmission;
    if (!c) throw new Error("SMTP submission isn't configured (SMTP_SUBMISSION_PORT).");
    this.server = new SMTPServer({
      name: c.publicHost ?? undefined,
      banner: "SampMail submission",
      secure: false,
      ...(c.tls ? { key: c.tls.key, cert: c.tls.cert } : {}),
      // Authentication is refused until STARTTLS, unless explicitly allowed for local testing.
      allowInsecureAuth: c.allowInsecure,
      disabledCommands: c.tls ? [] : ["STARTTLS"],
      authMethods: ["PLAIN", "LOGIN"],
      size: MAX_SIZE,
      logger: false,
      onAuth: (auth, session, cb) => {
        this.sender.authenticate(`Bearer ${auth.password ?? ""}`, session.remoteAddress ?? null)
          .then((ctx) => cb(null, { user: ctx }))
          .catch((e) => cb(toSmtp(e)));
      },
      onMailFrom: (_addr, session, cb) => (session.user ? cb() : cb(smtpError(530, "5.7.0 Sign in first (AUTH), using a module API key as the password."))),
      onRcptTo: (addr, session, cb) => {
        if (session.envelope.rcptTo.length >= MAX_RECIPIENTS) return cb(smtpError(452, `4.5.3 At most ${MAX_RECIPIENTS} recipients per message.`));
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr.address)) return cb(smtpError(553, "5.1.3 That isn't a valid email address."));
        cb();
      },
      onData: (stream, session, cb) => {
        this.accept(stream, session).then((r) => cb(null, r)).catch((e) => cb(e));
      },
    });
    this.server.on("error", (e) => this.log.error(e.message));
    await new Promise<void>((resolve, reject) => { this.server!.once("error", reject); this.server!.listen(port, host, () => resolve()); });
    const actual = (this.server.server.address() as { port: number }).port;
    this.log.log(`SMTP submission listening on :${actual}${c.tls ? " (STARTTLS)" : " (no TLS: local testing only)"}`);
    return actual;
  }

  private async accept(stream: NodeJS.ReadableStream, session: SMTPServerSession): Promise<string> {
    const ctx = session.user as unknown as KeyContext;
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    if ((stream as { sizeExceeded?: boolean }).sizeExceeded) throw smtpError(552, `5.3.4 Messages can be at most ${MAX_SIZE / 1024 / 1024} MB.`);
    const raw = Buffer.concat(chunks);
    const mail = await simpleParser(raw);
    if (mail.attachments.length) throw smtpError(554, "5.6.1 Attachments aren't supported yet. Link to the file instead.");
    const subject = (mail.subject ?? "").trim();
    if (!subject) throw smtpError(554, "5.6.0 The message needs a subject.");
    const text = mail.text?.trim() || undefined;
    const html = typeof mail.html === "string" && mail.html.trim() ? mail.html : text ? textToHtml(text) : null;
    if (!html) throw smtpError(554, "5.6.0 The message has no body.");

    // Same Message-ID and recipient = same message, so a client retrying after a dropped connection doesn't send twice.
    const msgId = mail.messageId ?? randomUUID();
    const ids: string[] = [];
    for (const r of session.envelope.rcptTo) {
      const key = "smtp-" + createHash("sha256").update(`${msgId}\n${r.address.toLowerCase()}`).digest("hex").slice(0, 48);
      try {
        const res = await this.sender.send(ctx, { to: r.address.toLowerCase(), content: { subject, html, text }, vars: {}, idempotencyKey: key }, { source: "smtp", ip: session.remoteAddress ?? null });
        ids.push(res.id);
      } catch (e) {
        // Recipients already queued stay queued; the client's retry is deduplicated by the key above.
        throw toSmtp(e);
      }
    }
    return `2.0.0 Queued as ${ids.join(",")}`;
  }

  async stop() {
    if (this.server) await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = null;
  }
  async onModuleDestroy() { await this.stop(); }
}
