"use client";

import { useEffect, useState, type ReactNode } from "react";
import { OfflineBanner } from "./OfflineBanner";
import { PracticeBanner } from "@/views/LiveSetup";
import { useBrand } from "@/lib/brand";
import { themes, type ThemeId } from "@sampmail/fluent-4d";
import { ChevronsLeft, ChevronsRight, LifeBuoy, Menu, Palette, Plus, Search, Star } from "lucide-react";
import { atLeast, useStore, type Mode } from "@/lib/store";
import { nav } from "@/lib/nav";
import { demoOrg } from "@/lib/demo-data";
import { useSession } from "@/lib/session";
import { serverMeta } from "@/lib/api";
import { InfoButton } from "./InfoButton";
import { GuidePanel } from "./GuidePanel";
import { CommandPalette } from "./CommandPalette";
import { Tour } from "./Tour";
import { t, msg } from "@/lib/i18n";

/** Screens that belong wholly to features the platform team can switch off: hidden when all of them are off. */
const ROUTE_FEATURE: Record<string, string[]> = { inbox: ["webmail", "sharedInboxes"], transactional: ["transactional"], campaigns: ["campaigns"], templates: ["templates"], automation: ["automation"], ai: ["ai"], delivery: ["deliveryReports"] };

const MODES: [Mode, string][] = [["simple", msg("Simple")], ["professional", msg("Professional")], ["expert", msg("Expert")]];

