/**
 * Email block model and renderer.
 * Output is table-based HTML with inline styles, which is what real email clients
 * (Outlook desktop included) render reliably. No scripts, no external CSS.
 */

export type Block =
  | { id: string; type: "header"; brand: string; color: string }
  | { id: string; type: "heading"; text: string }
  | { id: string; type: "text"; text: string }
  | { id: string; type: "button"; label: string; url: string; color: string }
  | { id: string; type: "otp"; code: string; minutes: number }
  | { id: string; type: "invoice"; number: string; amount: string; due: string }
  | { id: string; type: "survey"; title: string; minutes: number; reward: string; url: string }
  | { id: string; type: "image"; alt: string; caption: string; src?: string; href?: string }
  | { id: string; type: "divider" }
  | { id: string; type: "footer"; text: string; unsubscribe: boolean };

export type BlockType = Block["type"];

export interface Template { name: string; subject: string; preheader: string; blocks: Block[] }

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Replace {{var}} with values; unknown variables are left visible so tests catch them. */
export function fill(text: string, data: Record<string, string>): string {
  return text.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (m, k: string) => (k in data ? data[k] : m));
}

export function variablesIn(t: Template): string[] {
  const all = JSON.stringify(t.blocks) + t.subject + t.preheader;
  return [...new Set([...all.matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi)].map((m) => m[1]))].sort();
}

