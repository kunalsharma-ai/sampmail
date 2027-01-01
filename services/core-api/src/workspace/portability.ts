import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { Db } from "../db/db.service.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { DomainsService } from "../domains/domains.service.js";
import { DesignDoc } from "../designs/designs.js";
import type { Permission } from "../orgs/access.service.js";
import { WebmailService } from "../webmail/webmail.js";

export const EXPORT_FORMAT = "sampmail-export/1";
/** Never exported: sign-in material and one-time tokens, which mean nothing outside this server and would be dangerous in a file. */
const SKIP_TABLES = new Set(["sessions", "webmail_sessions", "webauthn_challenges", "sso_handoffs", "sso_logins", "saml_requests", "saml_seen_assertions", "password_resets", "kb_chunks", "conversation_attachments", "org_exports", "schema_migrations"]);
/** Columns that hold secrets, password hashes or keys, plus large copies of message bodies. */
const SKIP_COLUMN = /(_enc$|_hash$|^password|^recovery_|secret|^totp|private|token|^key$|^embedding$|^html$|^text_body$|^raw$|^source$|^content$)/;
/** History tables: the newest rows only, so an export stays a file a person can download. */
const CAPPED = new Set(["messages", "message_events", "automation_runs", "automation_events", "ai_requests", "audit_events", "webhook_deliveries", "delivery_actions", "conversation_messages", "ai_employee_jobs", "server_runs"]);
const CAP = 20_000;
/** Tables that belong to an organisation through a parent table. */
const CHILDREN: Record<string, { parent: string; key: string }> = {
  list_members: { parent: "contact_lists", key: "list_id" },
  design_template_versions: { parent: "design_templates", key: "template_id" },
  server_runs: { parent: "mail_servers", key: "server_id" },
  message_events: { parent: "messages", key: "message_id" },
};

/**
 * The portability centre: a complete, machine-readable copy of an organisation's data (settings, people, domains,
 * mailboxes, lists with consent records, templates, campaigns, automations, recent history), and a mailbox's mail
 * as standard mbox files that any mail program can import.
 */
