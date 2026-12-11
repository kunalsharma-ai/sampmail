import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { AccessService, CAN, type Permission } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { DomainsService } from "../domains/domains.service.js";
import { MailboxesService } from "../mailboxes/mailboxes.js";
import { InboxesService } from "../inboxes/inboxes.js";
import { ModulesService } from "../mailer/modules.service.js";
import { ListsService } from "../campaigns/lists.js";
import { OrgsService } from "../orgs/orgs.service.js";
import { PlanService } from "../billing/plans.js";
import { BLUEPRINTS, blueprint, INDUSTRY_WORDS, type Blueprint } from "./blueprints.js";

export type StepKind = "domain" | "mailbox" | "inbox" | "module" | "list" | "industry" | "advice";
export interface Step {
  id: string; kind: StepKind; title: string; why: string;
  localPart?: string; name?: string; slug?: string; fromLocal?: string; hourly?: number; daily?: number; key?: boolean; industry?: string; route?: string;
  status: "todo" | "done" | "waiting" | "failed" | "skipped"; result?: string | null;
}
export interface Plan { id: string; source: "magic" | "blueprint" | "playground"; request: string; blueprint: string | null; domain: string | null; steps: Step[]; notes: string[]; createdAt: string; updatedAt: string }

const NEEDS: Record<StepKind, Permission | null> = { domain: CAN.manageDomains, mailbox: CAN.manageMail, inbox: CAN.manageInboxes, module: CAN.manageModules, list: CAN.manageCampaigns, industry: CAN.manageSettings, advice: null };
const USES_DOMAIN = new Set<StepKind>(["mailbox", "inbox", "module"]);
const id = () => randomUUID().slice(0, 8);
const local = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9._-]+/g, ".").replace(/^[._-]+|[._-]+$/g, "").slice(0, 64);

const NUMBERS: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, fifty: 50, hundred: 100 };
const ROLE_INBOXES: Record<string, string> = { support: "Support", help: "Help desk", helpdesk: "Help desk", sales: "Sales", info: "Enquiries", enquiries: "Enquiries", hr: "HR", careers: "Careers", jobs: "Careers", billing: "Billing", accounts: "Accounts", contact: "Contact", hello: "Hello", care: "Customer care" };

/**
 * Turns a request in everyday words into a setup plan, by wording rules (no AI model, nothing leaves the server).
 * "I want to create ten employee emails and connect my website for OTP verification" →
 * domain check, ten mailboxes, a sending module with an API key for OTPs.
 */
