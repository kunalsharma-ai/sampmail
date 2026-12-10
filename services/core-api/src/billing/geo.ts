import { Controller, Get, Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit, Req } from "@nestjs/common";
import type { Request } from "express";
import { open as openMmdb, type CountryResponse, type Reader } from "maxmind";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, Public } from "../common/auth.js";

/**
 * Prices for the visitor's country. Billing has two lists: rupees for India, US dollars for everyone else. To make the
 * US$ price easy to read, it's also shown in the visitor's own currency (approximate, from daily reference rates).
 * The country comes from the visitor's IP address, looked up on this server (or read from the CDN's country header).
 */

export type Currency = "INR" | "USD";
export const currencyForCountry = (country: string | null | undefined): Currency => (country === "IN" ? "INR" : "USD");

/** Local currency of each country, for display. Countries not listed see US$ only. */
const EURO = ["AT", "BE", "HR", "CY", "EE", "FI", "FR", "DE", "GR", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PT", "SK", "SI", "ES", "MC", "SM", "VA", "AD", "ME", "XK"];
export const LOCAL_CURRENCY: Record<string, string> = {
  ...Object.fromEntries(EURO.map((c) => [c, "EUR"])),
  US: "USD", PR: "USD", EC: "USD", SV: "USD", PA: "USD", TL: "USD", ZW: "USD",
  GB: "GBP", IM: "GBP", JE: "GBP", GG: "GBP", CH: "CHF", LI: "CHF", NO: "NOK", SE: "SEK", DK: "DKK", IS: "ISK", PL: "PLN", CZ: "CZK", HU: "HUF", RO: "RON", BG: "BGN", TR: "TRY",
  CA: "CAD", MX: "MXN", BR: "BRL", AU: "AUD", NZ: "NZD", JP: "JPY", KR: "KRW", CN: "CNY", HK: "HKD", SG: "SGD", MY: "MYR", TH: "THB", ID: "IDR", PH: "PHP", IL: "ILS", ZA: "ZAR",
  IN: "INR", AE: "AED", SA: "SAR", QA: "QAR", OM: "OMR", BH: "BHD", JO: "JOD",
};
/** Currencies pegged to the US dollar that the reference rates don't cover. */
const PEGGED: Record<string, number> = { AED: 3.6725, SAR: 3.75, QAR: 3.64, OMR: 0.3845, BHD: 0.376, JOD: 0.709 };

/** Reads the visitor's country: the trusted proxy header first, then the country database on this server. */
@Injectable()
export class GeoService implements OnModuleInit {
  private reader: Reader<CountryResponse> | null = null;
  private log = new Logger("Geo");
  constructor(@Inject(CONFIG) private config: Config) {}

  async onModuleInit() {
    const path = this.config.geo?.dbPath;
    if (!path) return;
    try { this.reader = await openMmdb<CountryResponse>(path, { watchForUpdates: true }); }
    catch (e) { this.log.error(`Can't open the country database at ${path}: ${(e as Error).message}. Countries will be unknown.`); }
  }

  countryOf(req: Request): string | null {
    const h = this.config.geo?.header;
    if (h) {
      const v = String(req.headers[h] ?? "").trim().toUpperCase();
      // XX: unknown, T1: Tor (Cloudflare).
      if (/^[A-Z]{2}$/.test(v) && v !== "XX" && v !== "T1") return v;
    }
    const ip = clientIp(req);
    if (this.reader && ip) {
      try { return this.reader.get(ip.replace(/^::ffff:/, ""))?.country?.iso_code ?? null; } catch { return null; }
    }
    return null;
  }

  /** The country to bill from when nothing better is known. */
  get defaultCountry() { return this.config.geo?.defaultCountry ?? "IN"; }
}

const DAY = 86_400_000;

/** Daily reference exchange rates (per US$), kept in the database so every server shows the same numbers. */
@Injectable()
export class FxRates implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private cache: { at: number; rates: Map<string, number> } | null = null;
  private log = new Logger("FxRates");
  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  onModuleInit() {
    if (!this.config.fxRatesUrl || this.config.product !== "cloud") return;
    const tick = () => void this.refreshIfStale().catch((e) => this.log.warn(`Exchange rates not updated: ${(e as Error).message}`));
    tick();
    this.timer = setInterval(tick, 3 * 3_600_000);
    this.timer.unref?.();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async refreshIfStale() {
    const last = (await this.db.query("SELECT max(fetched_at) AS at FROM fx_rates WHERE source = 'ecb'")).rows[0].at as Date | null;
    if (last && Date.now() - last.getTime() < DAY) return false;
    const res = await fetch(this.config.fxRatesUrl!, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`rates source answered ${res.status}`);
    await this.store(parseEcb(await res.text()));
    return true;
  }

  /** Saves rates given per euro (as the ECB publishes them), converted to per US$, plus the dollar-pegged currencies. */
  async store(perEur: Map<string, number>) {
    const usd = perEur.get("USD");
    if (!usd) throw new Error("the rates have no US dollar rate");
    const rows: [string, number, string][] = [["EUR", 1 / usd, "ecb"]];
    for (const [c, r] of perEur) if (c !== "USD") rows.push([c, r / usd, "ecb"]);
    for (const [c, r] of Object.entries(PEGGED)) rows.push([c, r, "peg"]);
    await this.db.tx(async (c) => {
      for (const [cur, per, src] of rows) {
        await c.query(`INSERT INTO fx_rates (currency, per_usd, source, fetched_at) VALUES ($1, $2, $3, now())
                       ON CONFLICT (currency) DO UPDATE SET per_usd = $2, source = $3, fetched_at = now()`, [cur, per.toFixed(6), src]);
      }
    });
    this.cache = null;
  }

  async perUsd(currency: string): Promise<{ rate: number; at: Date } | null> {
    if (currency === "USD") return { rate: 1, at: new Date() };
    if (!this.cache || Date.now() - this.cache.at > 600_000) {
      const rows = (await this.db.query("SELECT currency, per_usd::float8 AS per_usd FROM fx_rates WHERE fetched_at > now() - interval '7 days' OR source = 'peg'")).rows as { currency: string; per_usd: number }[];
      this.cache = { at: Date.now(), rates: new Map(rows.map((r) => [r.currency, r.per_usd])) };
    }
    const rate = this.cache.rates.get(currency);
    return rate ? { rate, at: new Date(this.cache.at) } : null;
  }
}

/** The ECB's daily XML: <Cube currency='USD' rate='1.0812'/> … */
export function parseEcb(xml: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of xml.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]\s*\/>/g)) {
    const r = Number(m[2]);
    if (r > 0 && Number.isFinite(r)) out.set(m[1], r);
  }
  return out;
}

