"use client";

import { useEffect, useState } from "react";
import { WifiOff } from "lucide-react";
import { registerServiceWorker, usePwa } from "@/lib/pwa";
import { t } from "@/lib/i18n";

/** Says plainly when SampMail can't be reached, and how old any mail shown from this device is. */
export function OfflineBanner() {
  const { online } = usePwa();
  const [savedAt, setSavedAt] = useState<number | null>(null);
  useEffect(() => { registerServiceWorker(); }, []);
  useEffect(() => {
    const h = (e: Event) => { const at = (e as CustomEvent<{ at: number }>).detail.at; setSavedAt((cur) => (cur === null ? at : Math.min(cur, at))); };
    window.addEventListener("sampmail:offline-data", h);
    return () => window.removeEventListener("sampmail:offline-data", h);
  }, []);
  useEffect(() => { if (online) setSavedAt(null); }, [online]);
  if (online && savedAt === null) return null;
  return (
    <div role="status" className="mx-3 sm:mx-5 mt-2 px-4 py-2 rounded-[12px] flex items-center gap-2 text-[14px]" style={{ background: "rgba(231,197,139,0.14)", border: "1px solid rgba(231,197,139,0.45)" }}>
      <WifiOff size={16} style={{ color: "#E7C58B" }} />
      <span>
        {online ? t("SampMail can't be reached right now.") : t("You're offline.")}{" "}
        {savedAt !== null ? t("Showing mail saved on this device (from {when}). Sending and changes wait until you're back online.", { when: new Date(savedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) }) : t("Mail you open needs a connection, unless you keep mail on this device (My Email → Mail settings → This device).")}
      </span>
    </div>
  );
}