export function understand(text: string): { domain: string | null; steps: Step[]; notes: string[]; industry: string | null } {
  const t = ` ${text.replace(/\s+/g, " ").trim()} `;
  const lower = t.toLowerCase();
  const steps: Step[] = [];
  const notes: string[] = [];
  const s = (x: Omit<Step, "id" | "status">) => steps.push({ ...x, id: id(), status: "todo" });

  const emails = [...t.matchAll(/\b([a-z0-9._%+-]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/gi)];
  const domains = [...t.matchAll(/(?<![@\w.-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,24}))(?![\w@-])/gi)].map((m) => m[1].toLowerCase()).filter((d) => !/\.(png|jpg|pdf|docx?|xlsx?)$/.test(d));
  const domain = (emails[0]?.[2] ?? domains[0] ?? null)?.toLowerCase() ?? null;
  if (domain) s({ kind: "domain", title: `Connect ${domain}`, why: "Your addresses use your own domain. SampMail shows the DNS records to add, then checks them." });

  // People named in the request: "for Anita, Ravi and Meena".
  const named = /\b(?:for|named|called|accounts? for|mailboxes? for|emails? for)\s+((?:[A-Z][a-z]+(?:\s[A-Z][a-z]+)?)(?:\s*(?:,|and|&)\s*[A-Z][a-z]+(?:\s[A-Z][a-z]+)?)*)/.exec(t);
  const people = named ? named[1].split(/\s*(?:,|\band\b|&)\s*/).map((x) => x.trim()).filter(Boolean) : [];
  for (const p of people) s({ kind: "mailbox", localPart: local(p.split(" ")[0]), name: p, title: `Mailbox for ${p}`, why: "A personal mailbox with its own password." });
  for (const e of emails) {
    const lp = e[1].toLowerCase();
    if (ROLE_INBOXES[lp] && /\b(shared|team|inbox|desk|queue)\b/.test(lower)) s({ kind: "inbox", localPart: lp, name: ROLE_INBOXES[lp], title: `Shared inbox ${lp}@`, why: "Several people answer it together, with assignment and notes." });
    else if (!steps.some((x) => x.localPart === lp)) s({ kind: "mailbox", localPart: lp, name: lp.charAt(0).toUpperCase() + lp.slice(1), title: `Mailbox ${lp}@`, why: "An address that receives and sends mail." });
  }
  // "ten employee emails", "5 mailboxes", "create 12 accounts"
  const count = /\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|fifty|hundred)\s+(?:new\s+)?(?:employee|staff|team|user|people|person|member|official|company|work)?\s*(?:e-?mail(?:\s?(?:id|address|account))?|mailbox|account|address|inbox|login|id)e?s?\b/i.exec(t);
  if (count && !people.length) {
    const n = Math.min(NUMBERS[count[1].toLowerCase()] ?? Number(count[1]), 50);
    if (n > 0) {
      for (let i = 1; i <= n; i++) s({ kind: "mailbox", localPart: `employee${i}`, name: `Employee ${i}`, title: `Mailbox ${i} of ${n}`, why: "Change the name and address to the person's before running." });
      if (Number(count[1]) > 50) notes.push("Plans hold at most 50 mailboxes. Use Email Accounts → bulk create for more.");
    }
  }
  // Role addresses: "a support inbox", "shared sales mailbox".
  for (const [w, label] of Object.entries(ROLE_INBOXES)) {
    if (new RegExp(`\\b${w}\\s+(?:shared\\s+)?(?:inbox|desk|queue|team|email|mailbox|address)\\b|\\bshared\\s+${w}\\b`, "i").test(t) && !steps.some((x) => x.localPart === w))
      s({ kind: "inbox", localPart: w, name: label, title: `Shared inbox ${w}@`, why: "Several people answer it together, with assignment and notes." });
  }
  if (/\b(otp|one[- ]time|verification|verify|password reset|sign[- ]?up|login codes?|transactional|website|web ?site|our app|my app|application|alerts?|notifications?|crm|erp)\b/i.test(t)) {
    const what = /\botp|one[- ]time|verif|login code/i.test(t) ? "OTP" : /alert|notification/i.test(t) ? "Alerts" : "Website";
    s({ kind: "module", slug: what.toLowerCase(), name: `${what} mail`, fromLocal: what === "OTP" ? "verify" : "no-reply", hourly: 2000, daily: 20000, key: true, title: `Sending module “${what} mail” with an API key`, why: "Your website or app sends through it with its own key, limits and delivery reports." });
    s({ kind: "advice", title: "Connect your website or app", why: "Put the API key in your app's settings and call POST /v1/send, or use SMTP. The Developer Centre has examples for PHP, Python and Node.", route: "developer" });
  }
  if (/\b(newsletter|campaign|marketing|promotion|promotional|bulk|announcement|subscribers?)\b/i.test(t))
    s({ kind: "list", name: /newsletter/i.test(t) ? "Newsletter" : "Customers", title: "Contact list for campaigns", why: "Import people who agreed to hear from you; SampMail keeps the consent record and unsubscribes." });
  if (/\b(ai|assistant|auto[- ]?reply|chatbot|bot)\b/i.test(t)) s({ kind: "advice", title: "Create an AI employee", why: "It drafts replies for a shared inbox from your knowledge base, on your own AI server. You approve before anything is sent.", route: "ai" });
  if (/\b(server|dedicated|self[- ]host|on[- ]prem|vps)\b/i.test(t)) s({ kind: "advice", title: "Plan your own mail server", why: "The server wizard checks your machine and installs Postfix, Dovecot, Rspamd and ClamAV over SSH.", route: "servers" });
  if (/\b(secure|security|mfa|2fa|two[- ]step)\b/i.test(t)) s({ kind: "advice", title: "Require two-step sign-in", why: "Settings → Security: require MFA for everyone.", route: "settings" });
  if (/\b(sso|single sign[- ]on|okta|azure ad|entra|google workspace)\b/i.test(t)) s({ kind: "advice", title: "Connect single sign-on", why: "Settings → Single sign-on: SAML or OpenID, plus SCIM provisioning.", route: "settings" });
  if (/\b(migrat|move (my|our) (mail|email)|import|gmail|outlook|zoho)\w*/i.test(t)) s({ kind: "advice", title: "Bring existing mail across", why: "My Email → Mail settings → Import copies a mailbox from another provider over IMAP.", route: "inbox" });
  const industry = INDUSTRY_WORDS.find(([re]) => re.test(t))?.[1] ?? null;
  if (industry) s({ kind: "industry", industry, title: `Use the ${blueprint(industry)!.name} workspace`, why: "Home shows the tasks this kind of organisation does most. A full blueprint is in Business Blueprints." });
  if (steps.some((x) => USES_DOMAIN.has(x.kind)) && !domain) notes.push("Which domain should these addresses use? Add it above (for example yourcompany.com).");
  return { domain, steps, notes, industry };
}