@Controller("pricing")
export class PricingController {
  constructor(private db: Db, private geo: GeoService, private fx: FxRates, @Inject(CONFIG) private config: Config) {}

  /** The price list for the visitor's country, with the local-currency equivalent of US$ prices. */
  @Public() @Get()
  async pricing(@Req() req: Request) {
    const detected = this.geo.countryOf(req);
    const country = detected ?? this.geo.defaultCountry;
    const currency = currencyForCountry(country);
    const localCurrency = detected ? LOCAL_CURRENCY[detected] ?? null : null;
    const local = currency === "USD" && localCurrency && localCurrency !== "USD" ? await this.fx.perUsd(localCurrency) : null;
    const plans = this.config.product === "cloud" ? (await this.db.query(
      `SELECT id, name, description, price_confirmed, mailbox_quota_mb, included_sends, features, self_serve,
              CASE WHEN $1 = 'USD' THEN price_usd_cents ELSE price_paise END AS price, price_paise, price_usd_cents,
              CASE WHEN $1 = 'USD' THEN coalesce(monthly_price_usd_cents, price_usd_cents) ELSE coalesce(monthly_price_paise, price_paise) END AS monthly_price,
              monthly_price_paise, monthly_price_usd_cents, sends_per_seat, ai_actions_per_seat, min_seats, sso_enforce, report_days
         FROM plans WHERE active ORDER BY sort, id`, [currency])).rows : [];
    return {
      country: detected, currency,
      local: local ? { currency: localCurrency, perUsd: local.rate, asOf: local.at } : null,
      plans,
    };
  }
}
