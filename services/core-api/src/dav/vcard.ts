import { randomUUID } from "node:crypto";
import { all, escapeText, first, parse, serialize, unescapeText, type Component, type Prop } from "./content-lines.js";

export interface ContactFields {
  name: string; firstName: string; lastName: string;
  emails: { type: string; value: string }[]; phones: { type: string; value: string }[];
  org: string; title: string; note: string; birthday: string | null;
}

const typeOf = (p: Prop) => (p.params.TYPE ?? []).map((t) => t.toLowerCase()).find((t) => ["work", "home", "cell", "mobile", "other"].includes(t)) ?? "";
const text = (p: Prop | undefined) => (p ? unescapeText(p.value) : "");

/** Reads the fields SampMail shows. Null when the text isn't a vCard. */
export function readContact(vcard: string): (ContactFields & { uid: string | null }) | null {
  const c = parse(vcard);
  if (!c || c.name !== "VCARD") return null;
  const n = first(c, "N")?.value.split(/(?<!\\);/).map(unescapeText) ?? [];
  const lastName = n[0] ?? "", firstName = n[1] ?? "";
  const orgParts = first(c, "ORG")?.value.split(/(?<!\\);/).map(unescapeText) ?? [];
  const bday = first(c, "BDAY")?.value ?? "";
  const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(bday);
  return {
    uid: first(c, "UID")?.value.replace(/^urn:uuid:/i, "") ?? null,
    name: text(first(c, "FN")) || [firstName, lastName].filter(Boolean).join(" "),
    firstName, lastName,
    emails: all(c, "EMAIL").map((p) => ({ type: typeOf(p), value: p.value.replace(/^mailto:/i, "").trim() })).filter((e) => e.value),
    phones: all(c, "TEL").map((p) => ({ type: typeOf(p) === "mobile" ? "cell" : typeOf(p), value: p.value.replace(/^tel:/i, "").trim() })).filter((e) => e.value),
    org: orgParts.filter(Boolean).join(", "), title: text(first(c, "TITLE")), note: text(first(c, "NOTE")),
    birthday: m ? `${m[1]}-${m[2]}-${m[3]}` : null,
  };
}

const MANAGED = new Set(["FN", "N", "EMAIL", "TEL", "ORG", "TITLE", "NOTE", "BDAY", "REV"]);

/**
 * A vCard with these fields. When `existing` is given (a card a phone wrote), its other properties (photo, addresses,
 * custom fields) are kept, and so is its version.
 */
export function writeContact(f: ContactFields, uid: string, existing?: string): string {
  const old = existing ? parse(existing) : null;
  const card: Component = old && old.name === "VCARD" ? { ...old, props: old.props.filter((p) => !MANAGED.has(p.name)) } : { name: "VCARD", props: [{ name: "VERSION", params: {}, value: "3.0" }, { name: "UID", params: {}, value: uid }], children: [] };
  if (!first(card, "UID")) card.props.push({ name: "UID", params: {}, value: uid });
  const v4 = first(card, "VERSION")?.value === "4.0";
  const name = f.name.trim() || [f.firstName, f.lastName].filter(Boolean).join(" ") || f.emails[0]?.value || "No name";
  const add = (p: Prop) => card.props.push(p);
  add({ name: "FN", params: {}, value: escapeText(name) });
  add({ name: "N", params: {}, value: [f.lastName, f.firstName, "", "", ""].map(escapeText).join(";") });
  const type = (t: string, pref: boolean) => ({ TYPE: [...(t ? [v4 ? t : t.toUpperCase()] : []), ...(pref && !v4 ? ["PREF"] : [])], ...(pref && v4 ? { PREF: ["1"] } : {}) });
  f.emails.forEach((e, i) => add({ name: "EMAIL", params: mergeType(type(e.type, i === 0), v4), value: e.value }));
  f.phones.forEach((p, i) => add({ name: "TEL", params: type(p.type === "mobile" ? "cell" : p.type, i === 0), value: p.value }));
  if (f.org) add({ name: "ORG", params: {}, value: escapeText(f.org) });
  if (f.title) add({ name: "TITLE", params: {}, value: escapeText(f.title) });
  if (f.note) add({ name: "NOTE", params: {}, value: escapeText(f.note) });
  if (f.birthday) add({ name: "BDAY", params: v4 ? {} : { VALUE: ["date"] }, value: f.birthday });
  add({ name: "REV", params: {}, value: new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "") });
  return serialize(card);
}

function mergeType(p: Record<string, string[]>, v4: boolean): Record<string, string[]> {
  if (v4) return p;
  return { ...p, TYPE: ["INTERNET", ...(p.TYPE ?? [])] };
}

export const newUid = () => randomUUID();