function Logo({ compact }: { compact?: boolean }) {
  const brand = useBrand();
  return (
    <div className="flex items-center gap-2.5">
      <svg width="34" height="34" viewBox="0 0 40 40" aria-hidden="true">
        <defs>
          <linearGradient id="lg1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#00CFE8" /><stop offset=".55" stopColor="#315CF5" /><stop offset="1" stopColor="#875CFF" /></linearGradient>
        </defs>
        <rect x="2" y="2" width="36" height="36" rx="11" fill="url(#lg1)" />
        <path d="M10 14.5 20 21.5l10-7" stroke="#fff" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        <rect x="9.5" y="12" width="21" height="16" rx="4" stroke="#fff" strokeOpacity=".9" strokeWidth="2.2" fill="none" />
        <circle cx="31" cy="10" r="3.2" fill="#E7C58B" />
      </svg>
      {!compact && <span className="display text-[19px] font-extrabold tracking-tight">{brand?.name ?? "SampMail"}</span>}
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { prefs, setPrefs, route, go, setPaletteOpen, toast, recent } = useStore();
  const session = useSession();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  // Features the platform team has switched off for everyone leave the menu (live mode only).
  const [off, setOff] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!session.live) return;
    serverMeta().then((m) => setOff(new Set(Object.entries(m.features ?? {}).filter(([, on]) => !on).map(([k]) => k)))).catch(() => {});
  }, [session.live]);
  // In live mode Super Admin is only for the platform team.
  const items = nav.filter((n) => atLeast(prefs.mode, n.mode) && (n.route !== "admin" || !session.live || !!session.me?.platformAdmin)
    && !(session.live && ROUTE_FEATURE[n.route]?.every((k) => off.has(k))));

  const sidebar = (
    <nav aria-label={t("Main")} className="flex flex-col h-full gap-1 p-3">
      <div className="flex items-center justify-between px-1 pb-3">
        <Logo compact={collapsed} />
        <button className="icon-btn hidden lg:inline-grid" aria-label={collapsed ? t("Expand sidebar") : t("Collapse sidebar")} onClick={() => setCollapsed(!collapsed)}>
          {collapsed ? <ChevronsRight size={16} /> : <ChevronsLeft size={16} />}
        </button>
      </div>
      <div className="flex-1 overflow-y-auto flex flex-col gap-0.5 -mx-1 px-1">
        {items.map((n) => {
          const active = route === n.route || (n.route === "create" && route === "create-email");
          return (
            <button
              key={n.route} onClick={() => { go(n.route); setMobileOpen(false); }}
              aria-current={active ? "page" : undefined} title={collapsed ? t(n.label) : undefined}
              className="flex items-center gap-3 rounded-[12px] px-3 h-10 border cursor-pointer text-left text-[14px]"
              style={{
                background: active ? "var(--surface-2)" : "transparent",
                borderColor: active ? "var(--border)" : "transparent",
                fontWeight: active ? 650 : 500, color: active ? "var(--ink)" : "var(--ink-soft)",
              }}
            >
              <n.icon size={18} style={{ color: active ? "var(--accent-2)" : undefined }} />
              {!collapsed && <span className="flex-1 truncate">{t(n.label)}</span>}
              {!collapsed && !n.ready && <span className="text-[10px] faint">P{n.phase}</span>}
            </button>
          );
        })}
        {!collapsed && prefs.favourites.length > 0 && (
          <div className="mt-4 px-3">
            <div className="text-[12px] font-semibold faint mb-1 flex items-center gap-1"><Star size={12} /> {t("Favourites")}</div>
            {prefs.favourites.map((f) => <button key={f} className="block text-[13px] muted py-1 bg-transparent border-0 cursor-pointer" onClick={() => go(f)}>{t(nav.find((n) => n.route === f)?.label ?? "Create Email Account")}</button>)}
          </div>
        )}
      </div>
      {!collapsed && (
        session.live && session.me ? (
          <div className="glass p-3 mt-2 text-[13px] grid gap-1">
            {session.me.organisations.length > 1 ? (
              <select className="input h-8 py-0 text-[13px]" aria-label={t("Organisation")} value={session.orgId ?? ""} onChange={(e) => session.selectOrg(e.target.value)}>
                {session.me.organisations.map((o) => <option key={o.id} value={o.id}>{o.managed_by ? t("{name} (client)", { name: o.name }) : o.name}</option>)}
              </select>
            ) : <div className="font-semibold">{session.org?.name}</div>}
            <div className="faint">{session.me.name} · {session.org?.roleLabel ?? session.org?.role}</div>
            <button className="btn btn-sm btn-ghost justify-self-start -ml-2" onClick={session.logout}>{t("Sign out")}</button>
          </div>
        ) : (
        <div className="glass p-3 mt-2 text-[13px]">
          <div className="font-semibold">{demoOrg.name}</div>
          <div className="faint">{demoOrg.user} · {demoOrg.role}</div>
        </div>
        )
      )}
    </nav>
  );

  return (
    <div className="flex h-dvh">
      <div className="sm-aurora" aria-hidden="true"><i /></div>
      <a href="#sm-main" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[90] btn">{t("Skip to content")}</a>

      {/* desktop sidebar */}
      <aside className={`glass hidden lg:block m-3 mr-0 shrink-0 transition-[width] ${collapsed ? "w-[76px]" : "w-[252px]"}`} style={{ borderRadius: 24 }}>{sidebar}</aside>
      {/* mobile drawer */}
      {mobileOpen && (
        <>
          <div className="scrim lg:hidden" onClick={() => setMobileOpen(false)} />
          <aside className="glass glass-panel fixed z-[70] top-2 bottom-2 left-2 w-[272px] lg:hidden slide-in">{sidebar}</aside>
        </>
      )}

      <div className="flex-1 flex flex-col min-w-0">
        <header className="glass mx-3 mt-3 px-2 sm:px-3 h-16 flex items-center gap-2" style={{ borderRadius: 20 }}>
          <button className="icon-btn lg:hidden" aria-label={t("Open menu")} onClick={() => setMobileOpen(true)}><Menu size={20} /></button>
          <button
            onClick={() => setPaletteOpen(true)} data-tour="search"
            className="flex-1 max-w-[560px] flex items-center gap-3 h-11 px-4 rounded-[14px] border border-[var(--border)] cursor-pointer text-left muted"
            style={{ background: "color-mix(in srgb, var(--surface-solid) 55%, transparent)" }}
          >
            <Search size={17} />
            <span className="flex-1 truncate text-[14px]">{t("What do you want to do? Try “create a new email address”")}</span>
            <span className="kbd hidden md:inline">Ctrl K</span>
          </button>
          <div className="hidden md:flex items-center gap-1.5 ml-auto">
            <div className="tabs" role="radiogroup" aria-label={t("Interface mode")}>
              {MODES.map(([m, label]) => (
                <button key={m} role="radio" aria-checked={prefs.mode === m} aria-selected={prefs.mode === m} className="tab" onClick={() => setPrefs({ mode: m })}>{t(label)}</button>
              ))}
            </div>
            <InfoButton id="interface-modes" />
          </div>
          <label className="icon-btn relative" title={t("Theme")}>
            <Palette size={18} />
            <span className="sr-only">{t("Theme")}</span>
            <select className="absolute inset-0 opacity-0 cursor-pointer" value={prefs.theme} onChange={(e) => setPrefs({ theme: e.target.value as ThemeId })} aria-label={t("Theme")}>
              {themes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <button className="icon-btn" aria-label={t("Help Centre")} onClick={() => go("help")}><LifeBuoy size={18} /></button>
          <button className="btn btn-primary" onClick={() => go("create")}><Plus size={17} /><span className="hidden sm:inline">{t("Create New")}</span></button>
        </header>

        {/* mode switch on small screens */}
        <div className="md:hidden mx-3 mt-2 flex items-center gap-2">
          <div className="tabs flex-1" role="radiogroup" aria-label={t("Interface mode")}>
            {MODES.map(([m, label]) => <button key={m} role="radio" aria-checked={prefs.mode === m} aria-selected={prefs.mode === m} className="tab flex-1" onClick={() => setPrefs({ mode: m })}>{t(label)}</button>)}
          </div>
          <InfoButton id="interface-modes" />
        </div>

        {recent.length > 1 && (
          <div className="mx-4 mt-2 text-[12px] faint hidden sm:flex gap-2 items-center" aria-label={t("Recently visited")}>
            {t("Recent:")}
            {recent.slice(1, 5).map((r) => <button key={r} className="bg-transparent border-0 cursor-pointer muted underline-offset-2 hover:underline" onClick={() => go(r)}>{t(nav.find((n) => n.route === r)?.label ?? "Create Email Account")}</button>)}
          </div>
        )}

        <OfflineBanner />
        <PracticeBanner />
        <main id="sm-main" tabIndex={-1} className="flex-1 overflow-y-auto px-3 sm:px-5 pb-10 pt-4 outline-none">{children}</main>
      </div>

      <GuidePanel />
      <CommandPalette />
      <Tour />
      {toast && <div role="status" className="glass glass-panel fixed z-[90] bottom-4 left-1/2 -translate-x-1/2 px-4 py-3 fade-in">{toast}</div>}
    </div>
  );
}
