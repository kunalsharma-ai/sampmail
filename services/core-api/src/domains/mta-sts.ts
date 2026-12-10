/**
 * MTA-STS (RFC 8461): serves each domain's policy at https://mta-sts.<domain>/.well-known/mta-sts.txt (the proxy in
 * front of the API terminates TLS for those names; GET /v1/mta-sts/ask tells an on-demand-TLS proxy such as Caddy
 * which names to get certificates for) and lets owners pick the mode.
 * TLS-RPT (RFC 8460): receives the daily TLS reports other mail servers post to /v1/tls-reports and shows them per
 * domain.
 */
import { BadRequestException, Body, Controller, Get, Header, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Throttle } from "../common/throttle.js";
import { Zod } from "../common/zod.js";
import { CONFIG, type Config } from "../config.js";
import { Db } from "../db/db.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";

const HOST = /^mta-sts\.((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/;
const newId = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14) + randomBytes(3).toString("hex");

const Report = z.object({
  "organization-name": z.string().min(1).max(200),
  "date-range": z.object({ "start-datetime": z.string().datetime({ offset: true }), "end-datetime": z.string().datetime({ offset: true }) }),
  "contact-info": z.string().max(300).optional(),
  "report-id": z.string().min(1).max(300),
  policies: z.array(z.object({
    policy: z.object({
      "policy-type": z.enum(["sts", "tlsa", "no-policy-found"]),
      "policy-string": z.array(z.string().max(500)).max(50).optional(),
      "policy-domain": z.string().min(1).max(253),
      "mx-host": z.union([z.string(), z.array(z.string())]).optional(),
    }),
    summary: z.object({ "total-successful-session-count": z.number().int().min(0), "total-failure-session-count": z.number().int().min(0) }),
    "failure-details": z.array(z.record(z.string(), z.unknown())).max(1000).optional(),
  })).min(1).max(100),
});

@Injectable()
export class MtaStsService {
  constructor(private db: Db, private audit: AuditService, private access: AccessService, private throttle: Throttle, @Inject(CONFIG) private config: Config) {}

  private on() {
    if (!this.config.mail.mtaStsHost) throw new NotFoundException({ error: "mta_sts_off", message: "MTA-STS isn't set up on this SampMail server (MTA_STS_HOST)." });
  }

  /** The policy text for mta-sts.<domain>, or null when SampMail doesn't serve that domain. */
  async policy(host: string): Promise<string | null> {
    if (!this.config.mail.mtaStsHost) return null;
    const m = HOST.exec(host.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, ""));
    if (!m) return null;
    const d = await this.db.one("SELECT mta_sts_mode, mta_sts_max_age FROM domains WHERE name = $1 AND verified_at IS NOT NULL", [m[1]]);
    if (!d) return null;
    const lines = ["version: STSv1", `mode: ${d.mta_sts_mode}`, ...this.config.mail.mxHosts.map((h) => `mx: ${h}`), `max_age: ${d.mta_sts_max_age}`];
    return lines.join("\r\n") + "\r\n";
  }

  async setMode(user: AuthUser, orgId: string, domainId: string, mode: "none" | "testing" | "enforce", maxAge: number | undefined, ip: string | null) {
    this.on();
    await this.access.requireOn(user, orgId, CAN.manageDomains, { type: "domain", id: domainId });
    const d = await this.db.one(
      `UPDATE domains SET mta_sts_mode = $3, mta_sts_max_age = COALESCE($4, mta_sts_max_age), mta_sts_id = $5
        WHERE id = $1 AND org_id = $2 RETURNING name::text AS name, mta_sts_mode, mta_sts_id, mta_sts_max_age`, [domainId, orgId, mode, maxAge ?? null, newId()]);
    if (!d) throw new NotFoundException({ error: "not_found", message: "Domain not found in this organisation." });
    await this.audit.record({ orgId, actorId: user.id, action: "domain.mta_sts_changed", target: d.name, detail: { mode, maxAge: d.mta_sts_max_age }, ip });
    return { mode: d.mta_sts_mode, id: d.mta_sts_id, maxAge: d.mta_sts_max_age, record: `v=STSv1; id=${d.mta_sts_id}` };
  }

  /** Stores a TLS report (JSON, optionally gzipped). Policies for domains SampMail doesn't know are ignored. */
  async receive(body: Buffer, ip: string | null) {
    if (ip) await this.throttle.limit(`tlsrpt:${ip}`, 300, 60 * 60_000);
    let raw = body;
    if (raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
      try { raw = gunzipSync(raw, { maxOutputLength: 20 * 1048576 }); } catch { throw new BadRequestException({ error: "bad_report", message: "The gzip data is damaged." }); }
    }
    let json: unknown;
    try { json = JSON.parse(raw.toString("utf8")); } catch { throw new BadRequestException({ error: "bad_report", message: "A TLS report must be JSON (RFC 8460)." }); }
    const p = Report.safeParse(json);
    if (!p.success) throw new BadRequestException({ error: "bad_report", message: "This isn't a valid TLS report (RFC 8460).", fields: p.error.issues.slice(0, 5).map((i) => ({ field: i.path.join("."), problem: i.message })) });
    const r = p.data;
    let stored = 0;
    for (const pol of r.policies) {
      const name = pol.policy["policy-domain"].toLowerCase().replace(/\.$/, "");
      const d = await this.db.one("SELECT id, org_id FROM domains WHERE name = $1", [name]);
      if (!d) continue;
      const mx = pol.policy["mx-host"] === undefined ? [] : ([] as string[]).concat(pol.policy["mx-host"]).slice(0, 20);
      const failures = (pol["failure-details"] ?? []).slice(0, 50);
      const ins = await this.db.query(
        `INSERT INTO tls_reports (domain_id, org_id, reporter, report_id, contact, date_start, date_end, policy_type, mx_hosts, success_count, failure_count, failures)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (domain_id, reporter, report_id, policy_type) DO NOTHING`,
        [d.id, d.org_id, r["organization-name"], r["report-id"], r["contact-info"] ?? null, r["date-range"]["start-datetime"], r["date-range"]["end-datetime"],
          pol.policy["policy-type"], mx, pol.summary["total-successful-session-count"], pol.summary["total-failure-session-count"], JSON.stringify(failures)]);
      stored += ins.rowCount ?? 0;
    }
    return { ok: true, stored };
  }

  async reports(user: AuthUser, orgId: string, domainId: string) {
    await this.access.require(user, orgId, CAN.view);
    const d = await this.db.one("SELECT id FROM domains WHERE id = $1 AND org_id = $2", [domainId, orgId]);
    if (!d) throw new NotFoundException({ error: "not_found", message: "Domain not found in this organisation." });
    const totals = (await this.db.query(
      `SELECT COALESCE(sum(success_count), 0)::bigint AS success, COALESCE(sum(failure_count), 0)::bigint AS failure, count(DISTINCT reporter)::int AS reporters
         FROM tls_reports WHERE domain_id = $1 AND date_end > now() - interval '30 days'`, [domainId])).rows[0];
    const reports = (await this.db.query(
      `SELECT id, reporter, report_id, date_start, date_end, policy_type, mx_hosts, success_count, failure_count, failures, received_at
         FROM tls_reports WHERE domain_id = $1 ORDER BY date_end DESC, reporter LIMIT 100`, [domainId])).rows;
    return { totals: { success: Number(totals.success), failure: Number(totals.failure), reporters: totals.reporters }, reports };
  }
}

