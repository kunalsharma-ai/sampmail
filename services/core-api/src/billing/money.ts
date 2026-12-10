/** Money for invoices in whole minor units (paise for INR, cents for USD), integers so nothing is lost to floating point. */

export const GST_RATE_BP = 1800; // 18% for SaaS (SAC 998315), in basis points.
export const SAC_CODE = "998315";

/** Rounds half away from zero to the nearest paisa. */
const round = (n: number) => Math.sign(n) * Math.round(Math.abs(n));

/**
 * GST on a subtotal. Same state as the seller (intra-state): CGST 9% + SGST 9%. Otherwise (inter-state, or a buyer
 * outside India, state "96"): IGST 18%. The two halves are each rounded, as they appear on the invoice.
 */
export function gst(subtotalPaise: number, sellerState: string, buyerState: string, opts: { lut?: string | null } = {}) {
  // Outside India (state 96): an export of services. Under a Letter of Undertaking it carries no IGST.
  if (buyerState === "96" && opts.lut) return { cgst: 0, sgst: 0, igst: 0, total: subtotalPaise };
  if (sellerState === buyerState) {
    const half = round((subtotalPaise * GST_RATE_BP) / 2 / 10_000);
    return { cgst: half, sgst: half, igst: 0, total: subtotalPaise + 2 * half };
  }
  const igst = round((subtotalPaise * GST_RATE_BP) / 10_000);
  return { cgst: 0, sgst: 0, igst, total: subtotalPaise + igst };
}

/** Indian financial year (April-March) of a moment, in India time, as "26-27". */
export function financialYear(at: Date): string {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear(), start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${String(start % 100).padStart(2, "0")}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** The part of a monthly amount for the time left in a period (upgrades charged now, for the rest of the period). */
export function prorate(monthlyPaise: number, periodStart: Date, periodEnd: Date, now: Date): number {
  const total = periodEnd.getTime() - periodStart.getTime();
  const left = Math.max(0, Math.min(total, periodEnd.getTime() - now.getTime()));
  return total > 0 ? round((monthlyPaise * left) / total) : 0;
}

/** An amount in its currency, for invoice lines: ₹1,245.00 or US$4.99. */
export const money = (minor: number, currency: string) => currency === "USD"
  ? `US$${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  : rupees(minor);

export const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** GSTIN format: 2-digit state, 10-character PAN, entity number, Z, check character. The check character is verified too. */
export function validGstin(g: string): boolean {
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) return false;
  const A = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = A.indexOf(g[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return A[(36 - (sum % 36)) % 36] === g[14];
}
