import { Controller, Get, Injectable, Param, ParseUUIDPipe, Query } from "@nestjs/common";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";

/**
 * Delivery report from SampMail's own records: what was handed to the relay, what bounced, what was marked as spam.
 * Thresholds follow mailbox providers' published guidance (Google: keep spam complaints under 0.1%, never reach 0.3%).
 */
@Injectable()
export class DeliveryReportService {
  constructor(private db: Db, private access: AccessService) {}

  async report(user: AuthUser, orgId: string, q: { days: number; moduleId?: string; tz: string }) {
    await this.access.require(user, orgId, CAN.view);
    // On Cloud, how far back reports go depends on the plan (Starter 30 days, Business 90, Pro a year).
    const plan = await this.db.one("SELECT p.report_days FROM subscriptions su JOIN plans p ON p.id = su.plan_id WHERE su.org_id = $1", [orgId]);
    const limit = plan?.report_days ?? 365;
    q = { ...q, days: Math.min(q.days, limit) };
    const where = "x.org_id = $1 AND x.created_at > now() - make_interval(days => $2) AND ($3::uuid IS NULL OR x.module_id = $3)";
    const p = [orgId, q.days, q.moduleId ?? null];
    const by = Object.fromEntries((await this.db.query(`SELECT status, count(*)::int AS n FROM messages x WHERE ${where} GROUP BY status`, p)).rows.map((r) => [r.status, r.n]));
    const n = (k: string) => by[k] ?? 0;
    const totals = {
      made: Object.values(by).reduce((a: number, b) => a + (b as number), 0), accepted: n("accepted"), bounced: n("bounced"), complained: n("complained"),
      failed: n("failed") + n("expired"), waiting: n("queued") + n("sending") + n("deferred"), suppressed: n("suppressed"), cancelled: n("cancelled"),
    };
    // Bounces and complaints are reported after acceptance, so they count as handed over too.
    const handedOver = totals.accepted + totals.bounced + totals.complained;
    const rates = {
      bounce: handedOver ? (totals.bounced + totals.failed) / (handedOver + totals.failed) : null,
      complaint: handedOver ? totals.complained / handedOver : null,
    };
    const daily = (await this.db.query(
      `SELECT to_char(date_trunc('day', x.created_at AT TIME ZONE $4), 'YYYY-MM-DD') AS day,
              count(*) FILTER (WHERE x.status IN ('accepted', 'bounced', 'complained'))::int AS handed_over,
              count(*) FILTER (WHERE x.status = 'bounced')::int AS bounced, count(*) FILTER (WHERE x.status = 'complained')::int AS complained,
              count(*) FILTER (WHERE x.status IN ('failed', 'expired'))::int AS failed
         FROM messages x WHERE ${where} GROUP BY 1 ORDER BY 1`, [...p, q.tz])).rows;
    const byDomain = (await this.db.query(
      `SELECT split_part(x.to_email::text, '@', 2) AS domain, count(*)::int AS made,
              count(*) FILTER (WHERE x.status IN ('accepted', 'bounced', 'complained'))::int AS handed_over,
              count(*) FILTER (WHERE x.status = 'bounced')::int AS bounced, count(*) FILTER (WHERE x.status = 'complained')::int AS complained,
              count(*) FILTER (WHERE x.status IN ('queued', 'sending', 'deferred'))::int AS waiting
         FROM messages x WHERE ${where} GROUP BY 1 ORDER BY 2 DESC LIMIT 15`, p)).rows;
    const reasons = (await this.db.query(
      `SELECT coalesce(substring(x.relay_response from '\\m[45]\\.[0-9]{1,3}\\.[0-9]{1,3}\\M'), 'other') AS code, count(*)::int AS n,
              (array_agg(left(x.relay_response, 200) ORDER BY x.created_at DESC))[1] AS example
         FROM messages x WHERE ${where} AND x.status IN ('bounced', 'failed') AND x.relay_response IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, p)).rows;
    const sources = (await this.db.query(
      `SELECT CASE WHEN x.campaign_id IS NOT NULL THEN 'campaigns' WHEN x.automation_id IS NOT NULL THEN 'automation' WHEN x.shared_inbox_id IS NOT NULL THEN 'shared_inbox' ELSE 'transactional' END AS source, count(*)::int AS n
         FROM messages x WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`, p)).rows;
    const suppressions = Object.fromEntries((await this.db.query("SELECT reason, count(*)::int AS n FROM suppressions WHERE org_id = $1 GROUP BY reason", [orgId])).rows.map((r) => [r.reason, r.n]));

    const warnings: { level: "warn" | "danger"; message: string }[] = [];
    const pct = (v: number) => `${(v * 100).toFixed(2)}%`;
    if (handedOver >= 100 && rates.complaint !== null) {
      if (rates.complaint >= 0.003) warnings.push({ level: "danger", message: `Spam complaints are ${pct(rates.complaint)}. Gmail and Yahoo start rejecting bulk mail at 0.3%. Stop sending to people who didn't ask for it, and make unsubscribing easy.` });
      else if (rates.complaint >= 0.001) warnings.push({ level: "warn", message: `Spam complaints are ${pct(rates.complaint)}. Keep them under 0.1%.` });
    }
    if (handedOver >= 100 && rates.bounce !== null) {
      if (rates.bounce >= 0.05) warnings.push({ level: "danger", message: `${pct(rates.bounce)} of emails bounced or failed. Lists this out of date harm your reputation; clean them before the next send.` });
      else if (rates.bounce >= 0.02) warnings.push({ level: "warn", message: `${pct(rates.bounce)} of emails bounced or failed. Aim for under 2%.` });
    }
    if (totals.waiting > 0 && totals.waiting >= totals.made * 0.5 && totals.made >= 20) warnings.push({ level: "warn", message: `${totals.waiting} emails are still waiting. Check the relay is reachable and that senders aren't paused or at their limits.` });
    return { days: q.days, maxDays: limit, tz: q.tz, totals, handedOver, rates, daily, byDomain, reasons, sources, suppressions, warnings, enoughData: handedOver >= 100 };
  }
}

const tz = z.string().max(64).refine((v) => { try { new Intl.DateTimeFormat("en", { timeZone: v }); return true; } catch { return false; } }, "Unknown time zone.").default("UTC");
const ReportQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30), moduleId: z.uuid().optional(), tz });

@Controller("orgs/:orgId/reports")
export class ReportsController {
  constructor(private reports: DeliveryReportService) {}
  @Get("delivery") delivery(@CurrentUser() u: AuthUser, @Param("orgId", new ParseUUIDPipe()) o: string, @Query(new Zod(ReportQuery)) q: z.infer<typeof ReportQuery>) { return this.reports.report(u, o, q); }
}
