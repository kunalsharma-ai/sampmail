/** Minimal, safe templating: {{name}} placeholders. Values are HTML-escaped in HTML bodies. */
const VAR = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]{0,40})\s*\}\}/g;

export function variablesIn(...parts: string[]): string[] {
  const out = new Set<string>();
  for (const p of parts) for (const m of p.matchAll(VAR)) out.add(m[1]);
  return [...out].sort();
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function fill(template: string, vars: Record<string, string>, html: boolean): string {
  return template.replace(VAR, (_, k: string) => (html ? esc(vars[k] ?? "") : vars[k] ?? ""));
}

/** Subject lines can't contain line breaks (header injection). */
export const cleanSubject = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

export function render(t: { subject: string; html: string; text_body: string }, vars: Record<string, string>) {
  return { subject: cleanSubject(fill(t.subject, vars, false)), html: fill(t.html, vars, true), text: fill(t.text_body, vars, false) };
}

/** Plain-text version of an HTML email, for modules that send ready-made HTML without a text part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|h[1-6]|li|table)>/gi, "\n")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, t) => `${t.replace(/<[^>]+>/g, "")} (${href})`)
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
