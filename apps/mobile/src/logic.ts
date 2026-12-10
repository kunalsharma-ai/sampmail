/**
 * Decisions the app makes without touching React Native, so they can be unit-tested: which server addresses are
 * accepted, what happens to each link the web app opens, and the script that runs in every SampMail page.
 */

export type CleanResult = { ok: true; url: string; origin: string } | { ok: false; problem: string };

/** Accepts https addresses (http only for this device or the Android emulator's host, for testing). */
export function cleanServer(input: string): CleanResult {
  const t = input.trim();
  if (!t) return { ok: false, problem: "empty" };
  let u: URL;
  try { u = new URL(t.includes("://") ? t : `https://${t}`); } catch { return { ok: false, problem: "not_url" }; }
  const local = ["localhost", "127.0.0.1", "10.0.2.2", "[::1]"].includes(u.hostname);
  if (u.protocol === "http:" && !local) return { ok: false, problem: "http" };
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, problem: "scheme" };
  if (!u.hostname || !u.hostname.includes(".") && !local) return { ok: false, problem: "not_url" };
  const path = u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`;
  return { ok: true, url: `${u.protocol}//${u.host}${path}`, origin: `${u.protocol}//${u.host}` };
}

export const EXTERNAL_MARK = "sampmail-external";

export type Navigation = { kind: "load" } | { kind: "external"; url: string } | { kind: "mailto"; link: string } | { kind: "block" };

/**
 * What to do with a page load the web view is about to make. Web pages stay in the app (identity providers' sign-in
 * pages included, for SSO); links the injected script marked, and phone/map/other links, go to the system.
 */
export function decideNavigation(url: string): Navigation {
  const scheme = url.slice(0, url.indexOf(":") + 1).toLowerCase();
  if (scheme === "mailto:") return { kind: "mailto", link: url };
  if (scheme === "http:" || scheme === "https:") {
    const hash = url.indexOf("#");
    if (hash >= 0 && url.slice(hash + 1) === EXTERNAL_MARK) return { kind: "external", url: url.slice(0, hash) };
    return { kind: "load" };
  }
  if (scheme === "about:" || scheme === "data:" || scheme === "blob:") return { kind: "load" };
  if (scheme === "javascript:" || scheme === "file:" || scheme === "intent:") return { kind: "block" };
  return { kind: "external", url };
}

/** Messages the page sends to the app (window.ReactNativeWebView.postMessage). */
export type BridgeMessage =
  | { type: "save"; name: string; mime: string; data: string }
  | { type: "open"; url: string }
  | { type: "settings" };

export function parseMessage(raw: string): BridgeMessage | null {
  let m: unknown;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== "object") return null;
  const o = m as Record<string, unknown>;
  if (o.type === "save" && typeof o.name === "string" && typeof o.data === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(o.data))
    return { type: "save", name: safeName(o.name), mime: typeof o.mime === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(o.mime) ? o.mime : "application/octet-stream", data: o.data };
  if (o.type === "open" && typeof o.url === "string" && /^https?:\/\//i.test(o.url)) return { type: "open", url: o.url };
  if (o.type === "settings") return { type: "settings" };
  return null;
}

/** A file name that's safe to write in the app's cache folder. */
export function safeName(name: string) {
  const n = (name.split(/[\\/]/).pop() ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
  return n || "attachment";
}

/** Turns a mailto: link into the address hash the web app opens as a new message. */
export function mailtoScript(link: string) {
  return `location.hash = ${JSON.stringify(link)}; true;`;
}

/** Runs in every SampMail page before its own scripts. */
export function injectedScript(platform: "ios" | "android", version: string) {
  return `(() => {
  const post = (m) => window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify(m));
  window.SampMailApp = Object.freeze({
    platform: ${JSON.stringify(platform)}, version: ${JSON.stringify(version)},
    save: (name, mime, data) => post({ type: "save", name, mime, data }),
    settings: () => post({ type: "settings" }),
  });
  const away = (href) => { try { const u = new URL(href, location.href); return /^https?:$/.test(u.protocol) && u.origin !== location.origin ? u : null; } catch { return null; } };
  document.addEventListener("click", (e) => {
    const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a || e.defaultPrevented) return;
    const u = away(a.href);
    if (u) { e.preventDefault(); post({ type: "open", url: u.href }); }
  }, true);
  const open = window.open;
  window.open = function (href, ...rest) { const u = href && away(String(href)); if (u) { post({ type: "open", url: u.href }); return null; } return open.call(window, href, ...rest); };
})(); true;`;
}

/** How long the app can be in the background before App lock asks again. */
export const LOCK_AFTER_MS = 60_000;
export const shouldLock = (enabled: boolean, backgroundSince: number | null, now: number) => enabled && backgroundSince !== null && now - backgroundSince >= LOCK_AFTER_MS;