const safeUrl = (u: string) => (/^https:\/\//i.test(u) || u.includes("{{") ? u : "#");

function blockHtml(b: Block, d: Record<string, string>): string {
  const f = (s: string) => esc(fill(s, d));
  const cell = (inner: string, pad = "8px 32px") => `<tr><td style="padding:${pad};font-family:Arial,Helvetica,sans-serif;">${inner}</td></tr>`;
  switch (b.type) {
    case "header": return `<tr><td style="background:${esc(b.color)};padding:22px 32px;font-family:Arial,Helvetica,sans-serif;font-size:20px;font-weight:bold;color:#ffffff;">${f(b.brand)}</td></tr>`;
    case "heading": return cell(`<h1 style="margin:0;font-size:24px;line-height:1.25;color:#111111;">${f(b.text)}</h1>`, "28px 32px 8px");
    case "text": return cell(`<p style="margin:0;font-size:16px;line-height:1.6;color:#333333;">${f(b.text).replace(/\n/g, "<br>")}</p>`);
    case "button": return cell(`<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:${esc(b.color)};border-radius:8px;"><a href="${esc(safeUrl(fill(b.url, d)))}" style="display:inline-block;padding:13px 24px;color:#ffffff;font-weight:bold;font-size:16px;text-decoration:none;">${f(b.label)}</a></td></tr></table>`, "16px 32px");
    case "otp": return cell(`<div style="font-size:14px;color:#555555;">Your code</div><div style="font-family:'Courier New',monospace;font-size:34px;letter-spacing:8px;font-weight:bold;color:#111111;padding:8px 0;">${f(b.code)}</div><div style="font-size:13px;color:#777777;">Expires in ${b.minutes} minutes. Never share this code.</div>`, "16px 32px");
    case "invoice": return cell(`<table role="presentation" width="100%" style="border:1px solid #e3e6ee;border-radius:8px;font-size:15px;color:#333333;"><tr><td style="padding:12px 16px;">Invoice</td><td align="right" style="padding:12px 16px;font-weight:bold;">${f(b.number)}</td></tr><tr><td style="padding:12px 16px;border-top:1px solid #e3e6ee;">Amount due</td><td align="right" style="padding:12px 16px;border-top:1px solid #e3e6ee;font-weight:bold;">${f(b.amount)}</td></tr><tr><td style="padding:12px 16px;border-top:1px solid #e3e6ee;">Due date</td><td align="right" style="padding:12px 16px;border-top:1px solid #e3e6ee;">${f(b.due)}</td></tr></table>`, "12px 32px");
    case "survey": return cell(`<table role="presentation" width="100%" style="background:#f4f6fc;border-radius:10px;"><tr><td style="padding:18px 20px;font-family:Arial,Helvetica,sans-serif;"><div style="font-size:18px;font-weight:bold;color:#111111;">${f(b.title)}</div><div style="font-size:14px;color:#555555;padding:6px 0 14px;">About ${b.minutes} minutes · ${f(b.reward)}</div><a href="${esc(safeUrl(fill(b.url, d)))}" style="display:inline-block;background:#315CF5;color:#ffffff;padding:11px 20px;border-radius:8px;font-weight:bold;text-decoration:none;">Start survey</a></td></tr></table>`, "12px 32px");
    case "image": {
      const src = b.src ? safeUrl(fill(b.src, d)) : "#";
      const pic = src !== "#"
        ? `<img src="${esc(src)}" alt="${f(b.alt)}" width="536" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:8px;">`
        : `<div role="img" aria-label="${f(b.alt) || "Image placeholder"}" style="background:#e9edf7;border-radius:8px;height:160px;line-height:160px;text-align:center;color:#4f5a73;font-size:14px;">${f(b.alt) || "Image"}</div>`;
      const href = b.href ? safeUrl(fill(b.href, d)) : "#";
      return cell(`${href !== "#" ? `<a href="${esc(href)}">${pic}</a>` : pic}${b.caption ? `<div style="font-size:13px;color:#777777;padding-top:6px;">${f(b.caption)}</div>` : ""}`);
    }
    case "divider": return cell(`<hr style="border:0;border-top:1px solid #e3e6ee;margin:8px 0;">`);
    case "footer": return `<tr><td style="padding:24px 32px 28px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#6b6b6b;">${f(b.text)}${b.unsubscribe ? `<br><a href="{{unsubscribe_url}}" style="color:#6b6b6b;">Unsubscribe</a>` : ""}</td></tr>`;
  }
}

export function renderHtml(t: Template, data: Record<string, string> = {}): string {
  const rows = t.blocks.map((b) => blockHtml(b, data)).join("\n");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(fill(t.subject, data))}</title></head>
<body style="margin:0;padding:0;background:#f2f4f8;">
<div style="display:none;max-height:0;overflow:hidden;">${esc(fill(t.preheader, data))}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f4f8;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;">
${rows}
</table></td></tr></table>
</body></html>`;
}

export function renderText(t: Template, data: Record<string, string> = {}): string {
  const f = (s: string) => fill(s, data);
  return t.blocks.map((b) => {
    switch (b.type) {
      case "header": return f(b.brand).toUpperCase();
      case "heading": return f(b.text);
      case "text": return f(b.text);
      case "button": return `${f(b.label)}: ${f(b.url)}`;
      case "otp": return `Your code: ${f(b.code)} (expires in ${b.minutes} minutes)`;
      case "invoice": return `Invoice ${f(b.number)} — ${f(b.amount)} due ${f(b.due)}`;
      case "survey": return `${f(b.title)} — about ${b.minutes} minutes, ${f(b.reward)}: ${f(b.url)}`;
      case "image": return b.alt ? `[${f(b.alt)}]` : "";
      case "divider": return "----";
      case "footer": return f(b.text) + (b.unsubscribe ? "\nUnsubscribe: {{unsubscribe_url}}" : "");
    }
  }).filter(Boolean).join("\n\n");
}

export interface Issue { level: "error" | "warning"; message: string; blockId?: string }

/** Pre-send checks: accessibility, links, compliance and size. */
export function checkTemplate(t: Template, kind: "marketing" | "transactional"): Issue[] {
  const issues: Issue[] = [];
  if (!t.subject.trim()) issues.push({ level: "error", message: "Add a subject line." });
  if (t.subject.length > 70) issues.push({ level: "warning", message: "Subject is over 70 characters; phones will cut it off." });
  if (!t.preheader.trim()) issues.push({ level: "warning", message: "Add preview text. It appears next to the subject in most inboxes." });
  for (const b of t.blocks) {
    if (b.type === "image" && !b.alt.trim()) issues.push({ level: "error", message: "An image has no description (alt text) for screen readers.", blockId: b.id });
    if ((b.type === "button" || b.type === "survey") && !/^https:\/\//i.test(b.url) && !b.url.includes("{{")) issues.push({ level: "error", message: "A link must start with https://", blockId: b.id });
    if (b.type === "image" && b.src && !/^https:\/\//i.test(b.src) && !b.src.includes("{{")) issues.push({ level: "error", message: "A picture's address must start with https://", blockId: b.id });
    if (b.type === "image" && b.href && !/^https:\/\//i.test(b.href) && !b.href.includes("{{")) issues.push({ level: "error", message: "A picture's link must start with https://", blockId: b.id });
    if (b.type === "image" && !b.src) issues.push({ level: "warning", message: "Add the picture's web address (https://…); until then the email shows a grey box.", blockId: b.id });
    if (b.type === "button" && /click here/i.test(b.label)) issues.push({ level: "warning", message: "“Click here” doesn't say where the link goes. Describe the action instead.", blockId: b.id });
  }
  const footer = t.blocks.find((b) => b.type === "footer") as Extract<Block, { type: "footer" }> | undefined;
  if (kind === "marketing" && !(footer && footer.unsubscribe)) issues.push({ level: "error", message: "Marketing emails must include an unsubscribe link." });
  if (kind === "transactional" && footer?.unsubscribe) issues.push({ level: "warning", message: "Transactional emails don't need an unsubscribe link; your app would have to supply {{unsubscribe_url}} with every send." });
  if (kind === "transactional" && t.blocks.some((b) => b.type === "survey")) issues.push({ level: "warning", message: "Survey invitations are marketing-style content. Send them as a campaign, not a transactional email." });
  const size = new TextEncoder().encode(renderHtml(t)).length;
  if (size > 102_000) issues.push({ level: "warning", message: "Over 102 KB. Gmail will clip the message." });
  return issues;
}
