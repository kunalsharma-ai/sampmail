/** Helpers for the HTML mail editor: cleaning HTML before it goes into the page, and building replies and forwards. */
import DOMPurify from "dompurify";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

let hooked = false;
function hook() {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    const el = node as HTMLElement;
    // Nothing in a message may sit on top of the app (fixed or absolute layers), and links open in a new tab.
    if (el.style) { el.style.removeProperty("position"); el.style.removeProperty("z-index"); }
    if (el.tagName === "A" && el.getAttribute("href")) { el.setAttribute("target", "_blank"); el.setAttribute("rel", "noopener noreferrer"); }
    // Remote pictures are parked until the message is sent, so editing a reply doesn't tell the sender it was read.
    if (el.tagName === "IMG" && parking) {
      const src = el.getAttribute("src");
      if (src && /^(https?:)?\/\//i.test(src)) { el.setAttribute("data-sm-src", src); el.removeAttribute("src"); el.setAttribute("alt", el.getAttribute("alt") || "Picture"); }
    }
    if (parking && el.style?.backgroundImage && /url\(/i.test(el.style.backgroundImage)) el.style.removeProperty("background-image");
  });
}
let parking = false;

/**
 * Makes HTML safe to put in the editor: no scripts, frames, forms, event handlers or style sheets (which would restyle
 * the whole app). With parkRemote, internet pictures are kept but not loaded until sending.
 */
export function cleanHtml(html: string, opts: { parkRemote?: boolean } = {}): string {
  hook();
  parking = !!opts.parkRemote;
  try {
    return DOMPurify.sanitize(html, {
      FORBID_TAGS: ["style", "link", "meta", "base", "form", "input", "button", "select", "textarea", "iframe", "frame", "object", "embed", "svg", "math", "video", "audio", "title"],
      FORBID_ATTR: ["id", "srcset", "contenteditable"],
      ADD_ATTR: ["target", "data-sm-src"],
      ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|tel:|cid:|data:image\/(?:png|jpe?g|gif|webp|bmp);base64,|#)/i,
    });
  } finally { parking = false; }
}

/** The editor's HTML as it should be sent: parked pictures put back. */
export function htmlForSending(html: string): string {
  const d = new DOMParser().parseFromString(`<body>${cleanHtml(html)}</body>`, "text/html");
  d.querySelectorAll("img[data-sm-src]").forEach((img) => { img.setAttribute("src", img.getAttribute("data-sm-src")!); img.removeAttribute("data-sm-src"); });
  // Quotes and code look the same in mail apps as in the editor (mail apps ignore the app's style sheet).
  const look: Record<string, string> = { blockquote: "margin:0 0 0 12px;padding-left:10px;border-left:3px solid #b5c4df;color:#46526a", pre: "font-family:Consolas,'Courier New',monospace;background:#f3f6fd;padding:8px;white-space:pre-wrap" };
  for (const [tag, css] of Object.entries(look)) d.querySelectorAll<HTMLElement>(`${tag}:not([style])`).forEach((el) => el.setAttribute("style", css));
  return d.body.innerHTML;
}

/** Plain text as the reader sees it (for the confidential portal, which shows text). */
export function htmlToPlain(html: string): string {
  const d = new DOMParser().parseFromString(`<body>${cleanHtml(html)}</body>`, "text/html");
  d.querySelectorAll("br").forEach((b) => b.replaceWith("\n"));
  d.querySelectorAll("p, div, h1, h2, h3, h4, h5, h6, li, tr, blockquote, hr, table").forEach((b) => b.append("\n"));
  d.querySelectorAll("li").forEach((li) => li.prepend("• "));
  return (d.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

/** Plain text shown as HTML, line by line. */
export function textToHtml(text: string): string {
  if (!text) return "";
  return text.split("\n").map((l) => `<div>${l ? esc(l).replace(/ {2}/g, " &nbsp;") : "<br>"}</div>`).join("");
}

/** True when the editor holds nothing a reader would see. */
export const isBlank = (html: string) => !html || !/<(img|table|hr)\b/i.test(html) && !htmlToPlain(html).trim();

export const DEFAULT_FONT = "font-family:Calibri,Carlito,'Segoe UI',Arial,sans-serif;font-size:11pt;color:#1f2937";
/** Wraps the message in the default font, so it looks the same in every mail app. */
export const withDefaultFont = (html: string) => `<div style="${DEFAULT_FONT}">${html}</div>`;

interface Addr { name: string; address: string }
const person = (a: Addr) => (a.name ? `${esc(a.name)} &lt;${esc(a.address)}&gt;` : esc(a.address));
const people = (l: Addr[]) => l.map(person).join("; ");

/**
 * The original message under a reply or forward, laid out the way desktop mail apps do: a line, a From / Sent / To /
 * Cc / Subject block, then the message with its formatting.
 */
export function quoteBlock(m: { from: Addr[]; to: Addr[]; cc: Addr[]; date: string | null; subject: string; html: string | null; text: string }, sent: string, opts: { parkRemote: boolean }): string {
  const head = [
    `<b>From:</b> ${people(m.from)}`,
    `<b>Sent:</b> ${esc(sent)}`,
    m.to.length ? `<b>To:</b> ${people(m.to)}` : "",
    m.cc.length ? `<b>Cc:</b> ${people(m.cc)}` : "",
    `<b>Subject:</b> ${esc(m.subject)}`,
  ].filter(Boolean).join("<br>");
  const body = m.html ? cleanHtml(m.html, { parkRemote: opts.parkRemote }) : textToHtml(m.text);
  return `<div data-sm-quote=""><hr style="border:none;border-top:1px solid #b5c4df;margin:12px 0 8px"><div style="font-size:11pt">${head}</div><div><br></div>${body}</div>`;
}
