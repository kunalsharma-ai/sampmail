import { HttpException, HttpStatus, Inject, Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from "@nestjs/common";
import type { Request } from "express";
import type { Observable } from "rxjs";
import { Db, type Queryable } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";

/**
 * Features, at two levels. A plan includes or leaves out each plan feature (SampMail Cloud only). On top of that the
 * platform team can switch any feature off for everyone, on Cloud and Core, from Super Admin → Features: it stops at
 * once for every organisation, and comes back as it was when switched on again.
 */

export const PLAN_FEATURES = ["transactional", "campaigns", "automation", "sharedInboxes", "templates", "deliveryReports", "ai", "sso"] as const;
export type Feature = (typeof PLAN_FEATURES)[number];
export const SWITCHES = [...PLAN_FEATURES, "webmail", "passkeys", "newOrganisations", "resellers"] as const;
export type Switch = (typeof SWITCHES)[number];

export const FEATURE_INFO: Record<Switch, { name: string; description: string; group: "Sending" | "Workspace" | "Sign-in" | "Business" }> = {
  transactional: { name: "Sending from your apps", description: "Senders, API keys, the send API and SMTP submission.", group: "Sending" },
  campaigns: { name: "Campaigns", description: "Contact lists and campaigns to them.", group: "Sending" },
  automation: { name: "Automation", description: "Automated emails started by list sign-ups and app events.", group: "Sending" },
  templates: { name: "Template Studio", description: "Designing and saving email templates.", group: "Sending" },
  deliveryReports: { name: "Delivery reports", description: "Delivery, bounce and complaint reports.", group: "Sending" },
  sharedInboxes: { name: "Shared inboxes", description: "Team inboxes such as support@, with notes and assignments.", group: "Workspace" },
  ai: { name: "AI assistant", description: "Writing help, reply suggestions, summaries and the knowledge base.", group: "Workspace" },
  webmail: { name: "Webmail", description: "Reading and writing mail in the browser (IMAP and phone apps keep working).", group: "Workspace" },
  sso: { name: "Single sign-on", description: "Signing in through a company's identity provider. When off, passwords work again for SSO-only organisations.", group: "Sign-in" },
  passkeys: { name: "Passkeys", description: "Adding passkeys and signing in with one. Passkeys already used for two-step sign-in keep working, so nobody is locked out.", group: "Sign-in" },
  newOrganisations: { name: "New organisations", description: "Creating new organisations. People can still sign up to join one they're invited to.", group: "Business" },
  resellers: { name: "Reseller applications", description: "Organisations applying to become resellers.", group: "Business" },
};

export const featureOff = (k: Switch) => new HttpException(
  { error: "feature_off", message: `${FEATURE_INFO[k].name} is switched off on SampMail at the moment. Please try again later.` }, HttpStatus.SERVICE_UNAVAILABLE);

/** Switches change rarely; each server re-reads them every few seconds, so a change reaches every server quickly. */
const TTL_MS = 5_000;

@Injectable()
export class FeatureSwitches {
  private cache: { at: number; off: Set<string> } | null = null;
  constructor(private db: Db) {}

  private loading: Promise<Set<string>> | null = null;

  /**
   * q: inside a transaction pass its client, so a stale cache is re-read on that connection.
   * Taking a second pool connection while holding row locks can starve the pool under load.
   */
  private async off(q?: Queryable): Promise<Set<string>> {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache.off;
    if (!q && this.loading) return this.loading;
    const load = (async () => {
      const rows = (await (q ? q.query("SELECT key FROM platform_features WHERE NOT enabled") : this.db.query("SELECT key FROM platform_features WHERE NOT enabled"))).rows as { key: string }[];
      this.cache = { at: Date.now(), off: new Set(rows.map((r) => r.key)) };
      return this.cache.off;
    })();
    if (q) return load;
    this.loading = load.finally(() => { this.loading = null; });
    return this.loading;
  }

  /** Read the switches again on the next check. */
  forget() { this.cache = null; }

  async isOn(k: Switch, q?: Queryable) { return !(await this.off(q)).has(k); }
  async require(k: Switch) { if (!(await this.isOn(k))) throw featureOff(k); }

  async all(): Promise<Record<Switch, boolean>> {
    const off = await this.off();
    return Object.fromEntries(SWITCHES.map((k) => [k, !off.has(k)])) as Record<Switch, boolean>;
  }

  async list() {
    const rows = (await this.db.query(
      "SELECT f.key, f.enabled, f.updated_at, u.email AS updated_by FROM platform_features f LEFT JOIN users u ON u.id = f.updated_by")).rows as { key: string; enabled: boolean; updated_at: Date; updated_by: string | null }[];
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return SWITCHES.map((key) => {
      const r = byKey.get(key);
      return { key, ...FEATURE_INFO[key], planFeature: (PLAN_FEATURES as readonly string[]).includes(key), enabled: r ? r.enabled : true, updatedAt: r?.updated_at ?? null, updatedBy: r?.updated_by ?? null };
    });
  }

  async set(k: Switch, enabled: boolean, userId: string) {
    await this.db.query(
      `INSERT INTO platform_features (key, enabled, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET enabled = $2, updated_by = $3, updated_at = now()`, [k, enabled, userId]);
    this.forget();
  }
}

/**
 * Which feature each part of the API belongs to. `any`: the request is allowed when any of the listed features is on
 * (contact lists serve both campaigns and automation). `plan`: also check the organisation's plan, for changes (and
 * reads too with `planReads`), so customers who move to a smaller plan can still see what they made before.
 */
interface Rule { re: RegExp; any: Feature[] | Switch[]; plan?: boolean; planReads?: boolean; methods?: string[] }
const RULES: Rule[] = [
  { re: /^\/v1\/orgs\/([^/]+)\/(modules|suppressions|sampledge)(\/|$)/, any: ["transactional"] },
  { re: /^\/v1\/(send|messages)(\/|$)/, any: ["transactional"] },
  // Developer tools: tracing, replay, simulator and SLAs are about app email; preflight also checks campaign drafts.
  { re: /^\/v1\/orgs\/([^/]+)\/(trace|sla|simulator|messages)(\/|$)/, any: ["transactional"] },
  { re: /^\/v1\/orgs\/([^/]+)\/preflight(\/|$)/, any: ["transactional", "campaigns"] },
  { re: /^\/v1\/orgs\/([^/]+)\/lists(\/|$)/, any: ["campaigns", "automation"], plan: true },
  { re: /^\/v1\/orgs\/([^/]+)\/campaigns(\/|$)/, any: ["campaigns"], plan: true },
  { re: /^\/v1\/orgs\/([^/]+)\/automations(\/|$)/, any: ["automation"], plan: true },
  { re: /^\/v1\/events(\/|$)/, any: ["automation"] },
  { re: /^\/v1\/orgs\/([^/]+)\/(inboxes|conversations)(\/|$)/, any: ["sharedInboxes"], plan: true },
  { re: /^\/v1\/orgs\/([^/]+)\/designs(\/|$)/, any: ["templates"], plan: true },
  { re: /^\/v1\/orgs\/([^/]+)\/reports(\/|$)/, any: ["deliveryReports"], plan: true, planReads: true },
  { re: /^\/v1\/orgs\/([^/]+)\/(ai|kb)(\/|$)/, any: ["ai"], plan: true },
  // AI Studio apps run by other systems: the plan check uses the API key's organisation (studio.ts).
  { re: /^\/v1\/ai\//, any: ["ai"] },
  { re: /^\/v1\/orgs\/([^/]+)\/sso$/, any: ["sso"], plan: true },
  { re: /^\/v1\/auth\/sso\//, any: ["sso"] },
  { re: /^\/v1\/orgs\/([^/]+)\/scim(\/|$)/, any: ["sso"], plan: true },
  { re: /^\/v1\/auth\/saml\//, any: ["sso"] },
  // Provisioning (SCIM) is part of single sign-on; its plan check uses the token's organisation (scim.ts).
  { re: /^\/v1\/scim\//, any: ["sso"] },
  { re: /^\/v1\/webmail(\/|$)/, any: ["webmail"] },
  { re: /^\/v1\/auth\/(passkeys|passkeys\/options|passkey|passkey\/options)$/, any: ["passkeys"], methods: ["POST"] },
  { re: /^\/v1\/orgs$/, any: ["newOrganisations"], methods: ["POST"] },
  { re: /^\/v1\/orgs\/([^/]+)\/reseller$/, any: ["resellers"], methods: ["POST"] },
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Runs after sign-in is checked and before the request body is read: switched-off features answer 503, features outside the plan 402. */
@Injectable()
export class FeatureGate implements NestInterceptor {
  constructor(private switches: FeatureSwitches, private db: Db, @Inject(CONFIG) private config: Config) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (ctx.getType() !== "http") return next.handle();
    const req = ctx.switchToHttp().getRequest() as Request;
    const path = (req.originalUrl ?? req.url).split("?")[0];
    const rule = RULES.find((r) => r.re.test(path) && (!r.methods || r.methods.includes(req.method)));
    if (!rule) return next.handle();
    const on = [];
    for (const k of rule.any) if (await this.switches.isOn(k)) on.push(k);
    if (!on.length) throw featureOff(rule.any[0]);
    const orgId = rule.re.exec(path)?.[1];
    if (rule.plan && this.config.product === "cloud" && orgId && UUID.test(orgId) && (req.method !== "GET" || rule.planReads)) {
      const p = (await this.db.query("SELECT p.name, p.features FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.org_id = $1", [orgId])).rows[0] as { name: string; features: Record<string, boolean> } | undefined;
      // No subscription yet: the organisation is about to start its trial of the full plan.
      if (p && !on.some((k) => p.features[k] !== false)) {
        throw new HttpException({ error: "plan_feature", message: `${FEATURE_INFO[rule.any[0]].name} isn't part of the ${p.name} plan. Upgrade in Billing to use it.` }, HttpStatus.PAYMENT_REQUIRED);
      }
    }
    return next.handle();
  }
}
