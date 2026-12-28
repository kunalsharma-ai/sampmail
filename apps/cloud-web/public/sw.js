/*
 * SampMail service worker: makes the web app installable and lets it open without a connection.
 * It only stores the app's own files (and the web fonts). Mail is never stored here: API requests are left alone, also
 * when the API shares the app's address, and keeping mail for offline reading is a separate opt-in per mailbox, held in
 * the browser's IndexedDB by the page.
 */
const VERSION = "sampmail-app-v2";
const SHELL = ["./", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon.svg"];

// The page and every script and stylesheet it loads, so the app opens offline even if it was first loaded before this
// worker was in control.
async function precache() {
  const c = await caches.open(VERSION);
  await c.addAll(SHELL);
  const html = await (await c.match("./")).text();
  const files = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css|woff2?))"/g)].map((m) => new URL(m[1], self.registration.scope).href);
  await Promise.all([...new Set(files)].map((f) => c.add(f).catch(() => null)));
}

self.addEventListener("install", (e) => {
  e.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// The API's paths when it's served on the app's own address (infrastructure/gateway/templates/default.conf.template).
const API_PATHS = /^\/(v1|dav|\.well-known|health|metrics)(\/|$)/;
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (sameOrigin && API_PATHS.test(url.pathname)) return;
  if (!sameOrigin && !FONT_HOSTS.includes(url.hostname)) return; // API calls and everything else go straight to the network
  if (req.mode === "navigate") {
    // Pages: the newest from the network, the saved copy when offline.
    e.respondWith(fetch(req).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put("./", copy)); } return res; })
      .catch(() => caches.match("./", { ignoreSearch: true })));
    return;
  }
  // Built files have content hashes in their names, and fonts don't change: saved copy first, then the network.
  e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
    return res;
  })));
});
