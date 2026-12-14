import { randomUUID } from "node:crypto";
import sanitizeHtml from "sanitize-html";
import { convert as htmlToText } from "html-to-text";

/**
 * HTML written in the My Email editor, made safe to send: what mail apps show (text formatting, lists, tables,
 * pictures, links) stays; scripts, forms, frames, event handlers and javascript: links go.
 */
export function cleanMailHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: [
      "html", "head", "body", "style", "div", "p", "br", "span", "font", "b", "strong", "i", "em", "u", "s", "strike", "del", "ins", "sub", "sup", "small", "big", "mark",
      "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "code", "hr", "center", "ul", "ol", "li", "dl", "dt", "dd",
      "a", "img", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup", "col",
    ],
    allowedAttributes: {
      "*": ["style", "align", "valign", "dir", "lang", "title", "width", "height", "bgcolor", "class"],
      a: ["href", "name", "target", "rel"],
      img: ["src", "alt", "border"],
      font: ["color", "face", "size"],
      table: ["border", "cellpadding", "cellspacing", "role"],
      td: ["colspan", "rowspan", "nowrap"], th: ["colspan", "rowspan", "scope"], col: ["span"], colgroup: ["span"], ol: ["start", "type"], ul: ["type"],
      blockquote: ["type", "cite"],
    },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["http", "https", "data", "cid"] },
    allowProtocolRelative: false,
    // <style> blocks are kept for pasted and quoted mail; their text is never run.
    allowVulnerableTags: true,
    nonTextTags: ["script", "textarea", "option", "noscript", "title"],
    transformTags: {
      img: (tag, attribs) => {
        // Only pictures may be data: URLs (and those become attachments before sending).
        if (attribs.src?.startsWith("data:") && !/^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i.test(attribs.src)) delete attribs.src;
        return { tagName: tag, attribs };
      },
    },
  });
}

const DATA_IMG = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])data:(image\/(?:png|jpe?g|gif|webp|bmp));base64,([A-Za-z0-9+/=\s]+)\2/gi;

/** Pictures pasted or added in the editor travel as inline attachments (cid:), which every mail app shows. */
export function inlineImages(html: string, domain: string) {
  const images: { cid: string; filename: string; contentType: string; content: Buffer; contentDisposition: "inline" }[] = [];
  const out = html.replace(DATA_IMG, (_m, pre: string, q: string, type: string, b64: string) => {
    const cid = `${randomUUID()}@${domain}`;
    const ext = type.split("/")[1].replace("jpeg", "jpg");
    images.push({ cid, filename: `image${images.length + 1}.${ext}`, contentType: type.toLowerCase(), content: Buffer.from(b64.replace(/\s+/g, ""), "base64"), contentDisposition: "inline" });
    return `${pre}${q}cid:${cid}${q}`;
  });
  return { html: out, images };
}

/** The plain-text part of an HTML message, for mail apps that only show text (quotes keep their "> "). */
export const textFromHtml = (html: string) =>
  htmlToText(html, { wordwrap: 78, selectors: [{ selector: "img", format: "skip" }, { selector: "a", options: { hideLinkHrefIfSameAsText: true } }, { selector: "table", format: "dataTable" }] });
