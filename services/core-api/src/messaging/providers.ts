import { createHmac, timingSafeEqual } from "node:crypto";

/** What to send: free text, or a pre-approved template (WhatsApp templates; DLT templates for Indian SMS). */
export interface Outgoing { to: string; text: string | null; template: { name: string; language?: string; params?: string[]; dltTemplateId?: string } | null }
export type SendResult = { ok: true; providerId: string | null } | { ok: false; retry: boolean; error: string };

export interface WhatsAppConfig { phoneNumberId: string }
export interface WhatsAppSecrets { accessToken: string; appSecret?: string; verifyToken?: string }
export interface HttpSmsConfig { url: string; senderId: string; bodyTemplate: string; idPath: string | null }
export interface HttpSmsSecrets { authHeader?: string; statusToken: string }

export const PROVIDERS = {
  standin: { label: "Stand-in (testing only: nothing is sent)", kinds: ["sms", "whatsapp"] },
  whatsapp_cloud: { label: "WhatsApp Cloud API (Meta)", kinds: ["whatsapp"] },
  http_sms: { label: "SMS gateway over HTTP (MSG91, Gupshup, Twilio and others)", kinds: ["sms"] },
} as const;
export type ProviderId = keyof typeof PROVIDERS;

const E164 = /^\+[1-9]\d{6,14}$/;
export const validPhone = (p: string) => E164.test(p);

/** Fills {{to}}, {{text}}, {{sender}}, {{dlt}}, {{template}} into a JSON or form body, escaping each value for JSON. */
export function fillBody(tpl: string, v: Record<string, string>) {
  const json = tpl.trimStart().startsWith("{");
  return tpl.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => {
    const val = v[k] ?? "";
    return json ? JSON.stringify(val).slice(1, -1) : encodeURIComponent(val);
  });
}

/** Reads a dotted path such as "data.id" or "messages.0.id" from a JSON response. */
export function pick(obj: unknown, path: string | null): string | null {
  if (!path) return null;
  let cur: unknown = obj;
  for (const k of path.split(".")) { if (cur == null || typeof cur !== "object") return null; cur = (cur as Record<string, unknown>)[k]; }
  return cur == null ? null : String(cur);
}

const retryable = (status: number) => status === 429 || status >= 500;
const timeout = () => AbortSignal.timeout(15_000);

export async function sendWhatsApp(graphUrl: string, cfg: WhatsAppConfig, sec: WhatsAppSecrets, m: Outgoing): Promise<SendResult> {
  const to = m.to.replace(/^\+/, "");
  const body = m.template
    ? { messaging_product: "whatsapp", to, type: "template", template: { name: m.template.name, language: { code: m.template.language ?? "en" },
        ...(m.template.params?.length ? { components: [{ type: "body", parameters: m.template.params.map((t) => ({ type: "text", text: t })) }] } : {}) } }
    : { messaging_product: "whatsapp", to, type: "text", text: { body: m.text ?? "", preview_url: false } };
  let res: Response;
  try {
    res = await fetch(`${graphUrl}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, { method: "POST", signal: timeout(),
      headers: { "content-type": "application/json", authorization: `Bearer ${sec.accessToken}` }, body: JSON.stringify(body) });
  } catch (e) { return { ok: false, retry: true, error: `WhatsApp didn't answer: ${(e as Error).message}` }; }
  const j = await res.json().catch(() => null) as { messages?: { id: string }[]; error?: { message?: string; code?: number } } | null;
  if (res.ok && j?.messages?.[0]?.id) return { ok: true, providerId: j.messages[0].id };
  return { ok: false, retry: retryable(res.status), error: `WhatsApp refused it (${res.status}): ${j?.error?.message ?? "no reason given"}` };
}

/** Meta signs webhook bodies with the app secret: X-Hub-Signature-256: sha256=<hex>. */
export function whatsappSignatureOk(appSecret: string, raw: Buffer, header: string | undefined) {
  const m = /^sha256=([0-9a-f]{64})$/.exec(header ?? "");
  if (!m) return false;
  const want = createHmac("sha256", appSecret).update(raw).digest();
  return timingSafeEqual(want, Buffer.from(m[1], "hex"));
}

/** Status updates in a WhatsApp webhook body. */
export function whatsappStatuses(body: unknown): { id: string; status: string; error: string | null }[] {
  const out: { id: string; status: string; error: string | null }[] = [];
  const entries = (body as { entry?: { changes?: { value?: { statuses?: { id: string; status: string; errors?: { title?: string; message?: string }[] }[] } }[] }[] })?.entry ?? [];
  for (const e of entries) for (const c of e.changes ?? []) for (const s of c.value?.statuses ?? [])
    if (typeof s.id === "string" && typeof s.status === "string") out.push({ id: s.id, status: s.status, error: s.errors?.[0] ? (s.errors[0].message ?? s.errors[0].title ?? "failed") : null });
  return out;
}

export async function sendHttpSms(cfg: HttpSmsConfig, sec: HttpSmsSecrets, m: Outgoing): Promise<SendResult> {
  const text = m.text ?? (m.template?.params ?? []).join(" ");
  const body = fillBody(cfg.bodyTemplate, { to: m.to, to_digits: m.to.replace(/^\+/, ""), text, sender: cfg.senderId, dlt: m.template?.dltTemplateId ?? "", template: m.template?.name ?? "" });
  const json = cfg.bodyTemplate.trimStart().startsWith("{");
  const headers: Record<string, string> = { "content-type": json ? "application/json" : "application/x-www-form-urlencoded" };
  if (sec.authHeader) { const i = sec.authHeader.indexOf(":"); if (i > 0) headers[sec.authHeader.slice(0, i).trim().toLowerCase()] = sec.authHeader.slice(i + 1).trim(); }
  let res: Response;
  try { res = await fetch(cfg.url, { method: "POST", headers, body, signal: timeout(), redirect: "error" }); }
  catch (e) { return { ok: false, retry: true, error: `The SMS gateway didn't answer: ${(e as Error).message}` }; }
  const textBody = await res.text().catch(() => "");
  if (!res.ok) return { ok: false, retry: retryable(res.status), error: `The SMS gateway refused it (${res.status}): ${textBody.slice(0, 200) || "no reason given"}` };
  let parsed: unknown = null; try { parsed = JSON.parse(textBody); } catch { /* not JSON */ }
  return { ok: true, providerId: pick(parsed, cfg.idPath) };
}

/** Maps the many words gateways use onto ours. */
export function normaliseStatus(s: string): "sent" | "delivered" | "read" | "failed" | null {
  const v = s.toLowerCase();
  if (["delivered", "delivrd", "success", "deliver"].includes(v)) return "delivered";
  if (v === "read") return "read";
  if (["sent", "submitted", "accepted", "queued", "sending"].includes(v)) return "sent";
  if (["failed", "undelivered", "undeliv", "rejected", "expired", "error", "dnd"].includes(v)) return "failed";
  return null;
}