const ModeBody = z.object({ mode: z.enum(["none", "testing", "enforce"]), maxAge: z.number().int().min(86400).max(31557600).optional() });
const uuid = new ParseUUIDPipe();

/** Served at the root (outside /v1): https://mta-sts.<domain>/.well-known/mta-sts.txt */
@Controller()
export class MtaStsPolicyController {
  constructor(private s: MtaStsService) {}
  @Public() @Get(".well-known/mta-sts.txt") @Header("cache-control", "max-age=300")
  async policy(@Req() r: Request, @Res() res: Response) {
    const text = await this.s.policy(String(r.headers.host ?? ""));
    if (text === null) { res.status(404).type("text/plain").send("No MTA-STS policy here.\n"); return; }
    res.status(200).type("text/plain; charset=utf-8").send(text);
  }
}

@Controller()
export class MtaStsController {
  constructor(private s: MtaStsService) {}
  /** For an on-demand-TLS proxy: may it get a certificate for this name? */
  @Public() @Get("mta-sts/ask")
  async ask(@Query("domain") domain: string, @Res() res: Response) { res.status((await this.s.policy(String(domain ?? ""))) === null ? 404 : 200).end(); }
  @Public() @Post("tls-reports") @HttpCode(200)
  receive(@Req() r: Request) {
    if (!Buffer.isBuffer(r.body)) throw new BadRequestException({ error: "bad_report", message: "Send the report as application/tlsrpt+json or application/tlsrpt+gzip." });
    return this.s.receive(r.body, clientIp(r));
  }
  @Put("orgs/:orgId/domains/:domainId/mta-sts")
  mode(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("domainId", uuid) d: string, @Body(new Zod(ModeBody)) b: z.infer<typeof ModeBody>, @Req() r: Request) {
    return this.s.setMode(u, o, d, b.mode, b.maxAge, clientIp(r));
  }
  @Get("orgs/:orgId/domains/:domainId/tls-reports")
  reports(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("domainId", uuid) d: string) { return this.s.reports(u, o, d); }
}
