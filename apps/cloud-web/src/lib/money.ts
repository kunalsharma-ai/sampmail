/** Rupees from paise, Indian digit grouping: 124500 → ₹1,245; 146910 → ₹1,469.10. */
export const inr = (paise: number) => "₹" + (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });

export type Currency = "INR" | "USD";

/** An amount in minor units (paise or cents) of the given billing currency: 499 USD → US$4.99. */
export const money = (minor: number, currency: Currency | string = "INR") =>
  currency === "USD" ? "US$" + (minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : inr(minor);

/** Local-currency equivalent of a US$ amount, for display only: "≈ €4.62". */
export interface Local { currency: string; perUsd: number; asOf: string }
export const approx = (usdCents: number, local: Local | null) => {
  if (!local) return null;
  const v = (usdCents / 100) * local.perUsd;
  try {
    return "≈ " + new Intl.NumberFormat(undefined, { style: "currency", currency: local.currency, maximumFractionDigits: v >= 100 ? 0 : 2 }).format(v);
  } catch { return `≈ ${v.toFixed(2)} ${local.currency}`; }
};

/** Answer of GET /pricing: the visitor's country (from their IP) and the price list for it. */
export interface Pricing {
  country: string | null; currency: Currency; local: Local | null;
  plans: { id: string; name: string; description: string | null; price: number | null; monthly_price: number | null; price_paise: number | null; price_usd_cents: number | null; monthly_price_paise: number | null; monthly_price_usd_cents: number | null; price_confirmed: boolean; mailbox_quota_mb: number; included_sends: number | null; features: Record<string, boolean>; self_serve: boolean }[];
}
