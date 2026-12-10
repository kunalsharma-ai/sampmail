import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { Queryable } from "../db/db.service.js";
import { cleanSubject, htmlToText, render } from "./render.js";

export interface ComposeInput { template?: string; content?: { subject: string; html: string; text?: string }; vars: Record<string, string> }

/**
 * Builds the email a send request asks for: a stored template filled with vars, or ready-made content from the
 * module. Shared by real sends and the simulator, so a sandbox key fails in exactly the same ways a live key would.
 */
export async function compose(q: Queryable, moduleId: string, moduleSlug: string, b: ComposeInput) {
  if (b.template) {
    const t = (await q.query("SELECT kind, subject, html, text_body, variables FROM mail_templates WHERE module_id = $1 AND slug = $2", [moduleId, b.template])).rows[0];
    if (!t) throw new NotFoundException({ error: "unknown_template", message: `No template called “${b.template}” for ${moduleSlug}.` });
    const missing = (t.variables as string[]).filter((v) => !(v in b.vars));
    if (missing.length) throw new BadRequestException({ error: "missing_variables", message: `The template needs: ${missing.join(", ")}.`, fields: missing.map((v) => ({ field: `vars.${v}`, problem: "Required by the template." })) });
    return { r: render(t, b.vars), slug: b.template, kind: t.kind as string | null };
  }
  const ct = b.content!;
  return { r: { subject: cleanSubject(ct.subject), html: ct.html, text: ct.text ?? htmlToText(ct.html) }, slug: "(content)", kind: null };
}