/** A blueprint as plan steps. */
export function blueprintSteps(b: Blueprint): Step[] {
  const st = (x: Omit<Step, "id" | "status">): Step => ({ ...x, id: id(), status: "todo" });
  return [
    ...b.mailboxes.map((m) => st({ kind: "mailbox", localPart: m.localPart, name: m.name, title: `Mailbox ${m.localPart}@`, why: m.why })),
    ...b.inboxes.map((m) => st({ kind: "inbox", localPart: m.localPart, name: m.name, title: `Shared inbox ${m.localPart}@`, why: m.why })),
    ...b.modules.map((m) => st({ kind: "module", slug: m.slug, name: m.name, fromLocal: m.fromLocal, hourly: m.hourly, daily: m.daily, key: true, title: `Sending module “${m.name}”`, why: m.why })),
    ...b.lists.map((l) => st({ kind: "list", name: l.name, title: `Contact list “${l.name}”`, why: l.why })),
    st({ kind: "industry", industry: b.id, title: `Use the ${b.name} workspace`, why: "Home shows the tasks this kind of organisation does most." }),
    ...b.advice.map((a) => st({ kind: "advice", title: a.text, why: "A recommendation: open it and decide.", route: a.route })),
  ];
}

const StepSchema = z.object({
  id: z.string().max(20), kind: z.enum(["domain", "mailbox", "inbox", "module", "list", "industry", "advice"]), title: z.string().max(300), why: z.string().max(1000),
  localPart: z.string().regex(/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i, "Letters, digits, dots, dashes and underscores.").optional(),
  name: z.string().trim().max(200).optional(), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/).optional(), fromLocal: z.string().regex(/^[a-z0-9._-]{1,64}$/i).optional(),
  hourly: z.number().int().min(1).max(100000).optional(), daily: z.number().int().min(1).max(1000000).optional(), key: z.boolean().optional(), industry: z.string().max(40).optional(), route: z.string().max(40).optional(),
  status: z.enum(["todo", "done", "waiting", "failed", "skipped"]).default("todo"), result: z.string().max(2000).nullable().optional(),
});
const domainRe = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i;