@Injectable()
export class PortabilityService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private wm: WebmailService, private domains: DomainsService) {}

  private async may(user: AuthUser, orgId: string, p: Permission) {
    try { await this.access.require(user, orgId, p); return true; } catch { return false; }
  }

  /**
   * Moving in: reads a SampMail export file (from this server or another SampMail) and brings across what can move
   * safely: domains (added unverified, with new DKIM keys, since keys are never exported), contacts with their list
   * memberships and consent records, the suppression list, and Template Studio designs. Nothing is overwritten:
   * existing contacts keep their details, existing designs keep theirs and imported ones get "(imported)".
   * With dryRun it only counts, so a person can see what would happen first.
   */
  async importOrg(user: AuthUser, orgId: string, doc: unknown, dryRun: boolean, ip: string | null) {
    await this.access.require(user, orgId, CAN.exportData);
    const d = doc as { format?: string; organisation?: { name?: string }; tables?: Record<string, { rows?: Record<string, unknown>[] }> };
    if (!d || typeof d !== "object" || d.format !== EXPORT_FORMAT || typeof d.tables !== "object" || !d.tables)
      throw new BadRequestException({ error: "not_an_export", message: "This isn't a SampMail export file. Download one from another organisation's Portability centre and choose it here." });
    const rows = (t: string) => (Array.isArray(d.tables![t]?.rows) ? d.tables![t].rows! : []).filter((r) => r && typeof r === "object");
    const str = (v: unknown, max = 500) => (typeof v === "string" ? v.slice(0, max) : "");
    const from = str(d.organisation?.name, 120) || "another organisation";
    const result: Record<string, { found: number; added: number; skipped: number; note?: string }> = {};
    const allowed = {
      domains: await this.may(user, orgId, CAN.manageDomains),
      lists: await this.may(user, orgId, CAN.manageCampaigns),
      designs: await this.may(user, orgId, CAN.manageTemplates),
    };

    // Domains
    const doms = [...new Set(rows("domains").map((r) => str(r.name, 253).toLowerCase()).filter((n) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(n)))];
    result.domains = { found: doms.length, added: 0, skipped: 0 };
    if (!allowed.domains) result.domains.note = "Your role can't add domains.";
    else for (const n of doms) {
      const mine = await this.db.one("SELECT 1 FROM domains WHERE name = $1 AND org_id = $2", [n, orgId]);
      if (mine) { result.domains.skipped++; continue; }
      if (dryRun) { const taken = await this.db.one("SELECT 1 FROM domains WHERE name = $1", [n]); taken ? result.domains.skipped++ : result.domains.added++; continue; }
      try { await this.domains.add(user, orgId, n, ip); result.domains.added++; } catch { result.domains.skipped++; }
    }
    if (result.domains.skipped && allowed.domains) result.domains.note = "Domains already connected here or to another organisation are left alone. A domain connected elsewhere has to be removed there first.";

    // Contacts, lists and consent
    const contacts = new Map<string, { email: string; name: string; attributes: unknown; timezone: string | null }>();
    for (const r of rows("contacts")) { const e = str(r.email, 320).toLowerCase(); if (/^[^@\s]+@[^@\s]+$/.test(e)) contacts.set(str(r.id, 64), { email: e, name: str(r.name, 200), attributes: r.attributes && typeof r.attributes === "object" ? r.attributes : {}, timezone: str(r.timezone, 64) || null }); }
    const lists = rows("contact_lists").map((r) => ({ id: str(r.id, 64), name: str(r.name, 200) })).filter((l) => l.name);
    const members = rows("list_members").map((r) => ({ list: str(r.list_id, 64), contact: str(r.contact_id, 64), status: r.status === "unsubscribed" ? "unsubscribed" : "subscribed", source: str(r.source, 300), added: str(r.added_at, 40), unsub: str(r.unsubscribed_at, 40) }));
    const supp = rows("suppressions").map((r) => ({ email: str(r.email, 320).toLowerCase(), reason: ["hard_bounce", "complaint", "unsubscribe", "manual"].includes(r.reason as string) ? (r.reason as string) : "manual" })).filter((s) => s.email.includes("@"));
    result.contacts = { found: contacts.size, added: 0, skipped: 0 };
    result.lists = { found: lists.length, added: 0, skipped: 0 };
    result.memberships = { found: members.length, added: 0, skipped: 0 };
    result.suppressions = { found: supp.length, added: 0, skipped: 0 };
    if (!allowed.lists) for (const k of ["contacts", "lists", "memberships", "suppressions"]) result[k].note = "Your role can't manage contact lists.";
    else await this.db.tx(async (c) => {
      const cid = new Map<string, string>();
      for (const [old, p] of contacts) {
        const r = await c.query(`INSERT INTO contacts (org_id, email, name, attributes, timezone) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, email) DO NOTHING RETURNING id`, [orgId, p.email, p.name, JSON.stringify(p.attributes), p.timezone]);
        if (r.rows[0]) { result.contacts.added++; cid.set(old, r.rows[0].id); }
        else { result.contacts.skipped++; cid.set(old, (await c.query("SELECT id FROM contacts WHERE org_id = $1 AND email = $2", [orgId, p.email])).rows[0].id); }
      }
      const lid = new Map<string, string>();
      for (const l of lists) {
        const r = await c.query("INSERT INTO contact_lists (org_id, name) VALUES ($1, $2) ON CONFLICT (org_id, name) DO NOTHING RETURNING id", [orgId, l.name]);
        if (r.rows[0]) result.lists.added++; else result.lists.skipped++;
        lid.set(l.id, r.rows[0]?.id ?? (await c.query("SELECT id FROM contact_lists WHERE org_id = $1 AND name = $2", [orgId, l.name])).rows[0].id);
      }
      for (const m of members) {
        const l = lid.get(m.list), ct = cid.get(m.contact);
        if (!l || !ct) { result.memberships.skipped++; continue; }
        // Consent travels with the person: where they came from originally, and that they were moved here.
        const source = `${m.source || "unknown source"} (moved from ${from})`.slice(0, 500);
        const r = await c.query(
          `INSERT INTO list_members (list_id, contact_id, status, source, added_at, unsubscribed_at) VALUES ($1, $2, $3, $4, coalesce($5::timestamptz, now()), $6::timestamptz)
           ON CONFLICT (list_id, contact_id) DO NOTHING RETURNING 1`, [l, ct, m.status, source, m.added || null, m.status === "unsubscribed" ? m.unsub || new Date().toISOString() : null]);
        r.rowCount ? result.memberships.added++ : result.memberships.skipped++;
      }
      for (const s2 of supp) {
        const r = await c.query("INSERT INTO suppressions (org_id, email, reason) VALUES ($1, $2, $3) ON CONFLICT (org_id, email) DO NOTHING RETURNING 1", [orgId, s2.email, s2.reason]);
        r.rowCount ? result.suppressions.added++ : result.suppressions.skipped++;
      }
      if (dryRun) throw new DryRun();
    }).catch((e) => { if (!(e instanceof DryRun)) throw e; });

    // Template Studio designs
    // Only designs the Template Studio itself would accept: a file can't slip in anything else.
    const designs = rows("design_templates").filter((r) => str(r.name) && DesignDoc.safeParse(r.doc).success && ["marketing", "transactional"].includes(r.kind as string));
    result.designs = { found: designs.length, added: 0, skipped: 0 };
    if (!allowed.designs) result.designs.note = "Your role can't manage templates.";
    else if (dryRun) result.designs.added = designs.length;
    else for (const r of designs) {
      const base = str(r.name, 180);
      const taken = await this.db.one("SELECT 1 FROM design_templates WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, base]);
      let name = taken ? `${base} (imported)` : base;
      for (let i = 2; await this.db.one("SELECT 1 FROM design_templates WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, name]); i++) name = `${base} (imported ${i})`;
      const ins = await this.db.one(
        `INSERT INTO design_templates (org_id, name, kind, doc, sample, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
        [orgId, name, r.kind, JSON.stringify(r.doc), JSON.stringify(r.sample && typeof r.sample === "object" ? r.sample : {}), user.id]);
      await this.db.query("INSERT INTO design_template_versions (template_id, version, name, kind, doc, sample, note, created_by) VALUES ($1, 1, $2, $3, $4, $5, $6, $7)",
        [ins!.id, name, r.kind, JSON.stringify(r.doc), JSON.stringify(r.sample && typeof r.sample === "object" ? r.sample : {}), `Moved from ${from}`, user.id]);
      result.designs.added++;
    }

    if (!dryRun) await this.audit.record({ orgId, actorId: user.id, action: "data.imported", detail: { from, ...Object.fromEntries(Object.entries(result).map(([k, v]) => [k, v.added])) }, ip });
    return {
      dryRun, from, result,
      stillToDo: [
        "Mailboxes and their mail: create the accounts here, then use Email Accounts → Import (IMAP) or My Email → Mail settings → Backup (mbox).",
        "Team members: invite them from Team; passwords and two-step settings never travel in a file.",
        "Sending modules, API keys, campaigns and automations: they hold keys and live sending state, so set them up again here.",
      ],
    };
  }

  private async tables() {
    const r = await this.db.query(
      `SELECT c.table_name, array_agg(c.column_name::text ORDER BY c.ordinal_position) AS cols
         FROM information_schema.columns c JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' GROUP BY c.table_name ORDER BY c.table_name`);
    return r.rows as { table_name: string; cols: string[] }[];
  }

  async history(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.exportData);
    return (await this.db.query(
      `SELECT e.id, e.created_at, e.tables, e.rows, e.bytes, coalesce(u.name, u.email) AS by FROM org_exports e LEFT JOIN users u ON u.id = e.created_by
        WHERE e.org_id = $1 ORDER BY e.created_at DESC LIMIT 20`, [orgId])).rows.map((r) => ({ id: r.id, at: r.created_at, tables: r.tables, rows: r.rows, bytes: Number(r.bytes), by: r.by }));
  }

  async exportOrg(user: AuthUser, orgId: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.exportData);
    const org = await this.db.one("SELECT id, name, slug, created_at FROM organisations WHERE id = $1", [orgId]);
    if (!org) throw new NotFoundException({ error: "not_found", message: "Organisation not found." });
    const out: Record<string, { rows: unknown[]; truncated: boolean; columnsLeftOut: string[] }> = {};
    let rows = 0;
    for (const t of await this.tables()) {
      const name = t.table_name;
      if (SKIP_TABLES.has(name) || name === "organisations") continue;
      const child = CHILDREN[name];
      if (!t.cols.includes("org_id") && !child) continue;
      // Users are exported only as the organisation's members, below.
      if (name === "users") continue;
      const keep = t.cols.filter((c) => !SKIP_COLUMN.test(c));
      const left = t.cols.filter((c) => SKIP_COLUMN.test(c));
      const order = t.cols.includes("created_at") ? "created_at" : t.cols.includes("at") ? "at" : t.cols.includes("started_at") ? "started_at" : null;
      const cap = CAPPED.has(name);
      const cols = keep.map((c) => `x."${c}"`).join(", ");
      const where = child ? `x."${child.key}" IN (SELECT id FROM "${child.parent}" WHERE org_id = $1)` : "x.org_id = $1";
      const sql = `SELECT ${cols} FROM "${name}" x WHERE ${where}${order ? ` ORDER BY x."${order}" DESC` : ""}${cap ? ` LIMIT ${CAP + 1}` : ""}`;
      const r = (await this.db.query(sql, [orgId])).rows;
      if (!r.length) continue;
      const truncated = cap && r.length > CAP;
      out[name] = { rows: truncated ? r.slice(0, CAP) : r, truncated, columnsLeftOut: left };
      rows += out[name].rows.length;
    }
    const members = (await this.db.query(
      `SELECT u.email, u.name, m.role, m.created_at AS joined_at, u.totp_enabled AS two_step FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY u.email`, [orgId])).rows;
    const doc = {
      format: EXPORT_FORMAT, exportedAt: new Date().toISOString(), exportedBy: user.email,
      notes: [
        "Mail itself is not in this file: download each mailbox's folders as mbox files from My Email, or copy them with any IMAP program.",
        "Secrets (password hashes, keys, tokens) are never exported. History tables hold their newest 20,000 rows.",
      ],
      organisation: org, members, tables: out,
    };
    const body = JSON.stringify(doc);
    await this.db.query("INSERT INTO org_exports (org_id, created_by, tables, rows, bytes) VALUES ($1, $2, $3, $4, $5)", [orgId, user.id, Object.keys(out).length, rows, Buffer.byteLength(body)]);
    await this.audit.record({ orgId, actorId: user.id, action: "data.exported", detail: { tables: Object.keys(out).length, rows }, ip });
    return { body, slug: org.slug as string };
  }

  // ---- mailbox backup: mbox out and in

  async mboxOut(sessionHeader: string | undefined, folder: string, res: Response) {
    const ctx = await this.wm.session(sessionHeader);
    await this.wm.withImap(ctx, async (c) => {
      const lock = await c.getMailboxLock(folder).catch(() => { throw new NotFoundException({ error: "no_folder", message: `There's no folder called “${folder}”.` }); });
      try {
        res.setHeader("content-type", "application/mbox");
        res.setHeader("content-disposition", `attachment; filename="${(ctx.address + "-" + folder).replace(/[^A-Za-z0-9@._-]+/g, "_")}.mbox"`);
        const exists = (c.mailbox as { exists: number }).exists;
        if (exists) for await (const m of c.fetch("1:*", { source: true, envelope: true, internalDate: true })) {
          if (!m.source) continue;
          const from = (m.envelope?.from?.[0]?.address ?? "MAILER-DAEMON").replace(/\s/g, "");
          const when = new Date(m.internalDate ?? Date.now());
          // mboxrd: "From " lines in the body get one more ">" so the file splits back into the same messages.
          const text = m.source.toString("latin1").replace(/\r\n/g, "\n").replace(/^(>*From )/gm, ">$1");
          res.write(Buffer.from(`From ${from} ${when.toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+) GMT$/, "$1 $3 $2 $5 $4")}\n${text}${text.endsWith("\n") ? "" : "\n"}\n`, "latin1"));
        }
      } finally { lock.release(); }
    });
    res.end();
  }

  async mboxIn(sessionHeader: string | undefined, folder: string, body: Buffer) {
    const ctx = await this.wm.session(sessionHeader);
    const messages = splitMbox(body);
    let added = 0;
    await this.wm.withImap(ctx, async (c) => {
      const list = await c.list();
      if (!list.some((f) => f.path === folder)) await c.mailboxCreate(folder);
      for (const m of messages) { await c.append(folder, m.raw, ["\\Seen"], m.date ?? undefined); added++; }
    });
    return { folder, added };
  }
}

class DryRun extends Error {}

/** Splits an mbox file (mboxrd or mboxo) back into messages, undoing the ">From " quoting. */
export function splitMbox(buf: Buffer): { raw: Buffer; date: Date | null }[] {
  const text = buf.toString("latin1").replace(/\r\n/g, "\n");
  const out: { raw: Buffer; date: Date | null }[] = [];
  const parts = text.split(/^From (?=\S+ \w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}\s*$)/m);
  for (const p of parts) {
    if (!p.trim()) continue;
    const nl = p.indexOf("\n");
    const head = p.slice(0, nl);
    const date = /\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}/.exec(head);
    const msg = p.slice(nl + 1).replace(/\n$/, "").replace(/^>(>*From )/gm, "$1");
    if (!msg.trim()) continue;
    out.push({ raw: Buffer.from(msg.replace(/\n/g, "\r\n"), "latin1"), date: date ? new Date(`${date[0]} UTC`) : null });
  }
  return out;
}

