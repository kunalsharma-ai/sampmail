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
