import { createHash } from "node:crypto";
import { inflateRawSync, inflateSync } from "node:zlib";

/**
 * Attachment inspection: looks inside each file for what attacks actually use (programs, scripts, Office macros,
 * remote templates, PDF JavaScript and launch actions, RTF exploits, credential-phishing HTML, HTML smuggling,
 * disk images, shortcuts, password-protected and nested archives, zip bombs). Static: files are read, never opened
 * or run. Runs inside the scan worker thread (scan-worker.ts) with memory and time limits, away from the API.
 */

export type Severity = "high" | "medium";
export interface Finding { severity: Severity; code: string; detail: string }
export interface FileReport { name: string; size: number; type: string; sha256: string; findings: Finding[]; inner?: FileReport[] }

const MAX_INFLATE = 20 * 1048576, MAX_TOTAL = 60 * 1048576, MAX_DEPTH = 3, MAX_ENTRIES = 500;

const RUNNABLE = new Set(["exe", "scr", "com", "pif", "bat", "cmd", "js", "jse", "vbs", "vbe", "wsf", "wsh", "wsc", "hta", "msi", "msp", "mst", "lnk", "ps1", "psm1", "jar", "cpl", "reg", "appx", "appxbundle", "msix", "application", "xll", "chm", "dll", "sys", "gadget", "inf", "scf", "url", "website", "settingcontent-ms", "library-ms", "iqy", "slk", "sh", "elf", "apk", "dmg", "pkg", "app", "action", "command"]);
const IMAGES = new Set(["iso", "img", "vhd", "vhdx", "udf"]);
const MACRO_EXT = new Set(["docm", "dotm", "xlsm", "xltm", "xlam", "pptm", "potm", "ppam", "ppsm", "sldm"]);
const DOCS = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf", "txt", "csv", "jpg", "jpeg", "png", "gif", "bmp", "webp", "tif", "tiff", "odt", "ods"]);

export function extOf(name: string) { const m = /\.([a-z0-9-]{1,20})$/i.exec(name.trim()); return m ? m[1].toLowerCase() : ""; }

