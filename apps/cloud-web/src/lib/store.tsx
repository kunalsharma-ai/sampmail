"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ThemeId } from "@sampmail/fluent-4d";
import { stashMailto } from "./mailto";

export type Mode = "simple" | "professional" | "expert";
export type Route =
  | "home" | "inbox" | "create" | "create-email" | "domains" | "help" | "settings"
  | "site" | "signup" | "accounts" | "transactional" | "campaigns" | "automation" | "ai" | "servers" | "delivery" | "security" | "developer" | "templates" | "billing" | "admin" | "activity" | "portability" | "setup" | "playground" | "messaging" | "marketplace";

export const ROUTES: Route[] = ["site", "signup", "home", "inbox", "create", "create-email", "domains", "help", "settings", "accounts", "transactional", "campaigns", "automation", "ai", "servers", "delivery", "security", "developer", "templates", "billing", "admin", "activity", "portability", "setup", "playground", "messaging", "marketplace"];

export interface Prefs {
  theme: ThemeId;
  mode: Mode;
  fontSize: "normal" | "large";
  motion: "auto" | "off";
  favourites: Route[];
  hiddenWidgets: string[];
  /** Interface language code, or "" to follow the device (see lib/i18n.tsx). */
  lang: string;
}

const DEFAULT_PREFS: Prefs = { theme: "aurora", mode: "simple", fontSize: "normal", motion: "auto", favourites: ["inbox", "create-email"], hiddenWidgets: [], lang: "" };
const KEY = "sampmail.prefs.v1";

interface Store {
  prefs: Prefs;
  setPrefs: (p: Partial<Prefs>) => void;
  route: Route;
  go: (r: Route) => void;
  recent: Route[];
  guideId: string | null;
  openGuide: (id: string | null) => void;
  paletteOpen: boolean;
  setPaletteOpen: (v: boolean) => void;
  tourId: string | null;
  startTour: (id: string | null) => void;
  toast: string | null;
  notify: (msg: string) => void;
}

const Ctx = createContext<Store | null>(null);

const readRoute = (): Route => {
  if (typeof window === "undefined") return "home";
  const h = window.location.hash.replace(/^#/, "") as Route;
  if (/^mailto(:|%3A)/i.test(h) && stashMailto(h)) { history.replaceState(null, "", "#inbox"); return "inbox"; }
  return ROUTES.includes(h) ? h : "home";
};

export function StoreProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefsState] = useState<Prefs>(DEFAULT_PREFS);
  const [route, setRoute] = useState<Route>("home");
  const [recent, setRecent] = useState<Route[]>([]);
  const [guideId, setGuideId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tourId, setTourId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // load preferences + initial route on the client
  useEffect(() => {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) setPrefsState({ ...DEFAULT_PREFS, ...JSON.parse(raw) });
    } catch { /* storage unavailable: defaults are fine */ }
    setRoute(readRoute());
    const onHash = () => setRoute(readRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // apply theme + accessibility attributes to <html>
  useEffect(() => {
    const el = document.documentElement;
    el.setAttribute("data-sm-theme", prefs.theme);
    el.setAttribute("data-sm-fontsize", prefs.fontSize);
    el.setAttribute("data-sm-motion", prefs.motion === "off" ? "off" : "auto");
  }, [prefs.theme, prefs.fontSize, prefs.motion]);

  const setPrefs = useCallback((p: Partial<Prefs>) => {
    setPrefsState((prev) => {
      const next = { ...prev, ...p };
      try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const go = useCallback((r: Route) => {
    setRoute(r);
    setRecent((prev) => [r, ...prev.filter((x) => x !== r)].slice(0, 5));
    if (window.location.hash.replace("#", "") !== r) window.location.hash = r === "home" ? "" : r;
    document.getElementById("sm-main")?.scrollTo({ top: 0 });
  }, []);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 3200);
  }, []);

  const value = useMemo<Store>(() => ({
    prefs, setPrefs, route, go, recent, guideId, openGuide: setGuideId,
    paletteOpen, setPaletteOpen, tourId, startTour: setTourId, toast, notify,
  }), [prefs, setPrefs, route, go, recent, guideId, paletteOpen, tourId, toast, notify]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore(): Store {
  const s = useContext(Ctx);
  if (!s) throw new Error("useStore must be used inside StoreProvider");
  return s;
}

export const modeRank: Record<Mode, number> = { simple: 0, professional: 1, expert: 2 };
export const atLeast = (current: Mode, needed: Mode) => modeRank[current] >= modeRank[needed];
