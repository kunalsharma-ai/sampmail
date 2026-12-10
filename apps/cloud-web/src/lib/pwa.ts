"use client";

import { useEffect, useState } from "react";
import { nativeApp } from "./native";

type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };
let deferred: InstallEvent | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

/** Registers the service worker once (production builds served over http/https only). */
export function registerServiceWorker() {
  if (typeof window === "undefined" || !("serviceWorker" in navigator) || process.env.NODE_ENV !== "production" || !/^https?:$/.test(location.protocol)) return;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e as InstallEvent; changed(); });
  window.addEventListener("appinstalled", () => { deferred = null; changed(); });
  navigator.serviceWorker.register("./sw.js").catch(() => { /* hosts that don't allow it: the app still works online */ });
}

/** Online state, and whether the browser offers to install SampMail as an app right now. */
export function usePwa() {
  const [online, setOnline] = useState(true);
  const [, tick] = useState(0);
  useEffect(() => {
    const on = () => setOnline(navigator.onLine);
    on(); window.addEventListener("online", on); window.addEventListener("offline", on);
    const l = () => tick((n) => n + 1); listeners.add(l);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", on); listeners.delete(l); };
  }, []);
  const installed = typeof window !== "undefined" && (!!nativeApp() || window.matchMedia?.("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true);
  return {
    online, installed, canInstall: !!deferred,
    install: async () => { if (!deferred) return false; await deferred.prompt(); const r = await deferred.userChoice; deferred = null; changed(); return r.outcome === "accepted"; },
  };
}
