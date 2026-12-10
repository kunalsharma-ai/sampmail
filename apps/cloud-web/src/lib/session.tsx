"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { offline } from "./offline";
import { api, LIVE, tokenStore, type Me } from "./api";

type Stage = "loading" | "signed-out" | "mfa" | "signed-in";

interface SessionCtx {
  live: boolean;
  stage: Stage;
  me: Me | null;
  orgId: string | null;
  org: Me["organisations"][number] | null;
  selectOrg: (id: string) => void;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<void>;
  verifyMfa: (code: string) => Promise<void>;
  adopt: (token: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const Ctx = createContext<SessionCtx | null>(null);
/** Why single sign-on didn't finish, when it didn't (read once by the sign-in screen). */
export const ssoProblem: { value: string | null } = { value: null };
const ORG_KEY = "sampmail.org";
/** Who's signed in, for this tab: lets the app open without a connection (reading mail kept on the device). */
const ME_KEY = "sampmail.me";

export function SessionProvider({ children }: { children: ReactNode }) {
  const [stage, setStage] = useState<Stage>(LIVE ? "loading" : "signed-in");
  const [me, setMe] = useState<Me | null>(null);
  const [orgId, setOrgId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const m = await api<Me>("GET", "/me");
    try { sessionStorage.setItem(ME_KEY, JSON.stringify(m)); } catch { /* blocked */ }
    setMe(m);
    setStage("signed-in");
    setOrgId((cur) => {
      const saved = cur ?? (typeof localStorage !== "undefined" ? localStorage.getItem(ORG_KEY) : null);
      return m.organisations.find((o) => o.id === saved)?.id ?? m.organisations[0]?.id ?? null;
    });
  }, []);

  useEffect(() => {
    if (!LIVE) return;
    // Back from the organisation's single sign-on page with a one-time code: swap it for a session.
    const back = new URLSearchParams(window.location.hash.slice(1)).get("sso");
    if (back) {
      history.replaceState(null, "", window.location.pathname + window.location.search);
      api<{ token: string; orgId: string }>("POST", "/auth/sso/exchange", { code: back })
        .then(async (r) => { tokenStore.set(r.token); try { localStorage.setItem(ORG_KEY, r.orgId); } catch { /* ignore */ } await refresh(); })
        .catch(() => { ssoProblem.value = "expired"; setStage("signed-out"); });
      return;
    }
    if (!tokenStore.get()) { setStage("signed-out"); return; }
    refresh().catch((e) => {
      if (e?.code === "mfa_required") setStage("mfa");
      else if (e?.code === "network") {
        // No connection: don't sign out. Open from what this tab already knew, if anything.
        let cached: Me | null = null;
        try { cached = JSON.parse(sessionStorage.getItem(ME_KEY) ?? "null"); } catch { /* ignore */ }
        if (cached) { setMe(cached); setOrgId(localStorage.getItem(ORG_KEY) ?? cached.organisations[0]?.id ?? null); setStage("signed-in"); }
        else setStage("signed-out");
      }
      else { tokenStore.set(null); setStage("signed-out"); }
    });
  }, [refresh]);

  const login = useCallback(async (email: string, password: string) => {
    const r = await api<{ token: string; mfaRequired: boolean }>("POST", "/auth/login", { email, password });
    tokenStore.set(r.token);
    if (r.mfaRequired) setStage("mfa"); else await refresh();
  }, [refresh]);

  const register = useCallback(async (name: string, email: string, password: string) => {
    const r = await api<{ token: string }>("POST", "/auth/register", { name, email, password });
    tokenStore.set(r.token);
    await refresh();
  }, [refresh]);

  /** Signs in with a session token the API handed over another way (a passkey). */
  const adopt = useCallback(async (token: string) => { tokenStore.set(token); await refresh(); }, [refresh]);

  const verifyMfa = useCallback(async (code: string) => {
    await api("POST", "/auth/mfa/verify", { code });
    await refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    try { await api("POST", "/auth/logout"); } catch { /* already ended */ }
    tokenStore.set(null);
    try { sessionStorage.removeItem(ME_KEY); } catch { /* ignore */ }
    const kept = offline.tab();
    if (kept) { await offline.clear(kept); offline.use(null); }
    setMe(null);
    setStage("signed-out");
  }, []);

  const selectOrg = useCallback((id: string) => {
    setOrgId(id);
    try { localStorage.setItem(ORG_KEY, id); } catch { /* ignore */ }
  }, []);

  const value = useMemo<SessionCtx>(() => ({
    live: LIVE, stage, me, orgId, org: me?.organisations.find((o) => o.id === orgId) ?? null,
    selectOrg, login, register, verifyMfa, logout, refresh, adopt,
  }), [stage, me, orgId, selectOrg, login, register, verifyMfa, logout, refresh, adopt]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionCtx {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession must be used inside SessionProvider");
  return s;
}
