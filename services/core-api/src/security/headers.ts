/** Small, careful edits to a raw message's header block, leaving the body byte-for-byte as it was. */

export function splitMessage(raw: Buffer): { head: string; body: Buffer; eol: string } {
  const crlf = raw.indexOf("\r\n\r\n"), lf = raw.indexOf("\n\n");
  let at: number, sep: number;
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) { at = crlf; sep = 4; } else if (lf >= 0) { at = lf; sep = 2; } else { at = raw.length; sep = 0; }
  const head = raw.subarray(0, at).toString("latin1");
  return { head, body: raw.subarray(Math.min(raw.length, at + sep)), eol: sep === 2 ? "\n" : "\r\n" };
}

/** Header lines, each with its folded continuation lines. */
function fields(head: string): string[] {
  const out: string[] = [];
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1] += `\n${line}`;
    else if (line) out.push(line);
  }
  return out;
}

export function editHeaders(raw: Buffer, opts: { remove?: string[]; add?: [string, string][]; subjectTag?: string | null }): Buffer {
  const { head, body, eol } = splitMessage(raw);
  const drop = new Set((opts.remove ?? []).map((h) => h.toLowerCase()));
  let fs = fields(head).filter((f) => !drop.has(f.slice(0, f.indexOf(":")).trim().toLowerCase()));
  if (opts.subjectTag) {
    const i = fs.findIndex((f) => /^subject\s*:/i.test(f));
    const tag = opts.subjectTag;
    if (i < 0) fs.push(`Subject: ${tag}`);
    else if (!fs[i].replace(/^subject\s*:\s*/i, "").startsWith(tag)) fs[i] = fs[i].replace(/^(subject\s*:)\s*/i, `$1 ${tag} `);
  }
  // Added fields go first, where the receiving server's own trace headers belong.
  fs = [...(opts.add ?? []).map(([k, v]) => `${k}: ${v.replace(/[\r\n]+/g, " ")}`), ...fs];
  return Buffer.concat([Buffer.from(fs.map((f) => f.replace(/\n/g, eol)).join(eol) + eol + eol, "latin1"), body]);
}
