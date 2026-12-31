import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN, type Permission } from "../orgs/access.service.js";
import { seal } from "../crypto/secretbox.js";
import type { AuthUser } from "../common/auth.js";
import { checkAll, namedSpfTerm, recordsFor, type DnsResolver, type DomainDnsSpec } from "./dns-checker.js";

export const DNS_RESOLVER = Symbol("DNS_RESOLVER");

const COLS = "id, org_id, name, dkim_selector, dkim_public_key, verification_token, verified_at, last_check, last_checked_at, created_at, mta_sts_mode, mta_sts_id, mta_sts_max_age, dmarc_report_to";

@Injectable()
export class DomainsService {
  constructor(
    private db: Db, private audit: AuditService, private access: AccessService,
    @Inject(CONFIG) private config: Config, @Inject(DNS_RESOLVER) private resolver: DnsResolver,
  ) {}

  private named: { until: number; term: Promise<string | null> } | null = null;
  /** The mail host's name to suggest in SPF when the sending address is configured as an IP. Looked up every 10 minutes. */
  private spfSuggest(): Promise<string | null> {
    if (!this.named || this.named.until < Date.now())
      this.named = { until: Date.now() + 600_000, term: namedSpfTerm(this.resolver, this.config.mail.spfInclude, this.config.mail.mxHosts) };
    return this.named.term;
  }

  private async spec(d: any): Promise<DomainDnsSpec> {
    return {
      spfSuggest: (await this.spfSuggest()) ?? undefined,
      domain: d.name, verificationToken: d.verification_token, dkimSelector: d.dkim_selector, dkimPublicKey: d.dkim_public_key,
      spfInclude: this.config.mail.spfInclude, mxHosts: this.config.mail.mxHosts, dmarcReportTo: d.dmarc_report_to,
      mtaSts: this.config.mail.mtaStsHost && d.mta_sts_id ? { id: d.mta_sts_id, host: this.config.mail.mtaStsHost } : null,
      tlsRptRua: this.config.mail.tlsRptRua ?? null,
    };
  }

  private async view(d: any) {
    return {
      id: d.id, name: d.name, verified: !!d.verified_at, verifiedAt: d.verified_at, createdAt: d.created_at,
      records: recordsFor(await this.spec(d)), lastCheck: d.last_check, lastCheckedAt: d.last_checked_at,
      mtaSts: this.config.mail.mtaStsHost ? { mode: d.mta_sts_mode, id: d.mta_sts_id, maxAge: d.mta_sts_max_age } : null,
      tlsReports: !!this.config.mail.tlsRptRua,
    };
  }

  private async load(user: AuthUser, orgId: string, domainId: string, roles: Permission = CAN.view) {
    if (roles === CAN.view) await this.access.require(user, orgId, roles);
    else await this.access.requireOn(user, orgId, roles, { type: "domain", id: domainId });
    const d = await this.db.one(`SELECT ${COLS} FROM domains WHERE id = $1 AND org_id = $2`, [domainId, orgId]);
    if (!d) throw new NotFoundException({ error: "not_found", message: "Domain not found in this organisation." });
    return d;
  }

  async add(user: AuthUser, orgId: string, name: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageDomains);
    const practice = (await this.db.one("SELECT playground FROM organisations WHERE id = $1", [orgId]))?.playground;
    if (practice && !/\.(example|test)$/i.test(name))
      throw new BadRequestException({ error: "practice_domain", message: "In the playground, use a practice name ending in .example or .test (like yourcompany.example), so no real domain is claimed.", fields: [{ field: "name", problem: "Use a name ending in .example or .test." }] });
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const priv = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    // Selector carries the year and month so keys can be rotated without clashing.
    const now = new Date();
    const selector = `sm${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const d = await this.db.one(
      `INSERT INTO domains (org_id, name, verification_token, dkim_selector, dkim_public_key, dkim_private_enc)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (name) DO NOTHING RETURNING ${COLS}`,
      [orgId, name, randomBytes(18).toString("base64url"), selector, pub, seal(this.config.secretKey, priv, `dkim:${name}`)]);
    if (!d) throw new ConflictException({ error: "domain_taken", message: "This domain is already connected to SampMail. If it's yours, contact support to move it." });
    await this.audit.record({ orgId, actorId: user.id, action: "domain.added", target: name, ip });
    return this.view(d);
  }

  async list(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return Promise.all((await this.db.query(`SELECT ${COLS} FROM domains WHERE org_id = $1 ORDER BY name`, [orgId])).rows.map((d) => this.view(d)));
  }

  async get(user: AuthUser, orgId: string, domainId: string) {
    return this.view(await this.load(user, orgId, domainId));
  }

  /** Runs live DNS lookups and stores the result. Ownership, once proved, stays proved. */
  async check(user: AuthUser, orgId: string, domainId: string, ip: string | null) {
    const d = await this.load(user, orgId, domainId, CAN.manageDomains);
    const results = await checkAll(this.resolver, await this.spec(d));
    const owned = results.find((r) => r.id === "ownership")!.status === "pass";
    const u = await this.db.one(
      `UPDATE domains SET last_check = $2, last_checked_at = now(), verified_at = COALESCE(verified_at, CASE WHEN $3 THEN now() END)
       WHERE id = $1 RETURNING ${COLS}`, [d.id, JSON.stringify(results), owned]);
    if (!d.verified_at && u.verified_at) await this.audit.record({ orgId, actorId: user.id, action: "domain.verified", target: d.name, ip });
    return this.view(u);
  }

  async remove(user: AuthUser, orgId: string, domainId: string, ip: string | null) {
    const d = await this.load(user, orgId, domainId, CAN.deleteDomains);
    await this.db.query("DELETE FROM domains WHERE id = $1", [d.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "domain.removed", target: d.name, ip });
    return { ok: true };
  }
}
