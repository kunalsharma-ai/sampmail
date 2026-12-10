/**
 * mailto: links opened in SampMail (the desktop and mobile apps register SampMail as the mail app; on the web,
 * navigator.registerProtocolHandler can do the same). They arrive as the address hash "#mailto:…", which opens
 * My Email with a new message filled in.
 */
export interface MailtoDraft { to: string; cc: string; bcc: string; subject: string; body: string }
const KEY = "sampmail.mailto";

/** RFC 6068: mailto:a@x,b@y?cc=…&subject=…&body=… */
export function parseMailto(link: string): MailtoDraft | null {
  if (!/^mailto:/i.test(link)) return null;
  const rest = link.slice(7);
  const q = rest.indexOf("?");
  const dec = (s: string) => { try { return decodeURIComponent(s.replace(/\+/g, "%2B")); } catch { return s; } };
  const out: MailtoDraft = { to: dec(q < 0 ? rest : rest.slice(0, q)), cc: "", bcc: "", subject: "", body: "" };
  if (q >= 0) for (const part of rest.slice(q + 1).split("&")) {
    const [k, v = ""] = part.split("=");
    const key = k.toLowerCase(), val = dec(v);
    if (key === "to") out.to = [out.to, val].filter(Boolean).join(", ");
    else if (key === "cc" || key === "bcc" || key === "subject" || key === "body") out[key] = val;
  }
  out.to = out.to.split(",").map((s) => s.trim()).filter(Boolean).join(", ");
  return out;
}

/** Called when the address hash is "#mailto:…": keeps the message for My Email, which opens it. */
export function stashMailto(hash: string) {
  const d = parseMailto(decodeURIComponent(hash));
  if (!d) return false;
  try { sessionStorage.setItem(KEY, JSON.stringify(d)); } catch { /* storage blocked */ }
  window.dispatchEvent(new Event("sampmail:mailto"));
  return true;
}

export function takeMailto(): MailtoDraft | null {
  try { const v = sessionStorage.getItem(KEY); if (v) sessionStorage.removeItem(KEY); return v ? JSON.parse(v) : null; } catch { return null; }
}
