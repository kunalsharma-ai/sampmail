"use client";
/**
 * The HTML mail editor: a ribbon (Format text / Insert) over a white page, like desktop mail apps.
 * Formatting is written as inline styles so it survives in every mail app. Pasted or loaded HTML is always cleaned first.
 */
import { createContext, forwardRef, useContext, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from "react";
import {
  AlignCenter, AlignJustify, AlignLeft, AlignRight, Bold, Code2, Eraser, Highlighter, Image as ImageIcon, IndentDecrease, IndentIncrease, Italic,
  Link2, List, ListOrdered, Minus, PenLine, Redo2, Strikethrough, Subscript, Superscript, Table as TableIcon, Underline, Undo2, Unlink, Baseline,
} from "lucide-react";
import { msg, t } from "@/lib/i18n";
import { cleanHtml, DEFAULT_FONT } from "@/lib/html-edit";

export interface HtmlEditorHandle { focus(): void; insertHtml(html: string): void }

const FONTS = ["Calibri", "Aptos", "Arial", "Segoe UI", "Verdana", "Tahoma", "Trebuchet MS", "Georgia", "Times New Roman", "Garamond", "Courier New"];
const STACK: Record<string, string> = { Calibri: "Calibri, Carlito, 'Segoe UI', Arial, sans-serif", Aptos: "Aptos, 'Segoe UI', Arial, sans-serif", "Segoe UI": "'Segoe UI', Arial, sans-serif", "Courier New": "'Courier New', Courier, monospace", "Times New Roman": "'Times New Roman', Times, serif", Garamond: "Garamond, Georgia, serif" };
const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48, 72];
const COLOURS = ["#000000", "#404040", "#7f7f7f", "#bfbfbf", "#ffffff", "#c00000", "#ff0000", "#ffc000", "#ffff00", "#92d050", "#00b050", "#00b0f0", "#0070c0", "#002060", "#7030a0", "#315cf5", "#00cfe8", "#875cff", "#00cfa6", "#ff7185"];
const HIGHLIGHTS = ["#ffff00", "#00ff00", "#00ffff", "#ff00ff", "#ff7185", "#ffc000", "#bfbfbf", "#e7c58b"];
const STYLES: [string, string][] = [["div", msg("Normal")], ["h1", msg("Heading 1")], ["h2", msg("Heading 2")], ["h3", msg("Heading 3")], ["blockquote", msg("Quote")], ["pre", msg("Code")]];
const MAX_PICTURE = 5 * 1024 * 1024;

type Panel = null | "colour" | "highlight" | "link" | "picture" | "table";
type State = Record<string, boolean>;

const readAsDataUrl = (f: Blob) => new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(r.error); r.readAsDataURL(f); });


const Rb = createContext<{ exec: (cmd: string, arg?: string) => void; disabled: boolean; compact?: boolean }>({ exec: () => {}, disabled: false });

function Btn({ cmd, arg, label, icon, on, onClick }: { cmd?: string; arg?: string; label: string; icon: ReactNode; on?: boolean; onClick?: () => void }) {
  const { exec, disabled } = useContext(Rb);
  return (
    <button type="button" className="rb-btn" aria-label={label} title={label} aria-pressed={on ?? undefined} disabled={disabled}
      onMouseDown={(e) => e.preventDefault()} onClick={() => (onClick ? onClick() : exec(cmd!, arg))}>{icon}</button>
  );
}
function Group({ name, children }: { name: string; children: ReactNode }) {
  const { compact } = useContext(Rb);
  return <div className="rb-group" role="group" aria-label={name}><div className="rb-row">{children}</div>{!compact && <span className="rb-name">{name}</span>}</div>;
}
function Swatches({ list, onPick, onDone, none }: { list: string[]; onPick: (c: string) => void; onDone: () => void; none?: string }) {
  return (
    <div className="rb-pop" role="dialog" aria-label={t("Colours")}>
      <div className="grid grid-cols-10 gap-1">{list.map((c) => <button key={c} type="button" className="rb-swatch" style={{ background: c }} aria-label={c} title={c} onMouseDown={(e) => e.preventDefault()} onClick={() => { onPick(c); onDone(); }} />)}</div>
      <div className="flex gap-2 items-center mt-2 text-[12px]">
        {none && <button type="button" className="btn btn-sm" onMouseDown={(e) => e.preventDefault()} onClick={() => { onPick("transparent"); onDone(); }}>{none}</button>}
        <label className="flex items-center gap-1">{t("More colours")} <input type="color" onChange={(e) => onPick(e.target.value)} /></label>
      </div>
    </div>
  );
}

