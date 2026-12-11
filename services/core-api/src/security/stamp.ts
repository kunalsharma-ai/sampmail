import { createHmac, timingSafeEqual } from "node:crypto";
import type { Queryable } from "../db/db.service.js";

/** The X-SampMail-Threat header the scanner adds: signed, so a sender can't fake a "checked" or "released" stamp. */
export const THREAT_HEADER = "X-SampMail-Threat";

const sig = (key: Buffer, eventId: string, action: string) => createHmac("sha256", key).update(`threat:${eventId}:${action}`).digest("hex").slice(0, 32);
export const stampFor = (key: Buffer, eventId: string, action: string) => `v=1; action=${action}; id=${eventId}; sig=${sig(key, eventId, action)}`;

export function verifyStamp(key: Buffer, header: string | undefined | null): { eventId: string; action: string } | null {
  const m = /v=1; action=(\w+); id=([0-9a-f-]{36}); sig=([0-9a-f]{32})/.exec(header ?? "");
  if (!m) return null;
  const want = Buffer.from(sig(key, m[2], m[1])), got = Buffer.from(m[3]);
  return want.length === got.length && timingSafeEqual(want, got) ? { eventId: m[2], action: m[1] } : null;
}

/** Why a message in this mailbox carries a warning, from its verified stamp; null for unstamped or forged ones. */
export async function explainStamp(q: Queryable, key: Buffer, mailbox: string, header: string | undefined | null) {
  const s = verifyStamp(key, header);
  if (!s) return null;
  const e = (await q.query("SELECT kinds, reasons, created_at FROM threat_events WHERE id = $1 AND recipient = $2", [s.eventId, mailbox])).rows[0];
  return e ? { action: s.action as "warn" | "quarantine" | "released", kinds: e.kinds as string[], reasons: e.reasons as { kind: string; severity: string; detail: string; file?: string }[], at: e.created_at as string } : null;
}
