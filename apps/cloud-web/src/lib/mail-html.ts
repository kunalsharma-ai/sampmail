/** Showing email HTML safely inside the app: no scripts, no same-origin access, nothing fetched unless the reader allows pictures. */

const REMOTE = /(^|[\s,])(https?:)?\/\//i;
/** Removes every way a message can fetch from the internet (pictures, backgrounds, styles, frames) unless pictures are allowed. */
export function blockRemote(html: string, images: boolean): string {
  const d = new DOMParser().parseFromString(html, "text/html");
  d.querySelectorAll("script, iframe, frame, object, embed, link, meta, base, form").forEach((el) => el.remove());
  if (!images) {
    d.querySelectorAll("*").forEach((el) => {
      for (const a of ["src", "srcset", "background", "poster", "href", "xlink:href", "data"]) {
        const v = el.getAttribute(a);
        if (v && REMOTE.test(v) && !(el.tagName === "A" && a === "href")) el.removeAttribute(a);
      }
      const st = el.getAttribute("style");
      if (st && /url\s*\(/i.test(st)) el.setAttribute("style", st.replace(/url\s*\([^)]*\)/gi, "none"));
    });
    d.querySelectorAll("style").forEach((el) => { el.textContent = (el.textContent ?? "").replace(/url\s*\([^)]*\)/gi, "none").replace(/@import[^;]*;?/gi, ""); });
  }
  return d.body ? `${d.head?.innerHTML ?? ""}${d.body.innerHTML}` : "";
}


export const hasRemoteImages = (html: string | null | undefined) => !!html && /<img[^>]+src=["']?https?:/i.test(html);

/** A document for a sandboxed iframe's srcDoc, with a Content-Security-Policy that blocks everything but inline styles and (optionally) pictures. */
export function mailDoc(html: string, images: boolean): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data: cid:${images ? " https: http:" : ""}"><base target="_blank"><style>body{font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#10182c;background:#fff;margin:12px;word-wrap:break-word}img{max-width:100%;height:auto}</style>${blockRemote(html, images)}`;
}
