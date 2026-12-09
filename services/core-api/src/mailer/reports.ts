/**
 * Reads bounce reports (RFC 3464 DSNs) and complaint reports (RFC 5965 ARF) that the relay forwards back.
 * Deliberately small: it only needs which message, what kind of report, and the status code.
 */

export type Report =
  | { kind: "bounce"; messageId: string | null; recipient: string | null; status: string; permanent: boolean; diagnostic: string | null }
  | { kind: "delay"; messageId: string | null; recipient: string | null; status: string; diagnostic: string | null }
  | { kind: "complaint"; messageId: string | null; recipient: string | null; feedbackType: string }
  | { kind: "unknown"; messageId: string | null };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** Unfolds header continuation lines so each field is on one line. */
const unfold = (s: string) => s.replace(/\r\n/g, "\n").replace(/\n[ \t]+/g, " ");

function field(text: string, name: string): string | null {
  const m = new RegExp(`^${name}:\\s*(.+)$`, "im").exec(text);
  return m ? m[1].trim() : null;
}

/** The message id comes from the per-message return address (bounces+<id>@…), or from our header in the returned original. */
export function messageIdFrom(raw: string, envelopeRecipient?: string | null): string | null {
  const verp = envelopeRecipient && new RegExp(`^bounces\\+(${UUID})@`, "i").exec(envelopeRecipient);
  if (verp) return verp[1].toLowerCase();
  const hdr = new RegExp(`^X-SampMail-Message-Id:\\s*(${UUID})`, "im").exec(unfold(raw));
  if (hdr) return hdr[1].toLowerCase();
  const to = new RegExp(`bounces\\+(${UUID})@`, "i").exec(raw);
  return to ? to[1].toLowerCase() : null;
}

const addr = (v: string | null) => v?.replace(/^rfc822;\s*/i, "").replace(/[<>]/g, "").trim().toLowerCase() ?? null;

export function parseReport(raw: string, envelopeRecipient?: string | null): Report {
  const text = unfold(raw);
  const messageId = messageIdFrom(raw, envelopeRecipient);
  const ctype = field(text, "Content-Type") ?? "";

  if (/report-type="?feedback-report/i.test(ctype) || /^Feedback-Type:/im.test(text)) {
    return { kind: "complaint", messageId, recipient: addr(field(text, "Original-Rcpt-To")), feedbackType: (field(text, "Feedback-Type") ?? "abuse").toLowerCase() };
  }

  const action = field(text, "Action")?.toLowerCase();
  const status = /^Status:\s*([245]\.\d{1,3}\.\d{1,3})/im.exec(text)?.[1] ?? null;
  if (/report-type="?delivery-status/i.test(ctype) || action) {
    const recipient = addr(field(text, "Final-Recipient") ?? field(text, "Original-Recipient"));
    const diagnostic = field(text, "Diagnostic-Code")?.replace(/^smtp;\s*/i, "") ?? null;
    if (action === "delayed" || status?.startsWith("4.")) return { kind: "delay", messageId, recipient, status: status ?? "4.0.0", diagnostic };
    if (action === "failed" || status?.startsWith("5.")) return { kind: "bounce", messageId, recipient, status: status ?? "5.0.0", permanent: true, diagnostic };
  }
  return { kind: "unknown", messageId };
}

/**
 * Should a permanent bounce stop future mail to the address?
 * Yes for "no such mailbox" style failures; no for policy or content rejections (5.7.x), which aren't about the address.
 */
export function shouldSuppress(status: string, diagnostic: string | null): boolean {
  if (/^5\.1\.[0-3]$|^5\.1\.6$|^5\.2\.1$/.test(status)) return true;
  if (status === "5.0.0" && diagnostic && /user unknown|no such (user|mailbox)|does not exist|mailbox unavailable/i.test(diagnostic)) return true;
  return false;
}