/** What a file really is, from its first bytes. */
export function sniff(b: Buffer): string {
  const s = (o: number, sig: string | number[]) => (typeof sig === "string" ? b.subarray(o, o + sig.length).toString("latin1") === sig : sig.every((x, i) => b[o + i] === x));
  if (s(0, "MZ")) return "exe";
  if (s(0, [0x7f, 0x45, 0x4c, 0x46])) return "elf";
  if (s(0, [0xcf, 0xfa, 0xed, 0xfe]) || s(0, [0xca, 0xfe, 0xba, 0xbe])) return "macho";
  if (s(0, "PK\x03\x04") || s(0, "PK\x05\x06")) return "zip";
  if (s(0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "ole";
  if (s(0, "%PDF") || b.subarray(0, 1024).includes("%PDF-")) return "pdf";
  if (s(0, "{\\rt")) return "rtf";
  if (s(0, "Rar!\x1a\x07")) return "rar";
  if (s(0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return "7z";
  if (s(0, [0x1f, 0x8b])) return "gz";
  if (s(0, "MSCF")) return "cab";
  if (s(0, [0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])) return "lnk";
  if ((b.length > 0x8006 && s(0x8001, "CD001")) || (b.length > 0x9006 && s(0x9001, "CD001"))) return "iso";
  if (s(0, "conectix") || s(0, "vhdxfile")) return "vhd";
  if (s(0, [0xff, 0xd8, 0xff])) return "jpg";
  if (s(0, [0x89, 0x50, 0x4e, 0x47])) return "png";
  if (s(0, "GIF8")) return "gif";
  const head = b.subarray(0, 2048).toString("latin1").toLowerCase();
  if (/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/.test(head)) return "svg";
  if (/<(!doctype html|html|head|body|script|form|iframe|meta)[\s>]/.test(head)) return "html";
  if (head.startsWith("#!")) return "script";
  return "data";
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

interface ZipEntry { name: string; encrypted: boolean; method: number; csize: number; usize: number; offset: number }
/** Reads a zip's central directory. Throws on files that aren't zips. */
export function zipEntries(b: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("no zip directory");
  const count = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  const out: ZipEntry[] = [];
  for (let n = 0; n < count && n < MAX_ENTRIES * 4 && p + 46 <= b.length; n++) {
    if (b.readUInt32LE(p) !== 0x02014b50) break;
    const flags = b.readUInt16LE(p + 8), method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20), usize = b.readUInt32LE(p + 24);
    const nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32), offset = b.readUInt32LE(p + 42);
    out.push({ name: b.subarray(p + 46, p + 46 + nl).toString("utf8"), encrypted: (flags & 1) === 1, method, csize, usize, offset });
    p += 46 + nl + xl + cl;
  }
  return out;
}
export function zipRead(b: Buffer, e: ZipEntry): Buffer | null {
  if (e.encrypted || e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== 0x04034b50) return null;
  const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
  const data = b.subarray(start, start + e.csize);
  if (e.method === 0) return Buffer.from(data);
  if (e.method === 8) { try { return inflateRawSync(data, { maxOutputLength: MAX_INFLATE }); } catch { return null; } }
  return null;
}

class Budget { used = 0; take(n: number) { this.used += n; return this.used <= MAX_TOTAL; } }

function inspectZip(b: Buffer, findings: Finding[], depth: number, budget: Budget, kind: "archive" | "office"): FileReport[] {
  let entries: ZipEntry[];
  try { entries = zipEntries(b); } catch { findings.push({ severity: "medium", code: "broken_archive", detail: "The archive is damaged or disguised, so its contents can't be checked." }); return []; }
  if (entries.length > MAX_ENTRIES) findings.push({ severity: "medium", code: "many_files", detail: `The archive holds ${entries.length} files; only the first ${MAX_ENTRIES} were checked.` });
  const total = entries.reduce((n, e) => n + e.usize, 0), packed = entries.reduce((n, e) => n + e.csize, 0);
  if (total > 200 * 1048576 && packed > 0 && total / packed > 100) findings.push({ severity: "high", code: "zip_bomb", detail: `The archive unpacks from ${Math.round(packed / 1024)} KB to ${Math.round(total / 1048576)} MB, a "zip bomb" that can crash scanners.` });
  if (kind === "office") {
    const names = entries.map((e) => e.name.toLowerCase());
    if (names.some((n) => n.endsWith("vbaproject.bin"))) findings.push({ severity: "high", code: "macros", detail: "The document contains macros (programs that run when it's opened and macros are allowed)." });
    if (names.some((n) => /embeddings\/oleobject\d*\.bin$/.test(n))) findings.push({ severity: "medium", code: "embedded_object", detail: "The document has an embedded object, which can carry a hidden program." });
    for (const e of entries) {
      if (!/\.rels$/i.test(e.name) || e.usize > 1048576) continue;
      const x = zipRead(b, e)?.toString("utf8") ?? "";
      if (/attachedTemplate"[^>]*Target="(https?|file|\\\\)[^"]*"[^>]*TargetMode="External"|TargetMode="External"[^>]*Type="[^"]*attachedTemplate/i.test(x))
        findings.push({ severity: "high", code: "remote_template", detail: "The document loads a template from the internet when opened (remote template injection), a common way to slip in macros." });
      else if (/Type="[^"]*\/oleObject"[^>]*TargetMode="External"|TargetMode="External"[^>]*Type="[^"]*\/oleObject/i.test(x))
        findings.push({ severity: "high", code: "remote_object", detail: "The document links to an object on the internet that's fetched when opened (used by the Follina and similar exploits)." });
    }
    if (names.some((n) => n.endsWith("word/document.xml"))) {
      const doc = zipRead(b, entries.find((e) => e.name.toLowerCase().endsWith("word/document.xml"))!)?.toString("utf8") ?? "";
      if (/<w:instrText[^>]*>\s*DDEAUTO\b/i.test(doc) || /\bDDEAUTO\b/.test(doc)) findings.push({ severity: "high", code: "dde", detail: "The document runs a command through a DDE field when opened." });
    }
    return [];
  }
  const inner: FileReport[] = [];
  for (const e of entries.slice(0, MAX_ENTRIES)) {
    if (e.name.endsWith("/")) continue;
    const base = e.name.split("/").pop() ?? e.name;
    if (e.encrypted) {
      const ext = extOf(base);
      findings.push({ severity: RUNNABLE.has(ext) || IMAGES.has(ext) ? "high" : "medium", code: "encrypted_archive", detail: `${base} is password-protected, so nobody can check it. Attackers use this to get past scanners${RUNNABLE.has(ext) ? ", and it is a program" : ""}.` });
      inner.push({ name: base, size: e.usize, type: "encrypted", sha256: "", findings: [] });
      continue;
    }
    if (!budget.take(Math.min(e.usize, MAX_INFLATE))) { findings.push({ severity: "medium", code: "too_big", detail: "The archive was too big to check completely." }); break; }
    const data = zipRead(b, e);
    if (!data) { inner.push({ name: base, size: e.usize, type: "unreadable", sha256: "", findings: [{ severity: "medium", code: "unreadable", detail: `${base} uses a packing method that can't be checked.` }] }); continue; }
    inner.push(inspectFile(base, data, depth + 1, budget));
  }
  return inner;
}

function inspectOle(b: Buffer, findings: Finding[]) {
  // Directory entries are UTF-16LE names; macros live in a "VBA" storage with "_VBA_PROJECT", Excel 4 macros in sheets
  // flagged in the workbook stream (not parsed here), embedded packages in "Ole10Native", Equation Editor exploits in "Equation Native".
  const u16 = (s: string) => Buffer.from(s, "utf16le");
  if (b.includes(u16("_VBA_PROJECT")) || b.includes(u16("VBA")) && b.includes(u16("PROJECT"))) findings.push({ severity: "high", code: "macros", detail: "The document contains macros (programs that run when it's opened and macros are allowed)." });
  if (b.includes(u16("Equation Native"))) findings.push({ severity: "high", code: "equation_editor", detail: "The document carries an Equation Editor object, used by a well-known exploit (CVE-2017-11882)." });
  if (b.includes(u16("Ole10Native"))) findings.push({ severity: "medium", code: "embedded_package", detail: "The document has an embedded file package, which can carry a hidden program." });
  if (/Auto_?Open|Workbook_Open|Document_Open|AutoExec/i.test(b.toString("latin1"))) findings.push({ severity: "high", code: "auto_macro", detail: "The macros are set to run on their own when the file is opened." });
}

function pdfText(b: Buffer): string {
  // Names and actions often hide in compressed object streams, so unpack Flate streams too.
  const raw = b.toString("latin1");
  const parts = [raw];
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null, n = 0, out = 0;
  while ((m = re.exec(raw)) && n < 200 && out < MAX_INFLATE) {
    const start = m.index + m[0].length, end = raw.indexOf("endstream", start);
    if (end < 0) break;
    n++;
    try { const x = inflateSync(b.subarray(start, end), { maxOutputLength: 4 * 1048576 }); out += x.length; parts.push(x.toString("latin1")); } catch { /* not Flate */ }
    re.lastIndex = end;
  }
  // #xx escapes in names (/J#61vaScript) hide keywords.
  return parts.join("\n").replace(/#([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
function inspectPdf(b: Buffer, findings: Finding[]) {
  const t = pdfText(b);
  if (/\/(JavaScript|JS)\b/.test(t)) findings.push({ severity: "high", code: "pdf_javascript", detail: "The PDF contains JavaScript, which PDF readers run." });
  if (/\/Launch\b/.test(t)) findings.push({ severity: "high", code: "pdf_launch", detail: "The PDF tries to start another program when opened." });
  if (/\/EmbeddedFile\b/.test(t)) findings.push({ severity: "medium", code: "pdf_embedded_file", detail: "The PDF has files hidden inside it." });
  if (/\/SubmitForm\b/.test(t)) findings.push({ severity: "medium", code: "pdf_submit_form", detail: "The PDF has a form that sends what you type to a website." });
  if (/\/OpenAction\b/.test(t) && /\/URI\b/.test(t)) findings.push({ severity: "medium", code: "pdf_open_link", detail: "The PDF opens a web address by itself when opened." });
  if (/\/Encrypt\b/.test(t)) findings.push({ severity: "medium", code: "pdf_encrypted", detail: "The PDF is encrypted, so its contents couldn't all be checked." });
}

function inspectRtf(b: Buffer, findings: Finding[]) {
  const t = b.subarray(0, 8 * 1048576).toString("latin1");
  if (/\\objupdate/i.test(t) || /\\objdata[\s\S]{0,2000}(0105000002000000|d0cf11e0)/i.test(t)) findings.push({ severity: "high", code: "rtf_exploit", detail: "The RTF document carries an embedded object set to load on its own, how many document exploits start." });
  else if (/\\object\b|\\objdata/i.test(t)) findings.push({ severity: "medium", code: "rtf_object", detail: "The RTF document has an embedded object." });
}

function inspectHtml(b: Buffer, findings: Finding[], svg: boolean) {
  const t = b.subarray(0, 8 * 1048576).toString("utf8");
  const lower = t.toLowerCase();
  if (svg) {
    if (/<script[\s>]|\son[a-z]+\s*=|<foreignobject[\s>]|javascript:/i.test(t)) findings.push({ severity: "high", code: "svg_script", detail: "The picture (SVG) contains script or an embedded web page, used to phish from what looks like an image." });
    return;
  }
  if (/<input[^>]+type\s*=\s*["']?password/i.test(t)) findings.push({ severity: "high", code: "credential_form", detail: "The attachment is a web page asking for a password. Real services never send sign-in pages as attachments." });
  else if (/<form[^>]+action\s*=\s*["']?https?:/i.test(t)) findings.push({ severity: "medium", code: "external_form", detail: "The attachment is a web page with a form that sends what you type to a website." });
  if (/(msSaveOrOpenBlob|new\s+Blob\s*\(|\.download\s*=|createObjectURL)/.test(t) && /(atob\s*\(|base64)/i.test(t)) findings.push({ severity: "high", code: "html_smuggling", detail: "The web page builds a file inside your browser and downloads it (HTML smuggling), a way to sneak programs past mail filters." });
  if (/\b(eval|unescape)\s*\(|document\.write\s*\(\s*(unescape|atob)|String\.fromCharCode\s*\((\s*\d+\s*,){20}/.test(t)) findings.push({ severity: "medium", code: "obfuscated_script", detail: "The web page hides what its script does." });
  if (/<meta[^>]+http-equiv\s*=\s*["']?refresh[^>]+url\s*=\s*["']?https?:/i.test(lower) || /(window|document)\.location(\.href)?\s*=\s*["']https?:/i.test(t)) findings.push({ severity: "medium", code: "redirect", detail: "The web page sends you straight to another website when opened." });
}

/** Inspects one file (recursing into archives). */
export function inspectFile(name: string, data: Buffer, depth = 0, budget = new Budget()): FileReport {
  const findings: Finding[] = [];
  const clean = name.replace(/[\u0000-\u001f]/g, "");
  const ext = extOf(clean), type = sniff(data);
  const r: FileReport = { name: clean || "(no name)", size: data.length, type, sha256: sha256(data), findings };
  if (/[‪-‮⁦-⁩‎‏]/.test(name)) findings.push({ severity: "high", code: "name_trick", detail: "The file name has hidden right-to-left characters that disguise its real extension." });
  const parts = clean.toLowerCase().split(".");
  if (parts.length >= 3 && DOCS.has(parts.at(-2)!) && (RUNNABLE.has(ext) || IMAGES.has(ext))) findings.push({ severity: "high", code: "double_extension", detail: `"${clean}" pretends to be a .${parts.at(-2)} but is really a .${ext}.` });
  else if (/\s{5,}\.[a-z0-9]+$/i.test(clean)) findings.push({ severity: "high", code: "hidden_extension", detail: "The file name has a long run of spaces to push its real extension out of sight." });
  if (RUNNABLE.has(ext) || ["exe", "elf", "macho", "lnk", "script"].includes(type)) findings.push({ severity: "high", code: "program", detail: `${clean} is a program or script (${RUNNABLE.has(ext) ? `.${ext}` : type}). Programs are almost never sent by email for good reasons.` });
  if (IMAGES.has(ext) || type === "iso" || type === "vhd") findings.push({ severity: "high", code: "disk_image", detail: `${clean} is a disk image. They're used to deliver programs while skipping Windows' "downloaded from the internet" warning.` });
  if (MACRO_EXT.has(ext)) findings.push({ severity: "high", code: "macro_document", detail: `${clean} is a macro-enabled Office file (.${ext}).` });
  if (ext === "one") findings.push({ severity: "medium", code: "onenote", detail: "OneNote files are a common way to hide programs behind a fake button." });
  // Disguised: the name says document or picture, the content says otherwise.
  if (DOCS.has(ext) && ["exe", "elf", "macho", "lnk", "iso", "vhd", "zip", "rar", "7z", "html", "svg", "script"].includes(type)
      && !(type === "zip" && ["docx", "xlsx", "pptx", "odt", "ods"].includes(ext)))
    findings.push({ severity: ["exe", "elf", "macho", "lnk", "iso", "script"].includes(type) ? "high" : "medium", code: "disguised", detail: `${clean} is named like a .${ext} file but is really ${type === "exe" ? "a Windows program" : `a ${type} file`}.` });
  if (depth > MAX_DEPTH) { findings.push({ severity: "medium", code: "deep_nesting", detail: "Archives are packed inside each other too many times to check." }); return r; }
  const isOffice = type === "zip" && (["docx", "docm", "dotx", "dotm", "xlsx", "xlsm", "xltm", "xlam", "pptx", "pptm", "ppsm", "potm", "ppam"].includes(ext) || data.includes("[Content_Types].xml"));
  if (type === "zip") {
    const inner = inspectZip(data, findings, depth, budget, isOffice ? "office" : "archive");
    if (inner.length) r.inner = inner;
  } else if (type === "ole") inspectOle(data, findings);
  else if (type === "pdf") inspectPdf(data, findings);
  else if (type === "rtf" || ext === "rtf") inspectRtf(data, findings);
  else if (type === "html" || type === "svg" || ["htm", "html", "xhtml", "shtml", "svg", "mht", "mhtml"].includes(ext)) inspectHtml(data, findings, type === "svg" || ext === "svg");
  else if (["rar", "7z", "cab", "gz"].includes(type)) findings.push({ severity: "medium", code: "unchecked_archive", detail: `${clean} is a ${type.toUpperCase()} archive, which can't be opened for checking. Ask the sender for a zip or the files themselves.` });
  return r;
}

/** All findings in a report and the files inside it, labelled with where they were found. */
export function flatten(r: FileReport, path = ""): (Finding & { file: string })[] {
  const here = path ? `${path} → ${r.name}` : r.name;
  return [...r.findings.map((f) => ({ ...f, file: here })), ...(r.inner ?? []).flatMap((i) => flatten(i, here))];
}
