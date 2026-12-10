/**
 * The text format shared by vCard (RFC 6350 / 2426) and iCalendar (RFC 5545): folded "content lines" of
 * NAME;PARAM=VALUE:value, grouped into BEGIN/END components. Enough to read the fields SampMail shows, and to change
 * them while keeping every property a phone or mail app wrote that SampMail doesn't know about.
 */
export interface Prop { group?: string; name: string; params: Record<string, string[]>; value: string }
export interface Component { name: string; props: Prop[]; children: Component[] }

export function unfold(text: string): string[] {
  return text.replace(/\r\n|\r/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter((l) => l.trim() !== "");
}

function splitOutsideQuotes(s: string, sep: string, limit = Infinity): string[] {
  const out: string[] = []; let cur = "", q = false;
  for (const ch of s) {
    if (ch === '"') q = !q;
    if (ch === sep && !q && out.length < limit - 1) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur); return out;
}

export function parseLine(line: string): Prop {
  // The value starts at the first ":" that isn't inside a quoted parameter value.
  let q = false, i = 0;
  for (; i < line.length; i++) { const c = line[i]; if (c === '"') q = !q; else if (c === ":" && !q) break; }
  const head = line.slice(0, i), value = line.slice(i + 1);
  const [nameWithGroup, ...params] = splitOutsideQuotes(head, ";");
  const dot = nameWithGroup.lastIndexOf(".");
  const p: Prop = { name: (dot >= 0 ? nameWithGroup.slice(dot + 1) : nameWithGroup).toUpperCase(), params: {}, value };
  if (dot >= 0) p.group = nameWithGroup.slice(0, dot);
  for (const x of params) {
    const [k, v = ""] = splitOutsideQuotes(x, "=", 2);
    const key = k.toUpperCase();
    // vCard 2.1/3.0 bare types ("TEL;CELL:…") are TYPE values.
    const vals = (v === "" && !x.includes("=") ? [k] : splitOutsideQuotes(v, ",")).map((y) => y.replace(/^"|"$/g, ""));
    const target = v === "" && !x.includes("=") ? "TYPE" : key;
    p.params[target] = [...(p.params[target] ?? []), ...vals];
  }
  return p;
}

export function parse(text: string): Component | null {
  const stack: Component[] = []; let root: Component | null = null;
  for (const line of unfold(text)) {
    const p = parseLine(line);
    if (p.name === "BEGIN") { const c: Component = { name: p.value.trim().toUpperCase(), props: [], children: [] }; if (stack.length) stack.at(-1)!.children.push(c); else root ??= c; stack.push(c); continue; }
    if (p.name === "END") { stack.pop(); continue; }
    stack.at(-1)?.props.push(p);
  }
  return root;
}

const paramValue = (v: string) => (/[;:,"]/.test(v) ? `"${v.replace(/"/g, "'")}"` : v);

/** Folds at 75 octets, as both formats require. */
function fold(line: string): string {
  const b = Buffer.from(line, "utf8");
  if (b.length <= 75) return line;
  const parts: string[] = []; let start = 0, limit = 75;
  while (start < b.length) {
    let end = Math.min(b.length, start + limit);
    while (end < b.length && (b[end] & 0xc0) === 0x80) end--; // don't split a UTF-8 character
    parts.push(b.subarray(start, end).toString("utf8")); start = end; limit = 74;
  }
  return parts.join("\r\n ");
}

export function serializeProp(p: Prop): string {
  const params = Object.entries(p.params).filter(([, v]) => v.length).map(([k, v]) => `;${k}=${v.map(paramValue).join(",")}`).join("");
  return fold(`${p.group ? `${p.group}.` : ""}${p.name}${params}:${p.value}`);
}

export function serialize(c: Component): string {
  return [`BEGIN:${c.name}`, ...c.props.map(serializeProp), ...c.children.map((x) => serialize(x).replace(/\r\n$/, "")), `END:${c.name}`].join("\r\n") + "\r\n";
}

/** TEXT values escape backslash, comma, semicolon and newline. */
export const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
export const unescapeText = (s: string) => s.replace(/\\([\\;,nN])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));

export const first = (c: Component, name: string) => c.props.find((p) => p.name === name);
export const all = (c: Component, name: string) => c.props.filter((p) => p.name === name);
