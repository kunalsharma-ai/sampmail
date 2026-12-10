import vm from "node:vm";
import { cleanServer, decideNavigation, injectedScript, mailtoScript, parseMessage, safeName, shouldLock, LOCK_AFTER_MS } from "../src/logic";

describe("cleanServer", () => {
  it("adds https and a trailing slash", () => {
    expect(cleanServer(" mail.example.com ")).toEqual({ ok: true, url: "https://mail.example.com/", origin: "https://mail.example.com" });
    expect(cleanServer("https://example.com/sampmail")).toMatchObject({ ok: true, url: "https://example.com/sampmail/" });
  });
  it("refuses plain http except on this device", () => {
    expect(cleanServer("http://mail.example.com")).toEqual({ ok: false, problem: "http" });
    expect(cleanServer("http://10.0.2.2:8766")).toMatchObject({ ok: true, url: "http://10.0.2.2:8766/" });
    expect(cleanServer("http://localhost:3000")).toMatchObject({ ok: true });
  });
  it("refuses empty, other schemes and bare words", () => {
    expect(cleanServer("")).toEqual({ ok: false, problem: "empty" });
    expect(cleanServer("ftp://example.com")).toEqual({ ok: false, problem: "scheme" });
    expect(cleanServer("intranet")).toEqual({ ok: false, problem: "not_url" });
  });
});

describe("decideNavigation", () => {
  it("keeps web pages in the app, SSO providers included", () => {
    expect(decideNavigation("https://mail.example.com/#inbox")).toEqual({ kind: "load" });
    expect(decideNavigation("https://login.microsoftonline.com/x/oauth2")).toEqual({ kind: "load" });
    expect(decideNavigation("about:blank")).toEqual({ kind: "load" });
  });
  it("sends marked links, phone and map links to the system", () => {
    expect(decideNavigation("https://news.example/a#sampmail-external")).toEqual({ kind: "external", url: "https://news.example/a" });
    expect(decideNavigation("tel:+911234")).toEqual({ kind: "external", url: "tel:+911234" });
  });
  it("opens mailto in the composer and blocks script and file links", () => {
    expect(decideNavigation("MAILTO:a@b.example")).toEqual({ kind: "mailto", link: "MAILTO:a@b.example" });
    expect(decideNavigation("javascript:alert(1)")).toEqual({ kind: "block" });
    expect(decideNavigation("file:///etc/passwd")).toEqual({ kind: "block" });
    expect(decideNavigation("intent://x#Intent;end")).toEqual({ kind: "block" });
  });
});

describe("parseMessage", () => {
  it("accepts saves with safe names and types", () => {
    expect(parseMessage(JSON.stringify({ type: "save", name: "../../quote.pdf", mime: "application/pdf", data: "SGk=" })))
      .toEqual({ type: "save", name: "quote.pdf", mime: "application/pdf", data: "SGk=" });
    expect(parseMessage(JSON.stringify({ type: "save", name: "a", mime: "bad type", data: "" }))).toMatchObject({ mime: "application/octet-stream" });
  });
  it("refuses anything else", () => {
    expect(parseMessage("nope")).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "save", name: "a", data: "not base64!" }))).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "open", url: "javascript:alert(1)" }))).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "run" }))).toBeNull();
    expect(parseMessage(JSON.stringify({ type: "open", url: "https://x.example" }))).toEqual({ type: "open", url: "https://x.example" });
    expect(parseMessage(JSON.stringify({ type: "settings" }))).toEqual({ type: "settings" });
  });
});

it("safeName never returns an empty or hidden name", () => {
  expect(safeName("...")).toBe("attachment");
  expect(safeName(".env")).toBe("env");
  expect(safeName("a".repeat(300))).toHaveLength(120);
});

it("mailtoScript quotes the link", () => {
  expect(mailtoScript('mailto:a@b.example?subject="hi"')).toBe('location.hash = "mailto:a@b.example?subject=\\"hi\\""; true;');
});

it("shouldLock after a minute in the background", () => {
  expect(shouldLock(true, 0, LOCK_AFTER_MS)).toBe(true);
  expect(shouldLock(true, 0, LOCK_AFTER_MS - 1)).toBe(false);
  expect(shouldLock(false, 0, LOCK_AFTER_MS * 10)).toBe(false);
  expect(shouldLock(true, null, LOCK_AFTER_MS * 10)).toBe(false);
});

describe("injectedScript", () => {
  function page() {
    const posted: unknown[] = [];
    const listeners: ((e: unknown) => void)[] = [];
    const opened: string[] = [];
    const window: Record<string, unknown> = {
      ReactNativeWebView: { postMessage: (s: string) => posted.push(JSON.parse(s)) },
      open: (href: string) => { opened.push(href); return {}; },
    };
    const context = vm.createContext({
      window, URL, location: { href: "https://mail.example.com/#inbox", origin: "https://mail.example.com" },
      document: { addEventListener: (_: string, f: (e: unknown) => void) => listeners.push(f) },
    });
    vm.runInContext(injectedScript("android", "0.1.0"), context);
    const click = (href: string) => {
      let prevented = false;
      listeners[0]({ target: { closest: () => ({ href }) }, defaultPrevented: false, preventDefault: () => { prevented = true; } });
      return prevented;
    };
    return { window, posted, opened, click };
  }
  it("exposes SampMailApp that posts saves and settings", () => {
    const p = page();
    const app = p.window.SampMailApp as { platform: string; save: (...a: string[]) => void; settings: () => void };
    expect(app.platform).toBe("android");
    app.save("a.txt", "text/plain", "SGk=");
    app.settings();
    expect(p.posted).toEqual([{ type: "save", name: "a.txt", mime: "text/plain", data: "SGk=" }, { type: "settings" }]);
  });
  it("sends other sites' links to the browser and keeps the server's own", () => {
    const p = page();
    expect(p.click("https://news.example/story")).toBe(true);
    expect(p.click("https://mail.example.com/#sent")).toBe(false);
    (p.window.open as (h: string) => unknown)("https://docs.example/x");
    (p.window.open as (h: string) => unknown)("https://mail.example.com/print");
    expect(p.posted).toEqual([{ type: "open", url: "https://news.example/story" }, { type: "open", url: "https://docs.example/x" }]);
    expect(p.opened).toEqual(["https://mail.example.com/print"]);
  });
});