@Controller()
export class PortabilityController {
  constructor(private p: PortabilityService) {}
  @Get("orgs/:orgId/export/history") history(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string) { return this.p.history(u, o); }
  @Post("orgs/:orgId/export") @HttpCode(200)
  async export(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Req() r: Request, @Res() res: Response) {
    const out = await this.p.exportOrg(u, o, clientIp(r));
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("content-disposition", `attachment; filename="sampmail-${out.slug}-${new Date().toISOString().slice(0, 10)}.json"`);
    res.send(out.body);
  }
  @Post("orgs/:orgId/import") @HttpCode(200)
  import(@CurrentUser() u: AuthUser, @Param("orgId", ParseUUIDPipe) o: string, @Query("dryRun") dry: string | undefined, @Body() body: unknown, @Req() r: Request) {
    return this.p.importOrg(u, o, body, dry === "1" || dry === "true", clientIp(r));
  }
  @Public() @Get("webmail/export") async mbox(@Headers("x-webmail-session") h: string | undefined, @Query("folder") folder: string, @Res() res: Response) {
    if (!folder) throw new NotFoundException({ error: "no_folder", message: "Choose a folder." });
    await this.p.mboxOut(h, folder.slice(0, 500), res);
  }
  @Public() @Post("webmail/import-mbox") @HttpCode(201) async mboxIn(@Headers("x-webmail-session") h: string | undefined, @Query("folder") folder: string, @Body() body: Buffer) {
    const f = (folder || "Restored").trim().slice(0, 200);
    if (!Buffer.isBuffer(body) || !body.length) throw new BadRequestException({ error: "empty", message: "Choose an mbox file." });
    return this.p.mboxIn(h, f, body);
  }
}
