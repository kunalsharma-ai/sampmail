import { parentPort } from "node:worker_threads";
import { simpleParser, type AddressObject } from "mailparser";
import { inspectFile, type FileReport } from "./inspect.js";

/**
 * Runs in a worker thread with its own memory limit (see Scanner): parses an incoming message and inspects its
 * attachments, so a hostile message can at worst kill this thread, never the API.
 */
export interface ScanResult {
  fromAddress: string; fromName: string; replyTo: string[]; subject: string; messageId: string | null;
  authResults: string | null; attachments: FileReport[];
}

const first = (a: AddressObject | AddressObject[] | undefined) => (Array.isArray(a) ? a[0] : a)?.value?.[0];
const all = (a: AddressObject | AddressObject[] | undefined) => (Array.isArray(a) ? a : a ? [a] : []).flatMap((x) => x.value).map((v) => (v.address ?? "").toLowerCase()).filter(Boolean);

parentPort!.on("message", async (raw: Uint8Array) => {
  try {
    const m = await simpleParser(Buffer.from(raw), { skipHtmlToText: true, skipTextToHtml: true, skipTextLinks: true, skipImageLinks: true });
    const ar = m.headers.get("authentication-results");
    const f = first(m.from);
    const out: ScanResult = {
      fromAddress: (f?.address ?? "").toLowerCase(), fromName: f?.name ?? "", replyTo: all(m.replyTo), subject: m.subject ?? "", messageId: m.messageId ?? null,
      authResults: Array.isArray(ar) ? String(ar[0]) : ar ? String(ar) : null,
      attachments: (m.attachments ?? []).slice(0, 100).map((a) => inspectFile(a.filename ?? (a.contentType === "message/rfc822" ? "attached message.eml" : "(no name)"), a.content)),
    };
    parentPort!.postMessage({ ok: true, result: out });
  } catch (e) {
    parentPort!.postMessage({ ok: false, error: (e as Error).message });
  }
});