@Injectable()
export class SetupService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private domains: DomainsService, private mailboxes: MailboxesService,
    private inboxes: InboxesService, private modules: ModulesService, private lists: ListsService, private orgs: OrgsService, private plans: PlanService) {}

  private row(r: any): Plan { return { id: r.id, source: r.source, request: r.request, blueprint: r.blueprint, domain: r.domain, steps: r.steps, notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at }; }

  async industry(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    const r = await this.db.one("SELECT industry FROM organisations WHERE id = $1", [orgId]);
    const b = blueprint(r?.industry);
    return { industry: b ? { id: b.id, name: b.name, colour: b.colour, workspace: b.workspace } : null };
  }

  async setIndustry(user: AuthUser, orgId: string, industry: string | null, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageSettings);
    if (industry && !blueprint(industry)) throw new BadRequestException({ error: "unknown_industry", message: "Unknown industry." });
    await this.db.query("UPDATE organisations SET industry = $2 WHERE id = $1", [orgId, industry]);
    await this.audit.record({ orgId, actorId: user.id, action: "industry.set", target: industry ?? "none", ip });
    return this.industry(user, orgId);
  }

  blueprints() { return BLUEPRINTS.map((b) => ({ ...b, steps: blueprintSteps(b).length })); }

  async plansOf(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.db.query("SELECT * FROM setup_plans WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20", [orgId])).rows.map((r) => this.row(r));
  }

  async plan(user: AuthUser, orgId: string, planId: string) {
    await this.access.require(user, orgId, CAN.view);
    const r = await this.db.one("SELECT * FROM setup_plans WHERE id = $1 AND org_id = $2", [planId, orgId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That plan isn't there any more." });
    return this.row(r);
  }

  private async save(user: AuthUser, orgId: string, p: { source: Plan["source"]; request: string; blueprint: string | null; domain: string | null; steps: Step[]; notes: string[] }) {
    const r = await this.db.one(
      "INSERT INTO setup_plans (org_id, source, request, blueprint, domain, steps, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
      [orgId, p.source, p.request, p.blueprint, p.domain, JSON.stringify(p.steps), JSON.stringify(p.notes), user.id]);
    return this.row(r);
  }

  async magic(user: AuthUser, orgId: string, text: string) {
    await this.access.require(user, orgId, CAN.view);
    const u = understand(text);
    if (!u.steps.length) return { understood: false, message: "SampMail couldn't find a task in that. Try something like “Create five employee emails on mycompany.com and a support inbox” or “Connect my website for OTP emails”.", plan: null };
    const domain = u.domain ?? (await this.firstDomain(orgId));
    // Already connected: no step for it.
    if (u.domain && (await this.db.one("SELECT 1 FROM domains WHERE org_id = $1 AND name = $2", [orgId, u.domain]))) u.steps = u.steps.filter((s) => s.kind !== "domain");
    return { understood: true, message: null, plan: await this.save(user, orgId, { source: "magic", request: text, blueprint: u.industry, domain, steps: u.steps, notes: u.notes }) };
  }

  async fromBlueprint(user: AuthUser, orgId: string, id: string, domain: string | null) {
    await this.access.require(user, orgId, CAN.view);
    const b = blueprint(id);
    if (!b) throw new NotFoundException({ error: "not_found", message: "Unknown blueprint." });
    const d = domain ?? (await this.firstDomain(orgId));
    const steps = blueprintSteps(b);
    if (d && !(await this.db.one("SELECT 1 FROM domains WHERE org_id = $1 AND name = $2", [orgId, d]))) steps.unshift({ id: randomUUID().slice(0, 8), kind: "domain", title: `Connect ${d}`, why: "Your addresses use your own domain.", status: "todo" });
    return this.save(user, orgId, { source: "blueprint", request: b.name, blueprint: b.id, domain: d, steps, notes: d ? [] : ["Which domain should these addresses use? Add it above."] });
  }

  private async firstDomain(orgId: string) {
    return (await this.db.one("SELECT name::text FROM domains WHERE org_id = $1 ORDER BY verified_at IS NULL, created_at LIMIT 1", [orgId]))?.name ?? null;
  }

  async edit(user: AuthUser, orgId: string, planId: string, b: { domain: string | null; steps: z.infer<typeof StepSchema>[] }) {
    const p = await this.plan(user, orgId, planId);
    if (b.domain && !domainRe.test(b.domain)) throw new BadRequestException({ error: "invalid", fields: [{ field: "domain", problem: "Enter a domain like yourcompany.com." }] });
    // Steps already done stay as they were; new or changed ones start again.
    const done = new Map(p.steps.filter((s) => s.status === "done").map((s) => [s.id, s]));
    const steps = b.steps.map((s) => done.get(s.id) ?? { ...s, status: "todo" as const, result: null });
    const domain = b.domain?.toLowerCase() ?? null;
    if (domain && domain !== p.domain && !steps.some((s) => s.kind === "domain") && !(await this.db.one("SELECT 1 FROM domains WHERE org_id = $1 AND name = $2", [orgId, domain])))
      steps.unshift({ id: randomUUID().slice(0, 8), kind: "domain", title: `Connect ${domain}`, why: "Your addresses use your own domain.", status: "todo" });
    for (const s of steps) if (s.kind === "domain" && s.status !== "done" && domain) s.title = `Connect ${domain}`;
    const r = await this.db.one("UPDATE setup_plans SET domain = $3, steps = $4, updated_at = now() WHERE id = $1 AND org_id = $2 RETURNING *", [planId, orgId, domain, JSON.stringify(steps)]);
    return this.row(r);
  }

  /** What running the chosen steps needs: permissions the person lacks, and whether the domain is ready. */
  async preview(user: AuthUser, orgId: string, planId: string) {
    const p = await this.plan(user, orgId, planId);
    const m = await this.access.membership(user.id, orgId);
    const have = new Set(m?.permissions ?? []);
    const d = p.domain ? await this.db.one("SELECT verified_at IS NOT NULL AS verified FROM domains WHERE org_id = $1 AND name = $2", [orgId, p.domain]) : null;
    return {
      steps: p.steps.map((s) => ({ id: s.id, allowed: !NEEDS[s.kind] || have.has(NEEDS[s.kind]!), needs: NEEDS[s.kind] })),
      domain: p.domain ? { name: p.domain, connected: !!d, verified: !!d?.verified } : null,
      seatsNeeded: p.steps.filter((s) => s.kind === "mailbox" && s.status !== "done").length,
    };
  }

  /** Runs the steps the person ticked, in order. Each uses the same checks as doing it by hand. Secrets are returned once, never stored. */
  async run(user: AuthUser, orgId: string, planId: string, include: string[], ip: string | null) {
    const p = await this.plan(user, orgId, planId);
    const chosen = new Set(include);
    const secrets: { step: string; label: string; value: string }[] = [];
    let domain = p.domain ? await this.db.one("SELECT id, name::text, verified_at FROM domains WHERE org_id = $1 AND name = $2", [orgId, p.domain]) : null;
    for (const s of p.steps) {
      if (!chosen.has(s.id) || s.status === "done") continue;
      try {
        switch (s.kind) {
          case "domain": {
            if (!p.domain) throw new BadRequestException({ message: "Add the domain name first." });
            if (!domain) { await this.domains.add(user, orgId, p.domain, ip); domain = await this.db.one("SELECT id, name::text, verified_at FROM domains WHERE org_id = $1 AND name = $2", [orgId, p.domain]); }
            s.status = "done"; s.result = domain?.verified_at ? `${p.domain} is connected and verified.` : `${p.domain} added. Add its DNS records (Domains shows them), then run the plan again for the steps that need it.`;
            break;
          }
          case "mailbox": case "inbox": case "module": {
            if (!domain) { s.status = "waiting"; s.result = "Waiting for a domain: add it to the plan."; break; }
            if (!domain.verified_at) { s.status = "waiting"; s.result = `Waiting for ${domain.name} to be verified. Add its DNS records, check it in Domains, then run again.`; break; }
            if (s.kind === "mailbox") {
              const r = await this.mailboxes.create(user, orgId, { domainId: domain.id, localPart: s.localPart!, name: s.name ?? s.localPart!, quotaMb: await this.defaultQuota(orgId) }, ip) as { address: string; password?: string };
              if (r.password) secrets.push({ step: s.id, label: `Password for ${r.address}`, value: r.password });
              s.result = `${r.address} created.`;
            } else if (s.kind === "inbox") {
              await this.inboxes.create(user, orgId, { domainId: domain.id, localPart: s.localPart!, name: s.name ?? s.localPart! }, ip);
              s.result = `${s.localPart}@${domain.name} shared inbox created.`;
            } else {
              const m = await this.modules.create(user, orgId, { slug: s.slug!, name: s.name!, fromEmail: `${s.fromLocal ?? "no-reply"}@${domain.name}`, fromName: s.name!, hourlyLimit: s.hourly ?? 1000, dailyLimit: s.daily ?? 10000 }, ip) as { id: string };
              if (s.key) { const k = await this.modules.createKey(user, orgId, m.id, { name: "Created by Magic Setup", allowedIps: [] }, ip); secrets.push({ step: s.id, label: `API key for ${s.name}`, value: k.key }); }
              s.result = `Module ${s.slug} sends as ${s.fromLocal ?? "no-reply"}@${domain.name}.`;
            }
            s.status = "done";
            break;
          }
          case "list": await this.lists.create(user, orgId, s.name!, ip); s.status = "done"; s.result = `List “${s.name}” created. Import contacts with their consent.`; break;
          case "industry": await this.setIndustry(user, orgId, s.industry ?? null, ip); s.status = "done"; s.result = "Home now shows this workspace's tasks."; break;
          case "advice": s.status = "done"; s.result = "Noted."; break;
        }
      } catch (e) {
        const x = e as { response?: { message?: unknown }; message?: string; status?: number };
        const msg = typeof x.response?.message === "string" ? x.response.message : x.message ?? "That step didn't work.";
        // Already there counts as done, so a plan can be run again safely.
        if (x.status === 409) { s.status = "done"; s.result = `Already there. ${msg}`; }
        else { s.status = "failed"; s.result = x.status === 403 ? "Your role can't do this step. Ask an owner or admin." : msg; }
      }
    }
    await this.db.query("UPDATE setup_plans SET steps = $3, updated_at = now(), last_run_at = now() WHERE id = $1 AND org_id = $2", [planId, orgId, JSON.stringify(p.steps)]);
    await this.audit.record({ orgId, actorId: user.id, action: "setup.plan_run", target: p.request.slice(0, 120), detail: { steps: include.length, done: p.steps.filter((s) => s.status === "done").length }, ip });
    return { plan: await this.plan(user, orgId, planId), secrets };
  }

  private async defaultQuota(orgId: string) { return Math.min(5120, (await this.plans.maxQuotaMb(orgId)) ?? 5120); }

  // ---- Safe Playground

  async playgrounds(user: AuthUser) {
    return (await this.db.query(
      `SELECT o.id, o.name, o.slug, o.created_at, o.industry, (SELECT count(*)::int FROM messages x WHERE x.org_id = o.id AND x.status = 'captured') AS captured
         FROM organisations o JOIN memberships m ON m.org_id = o.id AND m.user_id = $1 WHERE o.playground AND o.playground_closed_at IS NULL ORDER BY o.created_at DESC`, [user.id])).rows;
  }

  /** A practice organisation with sample data. Its mail is captured, its domains never reach the mail servers. */
  async startPlayground(user: AuthUser, b: { industry: string | null }, ip: string | null) {
    const open = await this.playgrounds(user);
    if (open.length >= 3) throw new BadRequestException({ error: "too_many", message: "You have three practice organisations. Close one first." });
    const tag = randomBytes(3).toString("hex");
    const bp = blueprint(b.industry) ?? blueprint("small-business")!;
    const org = await this.orgs.create(user, { name: `Practice: ${bp.name}`, slug: `practice-${tag}` }, ip);
    await this.db.query("UPDATE organisations SET playground = true WHERE id = $1", [org.id]);
    if (this.plans.enabled) {
      // A practice organisation is never billed and its trial never ends.
      await this.db.tx(async (q) => { await this.plans.subscription(q, org.id); await q.query("UPDATE subscriptions SET trial_ends_at = now() + interval '100 years', current_period_end = now() + interval '100 years' WHERE org_id = $1", [org.id]); });
    }
    const domain = `${bp.id}-${tag}.example`;
    const plan = await this.fromBlueprint(user, org.id, bp.id, domain);
    const res = await this.run(user, org.id, plan.id, plan.steps.map((s) => s.id), ip);
    const list = (await this.db.one("SELECT id FROM contact_lists WHERE org_id = $1 ORDER BY created_at LIMIT 1", [org.id]))?.id;
    if (list) await this.lists.add(user, org.id, list, ["asha", "rohan", "meera", "vikram", "sara"].map((n) => ({ email: `${n}@customers.example`, name: n.charAt(0).toUpperCase() + n.slice(1) })), "Practice sample data", ip);
    await this.audit.record({ orgId: org.id, actorId: user.id, action: "playground.started", target: bp.id, ip });
    return { org: { id: org.id, name: org.name, slug: org.slug }, domain, plan: res.plan, secrets: res.secrets };
  }

  async closePlayground(user: AuthUser, orgId: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageSettings);
    const o = await this.db.one("SELECT playground FROM organisations WHERE id = $1", [orgId]);
    if (!o?.playground) throw new ForbiddenException({ error: "not_practice", message: "Only practice organisations can be closed here." });
    await this.audit.record({ orgId, actorId: user.id, action: "playground.closed", ip });
    await this.db.query("UPDATE organisations SET playground_closed_at = now() WHERE id = $1", [orgId]);
    await this.db.query("DELETE FROM memberships WHERE org_id = $1", [orgId]);
    return { ok: true };
  }
}