export const HtmlEditor = forwardRef<HtmlEditorHandle, {
  id: string; label: string; value: string; onChange: (html: string) => void;
  minHeight?: number; autoFocus?: boolean; signature?: string | null; compact?: boolean;
}>(function HtmlEditor({ id, label, value, onChange, minHeight = 260, autoFocus, signature, compact }, ref) {
  const page = useRef<HTMLDivElement>(null);
  const range = useRef<Range | null>(null);
  const last = useRef<string | null>(null);
  const [tab, setTab] = useState<"format" | "insert">("format");
  const [panel, setPanel] = useState<Panel>(null);
  const [source, setSource] = useState<string | null>(null);
  const [state, setState] = useState<State>({});
  const [font, setFont] = useState({ name: "", size: "" });
  const [note, setNote] = useState<string | null>(null);
  const [link, setLink] = useState({ url: "", text: "" });
  const [picUrl, setPicUrl] = useState("");
  const [grid, setGrid] = useState({ r: 0, c: 0 });
  const picInput = useRef<HTMLInputElement>(null);

  // The page shows `value`; edits flow out through onChange. A new value from outside (a reset) replaces the page.
  useEffect(() => {
    const el = page.current;
    if (!el || value === last.current) return;
    el.innerHTML = cleanHtml(value);
    last.current = value;
  }, [value]);
  useEffect(() => { if (autoFocus) { page.current?.focus(); const s = window.getSelection(); if (s && page.current) { s.selectAllChildren(page.current); s.collapseToStart(); } } }, [autoFocus]);

  const emit = useCallback(() => { const el = page.current; if (!el) return; last.current = el.innerHTML; onChange(el.innerHTML); }, [onChange]);

  const saveRange = () => {
    const s = window.getSelection();
    if (s && s.rangeCount && page.current?.contains(s.getRangeAt(0).commonAncestorContainer)) range.current = s.getRangeAt(0).cloneRange();
  };
  const restore = () => {
    const el = page.current; if (!el) return;
    el.focus();
    const s = window.getSelection();
    if (s && range.current) { s.removeAllRanges(); s.addRange(range.current); }
  };
  const refresh = useCallback(() => {
    const s = window.getSelection();
    if (!s || !s.rangeCount || !page.current?.contains(s.anchorNode)) return;
    saveRange();
    const q = (c: string) => { try { return document.queryCommandState(c); } catch { return false; } };
    setState({ bold: q("bold"), italic: q("italic"), underline: q("underline"), strikeThrough: q("strikeThrough"), subscript: q("subscript"), superscript: q("superscript"),
      insertUnorderedList: q("insertUnorderedList"), insertOrderedList: q("insertOrderedList"), justifyLeft: q("justifyLeft"), justifyCenter: q("justifyCenter"), justifyRight: q("justifyRight"), justifyFull: q("justifyFull") });
    const n = s.anchorNode instanceof Element ? s.anchorNode : s.anchorNode?.parentElement;
    if (n) {
      const cs = getComputedStyle(n);
      const fam = cs.fontFamily.split(",")[0].replace(/["']/g, "").trim();
      setFont({ name: FONTS.find((f) => f.toLowerCase() === fam.toLowerCase()) ?? (fam === "Carlito" ? "Calibri" : fam), size: String(Math.round(parseFloat(cs.fontSize) * 0.75)) });
    }
  }, []);
  useEffect(() => { document.addEventListener("selectionchange", refresh); return () => document.removeEventListener("selectionchange", refresh); }, [refresh]);

  const exec = (cmd: string, arg?: string) => {
    restore();
    document.execCommand("styleWithCSS", false, "true");
    document.execCommand(cmd, false, arg);
    emit(); refresh();
  };
  /** Font sizes in points: the browser only knows sizes 1-7, so mark with 7 and replace it with the real size. */
  const setSize = (pt: number) => {
    restore();
    const el = page.current!;
    document.execCommand("styleWithCSS", false, "true");
    document.execCommand("fontSize", false, "7");
    el.querySelectorAll<HTMLElement>("span[style*='xxx-large'], font[size='7']").forEach((n) => {
      if (n.tagName === "FONT") { const s = document.createElement("span"); s.innerHTML = n.innerHTML; n.replaceWith(s); s.style.fontSize = `${pt}pt`; }
      else n.style.fontSize = `${pt}pt`;
    });
    emit(); refresh();
  };
  /**
   * Puts HTML at the cursor. Done with the DOM rather than the browser's insertHTML, which rewrites inline styles
   * (tables lost their borders). `caret` picks where the cursor goes afterwards (for a table, its first cell).
   */
  const insert = (html: string, caret?: string) => {
    restore();
    const el = page.current!, s = window.getSelection();
    let r = s && s.rangeCount && el.contains(s.getRangeAt(0).commonAncestorContainer) ? s.getRangeAt(0) : null;
    if (!r) { r = document.createRange(); r.selectNodeContents(el); r.collapse(false); }
    r.deleteContents();
    const frag = r.createContextualFragment(cleanHtml(html));
    const lastNode = frag.lastChild, first = caret ? frag.querySelector(caret) : null;
    r.insertNode(frag);
    const after = document.createRange();
    if (first) { after.selectNodeContents(first); after.collapse(true); } else if (lastNode) { after.setStartAfter(lastNode); after.collapse(true); }
    s?.removeAllRanges(); s?.addRange(after);
    emit(); refresh();
  };
  useImperativeHandle(ref, () => ({ focus: () => page.current?.focus(), insertHtml: insert }));

  const addPictures = async (files: File[]) => {
    setNote(null);
    for (const f of files.filter((x) => x.type.startsWith("image/"))) {
      if (f.size > MAX_PICTURE) { setNote(t("{name} is over 5 MB. Use a smaller picture.", { name: f.name })); continue; }
      insert(`<img src="${await readAsDataUrl(f)}" alt="${f.name.replace(/["<>&]/g, "")}" style="max-width:100%;height:auto">`);
    }
  };
  const onPaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.some((f) => f.type.startsWith("image/"))) { e.preventDefault(); saveRange(); void addPictures(files); return; }
    const html = e.clipboardData.getData("text/html");
    if (html) { e.preventDefault(); saveRange(); insert(html.replace(/^[\s\S]*<!--StartFragment-->|<!--EndFragment-->[\s\S]*$/g, "")); }
  };
  const onDrop = (e: React.DragEvent) => {
    const files = Array.from(e.dataTransfer.files);
    if (!files.length) return;
    e.preventDefault();
    const r = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (r) range.current = r;
    void addPictures(files);
  };
  const onKey = (e: React.KeyboardEvent) => {
    // Ctrl+K adds a link here (not the app's search).
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopPropagation(); saveRange(); openLink(); return; }
    // Tab moves between table cells, as in desktop mail apps.
    const at = window.getSelection()?.anchorNode;
    const cell = (at instanceof Element ? at : at?.parentElement)?.closest("td, th");
    if (e.key === "Tab" && cell && page.current?.contains(cell)) {
      const cells = [...cell.closest("table")!.querySelectorAll("td, th")];
      const next = cells[cells.indexOf(cell) + (e.shiftKey ? -1 : 1)];
      if (next) { e.preventDefault(); const r = document.createRange(); r.selectNodeContents(next); r.collapse(true); const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r); return; }
    }
    if (e.key === "Tab" && !e.shiftKey && (state.insertUnorderedList || state.insertOrderedList)) { e.preventDefault(); exec("indent"); }
    if (e.key === "Tab" && e.shiftKey && (state.insertUnorderedList || state.insertOrderedList)) { e.preventDefault(); exec("outdent"); }
  };
  const openLink = () => {
    const s = window.getSelection();
    const a = (s?.anchorNode instanceof Element ? s.anchorNode : s?.anchorNode?.parentElement)?.closest("a");
    setLink({ url: a?.getAttribute("href") ?? "", text: s?.toString() ?? "" });
    setTab("insert"); setPanel("link");
  };
  const applyLink = () => {
    let url = link.url.trim();
    if (!url) return;
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(url)) url = `mailto:${url}`;
    else if (!/^(https?:|mailto:|tel:)/i.test(url)) url = `https://${url}`;
    const sel = range.current && !range.current.collapsed;
    if (sel) exec("createLink", url);
    else insert(`<a href="${url.replace(/"/g, "&quot;")}">${(link.text || url).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]!)}</a>&nbsp;`);
    // Links open in a new tab and don't pass on where they came from.
    page.current?.querySelectorAll("a").forEach((a) => { a.target = "_blank"; a.rel = "noopener noreferrer"; });
    emit(); setPanel(null);
  };
  const table = (rows: number, cols: number) => {
    const cell = `<td style="border:1px solid #a6a6a6;padding:4px 8px;min-width:48px;vertical-align:top"><br></td>`;
    insert(`<table style="border-collapse:collapse;width:100%;margin:4px 0" cellpadding="0" cellspacing="0"><tbody>${`<tr>${cell.repeat(cols)}</tr>`.repeat(rows)}</tbody></table><div><br></div>`, "td");
    setPanel(null);
  };
  const toggleSource = () => {
    if (source === null) { setSource(page.current?.innerHTML ?? ""); setPanel(null); return; }
    const html = cleanHtml(source);
    setSource(null);
    requestAnimationFrame(() => { if (page.current) { page.current.innerHTML = html; emit(); } });
  };

  return (
    <Rb.Provider value={{ exec, disabled: source !== null, compact }}>
    <div className="html-editor" data-editor={id}>
      <div className="rb-tabs" role="tablist" aria-label={t("Editor ribbon")}>
        {([["format", t("Format text")], ["insert", t("Insert")]] as const).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className="rb-tab" onClick={() => { setTab(k); setPanel(null); }}>{l}</button>))}
        <span className="flex-1" />
        <button type="button" className="rb-tab" aria-pressed={source !== null} onClick={toggleSource} title={t("Edit the HTML code")}><Code2 size={14} /> HTML</button>
      </div>
      <div className="rb-bar" role="toolbar" aria-label={tab === "format" ? t("Format text") : t("Insert")}>
        {tab === "format" ? <>
          <Group name={t("Undo")}>
            <Btn cmd="undo" label={t("Undo")} icon={<Undo2 size={15} />} />
            <Btn cmd="redo" label={t("Redo")} icon={<Redo2 size={15} />} />
          </Group>
          <Group name={t("Font")}>
            <div className="grid gap-1">
              <div className="flex gap-1">
                <select className="rb-select w-[132px]" aria-label={t("Font")} value={FONTS.includes(font.name) ? font.name : ""} disabled={source !== null} onMouseDown={saveRange} onChange={(e) => exec("fontName", STACK[e.target.value] ?? e.target.value)}>
                  {!FONTS.includes(font.name) && <option value="">{font.name || t("Font")}</option>}
                  {FONTS.map((f) => <option key={f} value={f} style={{ fontFamily: STACK[f] ?? f }}>{f}</option>)}
                </select>
                <select className="rb-select w-[58px]" aria-label={t("Font size")} value={SIZES.includes(Number(font.size)) ? font.size : ""} disabled={source !== null} onMouseDown={saveRange} onChange={(e) => setSize(Number(e.target.value))}>
                  {!SIZES.includes(Number(font.size)) && <option value="">{font.size}</option>}
                  {SIZES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div className="flex gap-0.5 relative">
                <Btn cmd="bold" label={t("Bold")} icon={<Bold size={15} />} on={!!state.bold} />
                <Btn cmd="italic" label={t("Italic")} icon={<Italic size={15} />} on={!!state.italic} />
                <Btn cmd="underline" label={t("Underline")} icon={<Underline size={15} />} on={!!state.underline} />
                <Btn cmd="strikeThrough" label={t("Strikethrough")} icon={<Strikethrough size={15} />} on={!!state.strikeThrough} />
                <Btn cmd="subscript" label={t("Subscript")} icon={<Subscript size={15} />} on={!!state.subscript} />
                <Btn cmd="superscript" label={t("Superscript")} icon={<Superscript size={15} />} on={!!state.superscript} />
                <Btn label={t("Highlight")} icon={<Highlighter size={15} />} onClick={() => { saveRange(); setPanel(panel === "highlight" ? null : "highlight"); }} on={panel === "highlight"} />
                <Btn label={t("Font colour")} icon={<Baseline size={15} />} onClick={() => { saveRange(); setPanel(panel === "colour" ? null : "colour"); }} on={panel === "colour"} />
                <Btn cmd="removeFormat" label={t("Clear formatting")} icon={<Eraser size={15} />} />
                {panel === "colour" && <Swatches list={COLOURS} onPick={(c) => exec("foreColor", c)} onDone={() => setPanel(null)} />}
                {panel === "highlight" && <Swatches list={HIGHLIGHTS} onPick={(c) => exec("hiliteColor", c)} onDone={() => setPanel(null)} none={t("No colour")} />}
              </div>
            </div>
          </Group>
          <Group name={t("Paragraph")}>
            <div className="grid gap-1">
              <div className="flex gap-0.5">
                <Btn cmd="insertUnorderedList" label={t("Bullets")} icon={<List size={15} />} on={!!state.insertUnorderedList} />
                <Btn cmd="insertOrderedList" label={t("Numbering")} icon={<ListOrdered size={15} />} on={!!state.insertOrderedList} />
                <Btn cmd="outdent" label={t("Decrease indent")} icon={<IndentDecrease size={15} />} />
                <Btn cmd="indent" label={t("Increase indent")} icon={<IndentIncrease size={15} />} />
              </div>
              <div className="flex gap-0.5">
                <Btn cmd="justifyLeft" label={t("Align left")} icon={<AlignLeft size={15} />} on={!!state.justifyLeft} />
                <Btn cmd="justifyCenter" label={t("Center")} icon={<AlignCenter size={15} />} on={!!state.justifyCenter} />
                <Btn cmd="justifyRight" label={t("Align right")} icon={<AlignRight size={15} />} on={!!state.justifyRight} />
                <Btn cmd="justifyFull" label={t("Justify")} icon={<AlignJustify size={15} />} on={!!state.justifyFull} />
              </div>
            </div>
          </Group>
          <Group name={t("Styles")}>
            <select className="rb-select w-[120px]" aria-label={t("Styles")} defaultValue="" disabled={source !== null} onMouseDown={saveRange} onChange={(e) => { exec("formatBlock", `<${e.target.value}>`); e.target.value = ""; }}>
              <option value="" disabled>{t("Styles")}</option>
              {STYLES.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
            </select>
          </Group>
        </> : <>
          <Group name={t("Links")}>
            <Btn label={t("Link")} icon={<Link2 size={15} />} onClick={() => { saveRange(); openLink(); }} on={panel === "link"} />
            <Btn cmd="unlink" label={t("Remove link")} icon={<Unlink size={15} />} />
          </Group>
          <Group name={t("Pictures")}>
            <input ref={picInput} type="file" accept="image/*" multiple className="sr-only" id={`${id}-pic`} onChange={(e) => { void addPictures(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
            <Btn label={t("Picture from this device")} icon={<ImageIcon size={15} />} onClick={() => { saveRange(); picInput.current?.click(); }} />
            <button type="button" className="rb-btn text-[12px] px-2 w-auto" disabled={source !== null} onMouseDown={(e) => e.preventDefault()} onClick={() => { saveRange(); setPanel(panel === "picture" ? null : "picture"); }}>{t("From the web")}</button>
          </Group>
          <Group name={t("Tables")}>
            <Btn label={t("Table")} icon={<TableIcon size={15} />} onClick={() => { saveRange(); setPanel(panel === "table" ? null : "table"); }} on={panel === "table"} />
          </Group>
          <Group name={t("Other")}>
            <Btn label={t("Horizontal line")} icon={<Minus size={15} />} onClick={() => insert(`<hr style="border:none;border-top:1px solid #a6a6a6;margin:8px 0"><div><br></div>`)} />
            {signature && <button type="button" className="rb-btn text-[12px] px-2 w-auto gap-1" onMouseDown={(e) => e.preventDefault()} onClick={() => insert(signature)}><PenLine size={14} /> {t("Signature")}</button>}
          </Group>
        </>}
      </div>
      {panel === "link" && (
        <div className="rb-panel" role="group" aria-label={t("Link")}>
          <input className="input h-8 py-0 text-[13px]" aria-label={t("Web address or email")} placeholder="https://… or name@example.com" value={link.url} onChange={(e) => setLink({ ...link, url: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); applyLink(); } }} autoFocus />
          {range.current?.collapsed !== false && <input className="input h-8 py-0 text-[13px]" aria-label={t("Text to show")} placeholder={t("Text to show")} value={link.text} onChange={(e) => setLink({ ...link, text: e.target.value })} />}
          <button type="button" className="btn btn-sm btn-primary" onClick={applyLink}>{t("Insert link")}</button>
          <button type="button" className="btn btn-sm" onClick={() => setPanel(null)}>{t("Cancel")}</button>
        </div>)}
      {panel === "picture" && (
        <div className="rb-panel" role="group" aria-label={t("From the web")}>
          <input className="input h-8 py-0 text-[13px]" aria-label={t("Picture address")} placeholder="https://…/picture.png" value={picUrl} onChange={(e) => setPicUrl(e.target.value)} autoFocus />
          <button type="button" className="btn btn-sm btn-primary" disabled={!/^https:\/\/\S+$/i.test(picUrl.trim())} onClick={() => { insert(`<img src="${picUrl.trim().replace(/"/g, "&quot;")}" alt="" style="max-width:100%;height:auto">`); setPicUrl(""); setPanel(null); }}>{t("Insert picture")}</button>
          <button type="button" className="btn btn-sm" onClick={() => setPanel(null)}>{t("Cancel")}</button>
        </div>)}
      {panel === "table" && (
        <div className="rb-panel" role="group" aria-label={t("Table")}>
          <div className="grid gap-[3px]" style={{ gridTemplateColumns: "repeat(8, 18px)" }} onMouseLeave={() => setGrid({ r: 0, c: 0 })}>
            {Array.from({ length: 64 }, (_, i) => { const r = Math.floor(i / 8) + 1, c = (i % 8) + 1; return (
              <button key={i} type="button" aria-label={t("{rows} by {cols} table", { rows: String(r), cols: String(c) })} className="rb-cell" data-on={r <= grid.r && c <= grid.c ? "" : undefined}
                onMouseEnter={() => setGrid({ r, c })} onFocus={() => setGrid({ r, c })} onMouseDown={(e) => e.preventDefault()} onClick={() => table(r, c)} />); })}
          </div>
          <span className="text-[12px] muted">{grid.r ? t("{rows} by {cols} table", { rows: String(grid.r), cols: String(grid.c) }) : t("Choose the size")}</span>
        </div>)}
      {note && <div role="alert" className="text-[13px] tone-warn px-1">{note}</div>}
      {source !== null
        ? <textarea className="input mono text-[12px] rounded-t-none" style={{ minHeight }} aria-label={t("HTML code")} value={source} onChange={(e) => { setSource(e.target.value); last.current = e.target.value; onChange(e.target.value); }} spellCheck={false} />
        : <div ref={page} id={id} className="rb-page" style={{ minHeight, ...Object.fromEntries(DEFAULT_FONT.split(";").map((d) => { const [k, v] = d.split(":"); return [k.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), v]; })) }}
            contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label={label} spellCheck
            onInput={emit} onBlur={saveRange} onKeyUp={refresh} onMouseUp={refresh} onPaste={onPaste} onDrop={onDrop} onKeyDown={onKey} />}
    </div>
    </Rb.Provider>
  );
});
