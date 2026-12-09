"use client";

import { useEffect, useState } from "react";
import { api, LIVE, serverMeta } from "./api";

/**
 * A reseller's brand, when the app is opened on that reseller's own web address (SampMail Cloud). The name replaces
 * "SampMail" in the header and sign-in screens and the colour becomes the accent colour.
 */
export interface Brand { name: string; colour: string; supportEmail: string }
let brandPromise: Promise<Brand | null> | null = null;
const load = () => (brandPromise ??= !LIVE || typeof window === "undefined" ? Promise.resolve(null)
  : serverMeta().then((m) => m.product === "cloud" ? api<{ brand: Brand | null }>("GET", `/brand?host=${encodeURIComponent(window.location.hostname)}`).then((r) => r.brand) : null).catch(() => null));

export function useBrand() {
  const [brand, setBrand] = useState<Brand | null>(null);
  useEffect(() => {
    let live = true;
    void load().then((b) => {
      if (!live || !b) return;
      setBrand(b);
      document.documentElement.style.setProperty("--accent", b.colour);
      document.title = b.name;
    });
    return () => { live = false; };
  }, []);
  return brand;
}