const EditBody = z.object({ domain: z.string().trim().max(253).nullable().default(null), steps: z.array(StepSchema).max(80) });

@Controller()
export class SetupController {
  constructor(private s: SetupService) {}
  @Get("setup/blueprints") blueprints() { return this.s.blueprints(); }
  @Get("orgs/:orgId/industry") industry(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string) { return this.s.industry(u, o); }
  @Put("orgs/:orgId/industry") setIndustry(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Body(new Zod(z.object({ industry: z.string().max(40).nullable() }))) b: { industry: string | null }, @Req() r: Request) { return this.s.setIndustry(u, o, b.industry, clientIp(r)); }
  @Get("orgs/:orgId/setup/plans") plans(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string) { return this.s.plansOf(u, o); }
  @Post("orgs/:orgId/setup/magic") @HttpCode(200) magic(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Body(new Zod(z.object({ text: z.string().trim().min(3, "Say what you'd like to set up.").max(2000) }))) b: { text: string }) { return this.s.magic(u, o, b.text); }
  @Post("orgs/:orgId/setup/blueprints/:id") @HttpCode(201) fromBlueprint(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Param("id") id: string, @Body(new Zod(z.object({ domain: z.string().trim().toLowerCase().regex(domainRe, "Enter a domain like yourcompany.com.").nullable().default(null) }))) b: { domain: string | null }) { return this.s.fromBlueprint(u, o, id, b.domain); }
  @Get("orgs/:orgId/setup/plans/:id") plan(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Param("id", ParseUUIDPipe) id: string) { return this.s.plan(u, o, id); }
  @Put("orgs/:orgId/setup/plans/:id") edit(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Param("id", ParseUUIDPipe) id: string, @Body(new Zod(EditBody)) b: z.infer<typeof EditBody>) { return this.s.edit(u, o, id, b); }
  @Get("orgs/:orgId/setup/plans/:id/preview") preview(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Param("id", ParseUUIDPipe) id: string) { return this.s.preview(u, o, id); }
  @Post("orgs/:orgId/setup/plans/:id/run") @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Param("id", ParseUUIDPipe) id: string, @Body(new Zod(z.object({ include: z.array(z.string().max(20)).min(1, "Choose at least one step.").max(80) }))) b: { include: string[] }, @Req() r: Request) { return this.s.run(u, o, id, b.include, clientIp(r)); }
  @Get("playground") playgrounds(@CurrentUser() u: AuthUser) { return this.s.playgrounds(u); }
  @Post("playground") @HttpCode(201) start(@CurrentUser() u: AuthUser, @Body(new Zod(z.object({ industry: z.string().max(40).nullable().default(null) }))) b: { industry: string | null }, @Req() r: Request) { return this.s.startPlayground(u, b, clientIp(r)); }
  @Post("playground/:orgId/close") @HttpCode(200) close(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Req() r: Request) { return this.s.closePlayground(u, o, clientIp(r)); }
}
