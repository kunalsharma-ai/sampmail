import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Headers, HttpCode, HttpException, HttpStatus, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UnauthorizedException } from "@nestjs/common";
import type { Request, Response } from "express";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { simpleParser, type AddressObject } from "mailparser";
import { convert as htmlToText } from "html-to-text";
import type pg from "pg";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { PlanService } from "../billing/plans.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN, rolesWith, type Permission } from "../orgs/access.service.js";
import { CONFIG, type Config } from "../config.js";
import { clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { sha256 } from "../crypto/tokens.js";
import { cleanSubject } from "../mailer/render.js";

/**
 * Shared inboxes: mail for support@-style addresses arrives from Postfix, is threaded into conversations, and the team
 * assigns, notes and replies in SampMail. Replies are ordinary messages for the delivery worker, sent as the inbox.
 */

const RESERVED = new Set(["postmaster", "abuse", "mailer-daemon", "bounces"]);
const PAGE = 50;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const notFound = (what = "Conversation") => new NotFoundException({ error: "not_found", message: `${what} not found.` });
/** Message-ids as stored: without angle brackets, lower-cased domain part kept as sent. */
const ids = (v: string | string[] | undefined | null): string[] => (Array.isArray(v) ? v : v ? v.split(/\s+/) : []).map((x) => x.trim().replace(/^<|>$/g, "")).filter(Boolean);
const baseSubject = (s: string) => s.replace(/^(\s*(re|fw|fwd|aw|sv|antw)\s*(\[\d+\])?\s*:\s*)+/i, "").trim();
const firstAddress = (a: AddressObject | AddressObject[] | undefined) => (Array.isArray(a) ? a[0] : a)?.value?.[0];
const addressList = (a: AddressObject | AddressObject[] | undefined) => (Array.isArray(a) ? a : a ? [a] : []).flatMap((x) => x.value).map((v) => v.address).filter(Boolean).join(", ");

/** Plain text written in the app, as email HTML: paragraphs, line breaks, links left as text. */
export function textToHtml(text: string): string {
  return text.trim().split(/\n{2,}/).map((p) => `<p style="margin:0 0 12px">${esc(p).replace(/\n/g, "<br>")}</p>`).join("\n");
}

@Injectable()
export class InboxesService {
  constructor(private db: Db, private access: AccessService, private audit: AuditService, private plans: PlanService) {}

  private async inbox(user: AuthUser, orgId: string, id: string, roles: Permission = CAN.workInbox) {
    await this.access.require(user, orgId, roles);
    const i = await this.db.one("SELECT s.*, d.name AS domain, d.verified_at FROM shared_inboxes s JOIN domains d ON d.id = s.domain_id WHERE s.id = $1 AND s.org_id = $2", [id, orgId]);
    if (!i) throw notFound("Inbox");
    return i;
  }

  private async conversation(user: AuthUser, orgId: string, id: string) {
    await this.access.require(user, orgId, CAN.workInbox);
    const c = await this.db.one(
      `SELECT c.*, s.address AS inbox_address, s.name AS inbox_name, u.name AS assignee_name
         FROM conversations c JOIN shared_inboxes s ON s.id = c.inbox_id LEFT JOIN users u ON u.id = c.assignee_id
        WHERE c.id = $1 AND c.org_id = $2`, [id, orgId]);
    if (!c) throw notFound();
    return c;
  }

  async all(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.workInbox);
    return (await this.db.query(
      `SELECT s.id, s.address, s.name, s.signature, s.hourly_limit, s.created_at, d.id AS domain_id, d.name AS domain, d.verified_at IS NOT NULL AS receiving,
              count(c.*) FILTER (WHERE c.status = 'open')::int AS open,
              count(c.*) FILTER (WHERE c.status = 'open' AND c.assignee_id IS NULL)::int AS unassigned,
              count(c.*) FILTER (WHERE c.status = 'open' AND c.assignee_id = $2)::int AS mine
         FROM shared_inboxes s JOIN domains d ON d.id = s.domain_id LEFT JOIN conversations c ON c.inbox_id = s.id
        WHERE s.org_id = $1 GROUP BY s.id, d.id ORDER BY s.address`, [orgId, user.id])).rows;
  }

  async create(user: AuthUser, orgId: string, b: { domainId: string; localPart: string; name: string }, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageInboxes);
    await this.plans.requireFeature(orgId, "sharedInboxes");
    const d = await this.db.one("SELECT id, name, verified_at FROM domains WHERE id = $1 AND org_id = $2", [b.domainId, orgId]);
    if (!d) throw new NotFoundException({ error: "not_found", message: "Domain not found in this organisation." });
    if (!d.verified_at) throw new BadRequestException({ error: "domain_not_verified", message: `Prove you own ${d.name} (Domains → Check DNS now) before adding addresses on it.` });
    if (RESERVED.has(b.localPart.toLowerCase())) throw new BadRequestException({ error: "reserved", message: `${b.localPart}@ is kept for the mail system.`, fields: [{ field: "localPart", problem: "This name is reserved." }] });
    const address = `${b.localPart}@${d.name}`.toLowerCase();
    const taken = await this.db.one("SELECT 'a mailbox' AS kind FROM mailboxes WHERE address = $1 UNION ALL SELECT 'an alias' FROM mail_aliases WHERE address = $1 UNION ALL SELECT 'a shared inbox' FROM shared_inboxes WHERE address = $1 LIMIT 1", [address]);
    if (taken) throw new ConflictException({ error: "address_taken", message: `${address} is already ${taken.kind}.`, fields: [{ field: "localPart", problem: "Already in use." }] });
    const row = (await this.db.query("INSERT INTO shared_inboxes (org_id, domain_id, local_part, address, name, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [orgId, d.id, b.localPart, address, b.name, user.id])).rows[0];
    await this.audit.record({ orgId, actorId: user.id, action: "inbox.created", target: address, ip });
    return (await this.all(user, orgId)).find((x) => x.id === row.id);
  }

  async update(user: AuthUser, orgId: string, id: string, b: { name?: string; signature?: string; hourlyLimit?: number }, ip: string | null) {
    const i = await this.inbox(user, orgId, id, CAN.manageInboxes);
    await this.db.query("UPDATE shared_inboxes SET name = coalesce($2, name), signature = coalesce($3, signature), hourly_limit = coalesce($4, hourly_limit) WHERE id = $1", [id, b.name ?? null, b.signature ?? null, b.hourlyLimit ?? null]);
    await this.audit.record({ orgId, actorId: user.id, action: "inbox.updated", target: i.address, detail: { fields: Object.keys(b) }, ip });
    return (await this.all(user, orgId)).find((x) => x.id === id);
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    const i = await this.inbox(user, orgId, id, CAN.manageInboxes);
    await this.db.query("DELETE FROM shared_inboxes WHERE id = $1", [id]);
    await this.audit.record({ orgId, actorId: user.id, action: "inbox.deleted", target: i.address, ip });
    return { deleted: true };
  }

  async conversations(user: AuthUser, orgId: string, inboxId: string, q: { status: string; assignee: string; q?: string; page: number }) {
    await this.inbox(user, orgId, inboxId);
    const p: unknown[] = [inboxId];
    const where = ["c.inbox_id = $1"];
    if (q.status !== "all") { p.push(q.status); where.push(`c.status = $${p.length}`); }
    if (q.assignee === "me") { p.push(user.id); where.push(`c.assignee_id = $${p.length}`); }
    if (q.assignee === "unassigned") where.push("c.assignee_id IS NULL");
    if (q.q) { p.push(`%${q.q.replace(/[\\%_]/g, (m) => "\\" + m)}%`); where.push(`(c.subject ILIKE $${p.length} OR c.customer_email ILIKE $${p.length} OR c.customer_name ILIKE $${p.length})`); }
    p.push(PAGE + 1, (q.page - 1) * PAGE);
    const rows = (await this.db.query(
      `SELECT c.id, c.subject, c.customer_email, c.customer_name, c.status, c.assignee_id, u.name AS assignee_name, c.tags, c.last_message_at, c.created_at,
              lm.kind AS last_kind, left(regexp_replace(lm.text_body, '\\s+', ' ', 'g'), 160) AS snippet,
              (SELECT count(*)::int FROM conversation_messages x WHERE x.conversation_id = c.id AND x.kind <> 'note') AS messages
         FROM conversations c LEFT JOIN users u ON u.id = c.assignee_id
         LEFT JOIN LATERAL (SELECT kind, text_body FROM conversation_messages x WHERE x.conversation_id = c.id AND x.kind <> 'note' ORDER BY x.created_at DESC LIMIT 1) lm ON true
        WHERE ${where.join(" AND ")} ORDER BY c.last_message_at DESC LIMIT $${p.length - 1} OFFSET $${p.length}`, p)).rows;
    return { conversations: rows.slice(0, PAGE), more: rows.length > PAGE };
  }

  async one(user: AuthUser, orgId: string, id: string) {
    const c = await this.conversation(user, orgId, id);
    const messages = (await this.db.query(
      `SELECT x.id, x.kind, x.from_email, x.from_name, x.to_email, x.cc, x.subject, x.text_body, x.html, x.auto_submitted, x.spam_flag, x.created_at,
              coalesce(u.name, e.name) AS author_name, x.ai_employee_id, m.status AS delivery_status, m.relay_response AS delivery_detail,
              coalesce((SELECT json_agg(json_build_object('id', a.id, 'filename', a.filename, 'contentType', a.content_type, 'size', a.size) ORDER BY a.filename)
                          FROM conversation_attachments a WHERE a.conversation_message_id = x.id), '[]') AS attachments
         FROM conversation_messages x LEFT JOIN users u ON u.id = x.author_id LEFT JOIN ai_employees e ON e.id = x.ai_employee_id LEFT JOIN messages m ON m.id = x.message_id
        WHERE x.conversation_id = $1 ORDER BY x.created_at, x.id`, [id])).rows;
    const team = (await this.db.query(
      `SELECT u.id, u.name FROM memberships ms JOIN users u ON u.id = ms.user_id WHERE ms.org_id = $1
          AND (ms.role = ANY($2) OR EXISTS (SELECT 1 FROM org_roles r WHERE r.id = ms.custom_role_id AND $3 = ANY(r.permissions))) ORDER BY u.name`, [orgId, rolesWith(CAN.workInbox), CAN.workInbox])).rows;
    const history = (await this.db.query(
      "SELECT id, subject, status, last_message_at FROM conversations WHERE inbox_id = $1 AND customer_email = $2 AND id <> $3 ORDER BY last_message_at DESC LIMIT 10", [c.inbox_id, c.customer_email, id])).rows;
    return { ...c, messages, team, history };
  }

  async patch(user: AuthUser, orgId: string, id: string, b: { status?: string; assigneeId?: string | null; tags?: string[] }, ip: string | null) {
    const c = await this.conversation(user, orgId, id);
    if (b.assigneeId) {
      const ok = await this.db.one("SELECT 1 FROM memberships ms WHERE org_id = $1 AND user_id = $2 AND (role = ANY($3) OR EXISTS (SELECT 1 FROM org_roles r WHERE r.id = ms.custom_role_id AND $4 = ANY(r.permissions)))", [orgId, b.assigneeId, rolesWith(CAN.workInbox), CAN.workInbox]);
      if (!ok) throw new BadRequestException({ error: "invalid_request", message: "That person can't work in shared inboxes.", fields: [{ field: "assigneeId", problem: "Choose someone on the team." }] });
    }
    await this.db.query(
      `UPDATE conversations SET status = coalesce($2, status), assignee_id = CASE WHEN $3 THEN $4::uuid ELSE assignee_id END, tags = coalesce($5, tags) WHERE id = $1`,
      [id, b.status ?? null, b.assigneeId !== undefined, b.assigneeId ?? null, b.tags ? [...new Set(b.tags)] : null]);
    if (b.status === "spam" && b.status !== c.status) await this.audit.record({ orgId, actorId: user.id, action: "conversation.spam", target: c.customer_email, ip });
    return this.one(user, orgId, id);
  }

  async note(user: AuthUser, orgId: string, id: string, text: string) {
    await this.conversation(user, orgId, id);
    await this.db.query("INSERT INTO conversation_messages (conversation_id, kind, author_id, text_body) VALUES ($1, 'note', $2, $3)", [id, user.id, text.trim()]);
    return this.one(user, orgId, id);
  }

  /** Queues an email from the inbox and records it in the conversation. Shared by replies and new conversations. */
  private async send(c: pg.PoolClient, inbox: Record<string, any>, user: { id: string | null; aiEmployeeId?: string | null }, conv: { id: string; customer_email: string; subject: string }, b: { text: string; cc: string[] }, thread: { inReplyTo?: string; refs: string[]; quote?: { who: string; at: Date; text: string } }) {
    await this.plans.requireFeature(inbox.org_id, "sharedInboxes", c);
    const limitHit = (await c.query("SELECT count(*)::int AS n FROM messages WHERE shared_inbox_id = $1 AND created_at > now() - interval '1 hour'", [inbox.id])).rows[0].n >= inbox.hourly_limit;
    if (limitHit) throw new HttpException({ error: "limit_reached", message: `${inbox.address} has sent its ${inbox.hourly_limit} emails for this hour. Try again shortly, or ask an admin to raise the limit.` }, HttpStatus.TOO_MANY_REQUESTS);
    const bounced = (await c.query("SELECT 1 FROM suppressions WHERE org_id = $1 AND email = $2 AND reason = 'hard_bounce'", [inbox.org_id, conv.customer_email])).rows[0];
    if (bounced) throw new ConflictException({ error: "suppressed", message: `${conv.customer_email} bounced before as an address that doesn't exist. Remove it from the suppression list if that's wrong.` });

    const id = randomUUID();
    const headerId = `${id}@${inbox.domain}`;
    const body = b.text.trim() + (inbox.signature ? `\n\n${inbox.signature.trim()}` : "");
    const quoteText = thread.quote ? `\n\nOn ${thread.quote.at.toUTCString()}, ${thread.quote.who} wrote:\n${thread.quote.text.trim().split("\n").slice(0, 200).map((l) => `> ${l}`).join("\n")}` : "";
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937">${textToHtml(body)}${thread.quote
      ? `<div style="color:#6b7280;margin-top:16px">On ${esc(thread.quote.at.toUTCString())}, ${esc(thread.quote.who)} wrote:</div><blockquote style="margin:4px 0 0;padding-left:12px;border-left:3px solid #d1d5db;color:#4b5563">${textToHtml(thread.quote.text.slice(0, 20_000))}</blockquote>` : ""}</div>`;
    const subject = cleanSubject(/^re:/i.test(conv.subject) || !thread.inReplyTo ? conv.subject : `Re: ${conv.subject}`);
    const refs = [...thread.refs, ...(thread.inReplyTo ? [thread.inReplyTo] : [])].filter((v, i, a) => a.indexOf(v) === i).slice(-10);
    await c.query(
      `INSERT INTO messages (id, org_id, module_id, shared_inbox_id, template_slug, to_email, subject, html, text_body, idempotency_key, status, thread_headers)
       VALUES ($1::uuid, $2, NULL, $3, '(shared inbox)', $4, $5, $6, $7, $1::text, 'queued', $8)`,
      [id, inbox.org_id, inbox.id, conv.customer_email, subject, html, body + quoteText, { messageId: headerId, inReplyTo: thread.inReplyTo ?? null, references: refs, cc: b.cc }]);
    await c.query(
      `INSERT INTO conversation_messages (conversation_id, kind, author_id, from_email, from_name, to_email, cc, subject, text_body, header_message_id, in_reply_to, refs, message_id, ai_employee_id)
       VALUES ($1, 'reply', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [conv.id, user.id, inbox.address, inbox.name, conv.customer_email, b.cc.join(", "), subject, body, headerId, thread.inReplyTo ?? null, refs.join(" "), id, user.aiEmployeeId ?? null]);
  }

  async reply(user: AuthUser, orgId: string, id: string, b: { text: string; cc: string[]; then: "pending" | "closed" | "open" }) {
    const conv = await this.conversation(user, orgId, id);
    const inbox = await this.inbox(user, orgId, conv.inbox_id);
    await this.replyCore(inbox, conv, { id: user.id }, b);
    return this.one(user, orgId, id);
  }

  /** An AI employee answering on its own (auto mode). The reply is marked as theirs in the conversation. */
  async replyAsAssistant(orgId: string, id: string, employee: { id: string }, text: string) {
    const conv = await this.db.one("SELECT * FROM conversations WHERE id = $1 AND org_id = $2", [id, orgId]);
    if (!conv) throw notFound();
    const inbox = await this.db.one("SELECT s.*, d.name AS domain, d.verified_at FROM shared_inboxes s JOIN domains d ON d.id = s.domain_id WHERE s.id = $1", [conv.inbox_id]);
    await this.replyCore(inbox, conv, { id: null, aiEmployeeId: employee.id }, { text, cc: [], then: "pending" });
  }

  private async replyCore(inbox: Record<string, any>, conv: Record<string, any>, author: { id: string | null; aiEmployeeId?: string }, b: { text: string; cc: string[]; then: "pending" | "closed" | "open" }) {
    const id = conv.id as string;
    if (conv.status === "spam") throw new ConflictException({ error: "spam", message: "This conversation is marked as spam. Move it back to Open before replying." });
    if (!inbox.verified_at) throw new BadRequestException({ error: "domain_not_verified", message: `${inbox.domain} isn't verified, so replies can't be signed. Check its DNS in Domains.` });
    await this.db.tx(async (c) => {
      await c.query("SELECT 1 FROM shared_inboxes WHERE id = $1 FOR UPDATE", [inbox.id]);
      const last = (await c.query(
        "SELECT from_name, from_email, text_body, header_message_id, refs, created_at FROM conversation_messages WHERE conversation_id = $1 AND kind <> 'note' AND header_message_id IS NOT NULL ORDER BY created_at DESC LIMIT 1", [id])).rows[0];
      const lastIn = (await c.query("SELECT from_name, from_email, text_body, created_at FROM conversation_messages WHERE conversation_id = $1 AND kind = 'inbound' ORDER BY created_at DESC LIMIT 1", [id])).rows[0];
      await this.send(c, inbox, author, conv as { id: string; customer_email: string; subject: string }, b, {
        inReplyTo: last?.header_message_id, refs: ids(last?.refs),
        quote: lastIn ? { who: lastIn.from_name ? `${lastIn.from_name} <${lastIn.from_email}>` : lastIn.from_email, at: lastIn.created_at, text: lastIn.text_body } : undefined,
      });
      await c.query("UPDATE conversations SET status = $2, assignee_id = coalesce(assignee_id, $3), last_message_at = now() WHERE id = $1", [id, b.then, author.id]);
    });
  }

  async start(user: AuthUser, orgId: string, inboxId: string, b: { to: string; name: string; subject: string; text: string; cc: string[] }) {
    const inbox = await this.inbox(user, orgId, inboxId);
    if (!inbox.verified_at) throw new BadRequestException({ error: "domain_not_verified", message: `${inbox.domain} isn't verified, so emails can't be signed.` });
    const convId = await this.db.tx(async (c) => {
      await c.query("SELECT 1 FROM shared_inboxes WHERE id = $1 FOR UPDATE", [inbox.id]);
      const conv = (await c.query("INSERT INTO conversations (org_id, inbox_id, subject, customer_email, customer_name, status, assignee_id) VALUES ($1,$2,$3,$4,$5,'pending',$6) RETURNING id, customer_email, subject",
        [orgId, inbox.id, cleanSubject(b.subject), b.to, b.name, user.id])).rows[0];
      await this.send(c, inbox, user, conv, b, { refs: [] });
      return conv.id as string;
    });
    return this.one(user, orgId, convId);
  }

  async attachment(user: AuthUser, orgId: string, convId: string, attId: string) {
    await this.conversation(user, orgId, convId);
    const a = await this.db.one(
      "SELECT a.filename, a.data FROM conversation_attachments a JOIN conversation_messages x ON x.id = a.conversation_message_id WHERE a.id = $1 AND x.conversation_id = $2", [attId, convId]);
    if (!a) throw notFound("Attachment");
    return a as { filename: string; data: Buffer };
  }
}

/** Mail from Postfix for a shared inbox address: threads it into a conversation. */
@Injectable()
export class SharedInboundService {
  constructor(private db: Db) {}

  async receive(raw: Buffer, rcpt: string) {
    const inbox = await this.db.one("SELECT s.id, s.org_id, s.address FROM shared_inboxes s JOIN domains d ON d.id = s.domain_id WHERE s.address = $1 AND d.verified_at IS NOT NULL", [rcpt.toLowerCase()]);
    // 4xx-style answer: Postfix keeps the mail and retries, rather than bouncing it, if an inbox was just removed by mistake.
    if (!inbox) throw new NotFoundException({ error: "unknown_inbox", message: `No shared inbox receives for ${rcpt}.` });
    const p = await simpleParser(raw, { skipImageLinks: true });
    const headerId = ids(p.messageId)[0] ?? `sampmail-${randomUUID()}@missing-id`;
    const dup = await this.db.one(
      "SELECT x.conversation_id FROM conversation_messages x JOIN conversations c ON c.id = x.conversation_id WHERE c.inbox_id = $1 AND x.header_message_id = $2", [inbox.id, headerId]);
    if (dup) return { handled: true, duplicate: true, conversation: dup.conversation_id };

    const sender = firstAddress(p.replyTo) ?? firstAddress(p.from);
    const customer = (sender?.address ?? "").toLowerCase();
    if (!customer || !/^[^\s@]+@[^\s@]+$/.test(customer)) return { handled: false, reason: "No sender address" };
    if (customer === inbox.address) return { handled: false, reason: "Mail from the inbox to itself" };
    const subject = cleanSubject(p.subject ?? "").slice(0, 300) || "(no subject)";
    const autoSubmitted = !!p.headers.get("auto-submitted") && String(p.headers.get("auto-submitted")).toLowerCase() !== "no";
    const spam = /^\s*yes\b/i.test(String(p.headers.get("x-spam") ?? "")) || /^\s*yes\b/i.test(String(p.headers.get("x-spam-flag") ?? "")) || /^\s*yes,/i.test(String(p.headers.get("x-spam-status") ?? ""));
    const html = typeof p.html === "string" ? p.html.slice(0, 2_000_000) : null;
    const text = (p.text ?? (html ? htmlToText(html, { wordwrap: false }) : "")).slice(0, 500_000);
    const refs = ids(p.references as string | string[] | undefined);
    const inReplyTo = ids(p.inReplyTo)[0];
    let size = 0;
    const atts = p.attachments.filter((a) => (size += a.size) <= MAX_ATTACHMENT_BYTES);

    return this.db.tx(async (c) => {
      // Threading: a reply to one of our messages (or any message in a conversation), else the same person with the same subject recently.
      const known = [...(inReplyTo ? [inReplyTo] : []), ...refs].slice(-20);
      let conv = known.length ? (await c.query(
        `SELECT c.id, c.status FROM conversation_messages x JOIN conversations c ON c.id = x.conversation_id
          WHERE c.inbox_id = $1 AND x.header_message_id = ANY($2) ORDER BY x.created_at DESC LIMIT 1`, [inbox.id, known])).rows[0] : undefined;
      conv ??= (await c.query(
        `SELECT id, status FROM conversations WHERE inbox_id = $1 AND customer_email = $2 AND lower(regexp_replace(subject, '^((re|fw|fwd|aw|sv|antw)\\s*(\\[\\d+\\])?\\s*:\\s*)+', '', 'i')) = lower($3)
            AND last_message_at > now() - interval '30 days' AND status <> 'spam' ORDER BY last_message_at DESC LIMIT 1`, [inbox.id, customer, baseSubject(subject)])).rows[0];
      const status = spam ? "spam" : "open";
      if (conv) {
        // A new message reopens the conversation, unless it's an automatic reply (out of office) or it was spam.
        await c.query(`UPDATE conversations SET last_message_at = now(), status = CASE WHEN status = 'spam' OR $2 THEN status ELSE $3 END WHERE id = $1`, [conv.id, autoSubmitted, status]);
      } else {
        conv = (await c.query("INSERT INTO conversations (org_id, inbox_id, subject, customer_email, customer_name, status) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, status",
          [inbox.org_id, inbox.id, subject, customer, (sender?.name ?? "").slice(0, 200), status])).rows[0];
      }
      const from = firstAddress(p.from);
      const m = (await c.query(
        `INSERT INTO conversation_messages (conversation_id, kind, from_email, from_name, to_email, cc, subject, text_body, html, header_message_id, in_reply_to, refs, auto_submitted, spam_flag)
         VALUES ($1, 'inbound', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [conv!.id, (from?.address ?? customer).toLowerCase(), (from?.name ?? "").slice(0, 200), addressList(p.to).slice(0, 2000), addressList(p.cc).slice(0, 2000), subject, text, html, headerId, inReplyTo ?? null, refs.join(" ").slice(0, 8000), autoSubmitted, spam])).rows[0];
      // AI employees working this inbox pick up real customer mail (not spam, not out-of-office replies).
      if (!spam && !autoSubmitted) {
        await c.query(
          `INSERT INTO ai_employee_jobs (org_id, employee_id, conversation_id, inbound_message_id)
           SELECT e.org_id, e.id, $2, $3 FROM ai_employees e JOIN organisations o ON o.id = e.org_id
            WHERE e.org_id = $1 AND e.enabled AND o.ai_enabled AND $4 = ANY(e.inbox_ids) ON CONFLICT DO NOTHING`, [inbox.org_id, conv!.id, m.id, inbox.id]);
      }
      for (const a of atts) {
        await c.query("INSERT INTO conversation_attachments (conversation_message_id, filename, content_type, size, data) VALUES ($1,$2,$3,$4,$5)",
          [m.id, (a.filename ?? "attachment").slice(0, 255), a.contentType || "application/octet-stream", a.size, a.content]);
      }
      return { handled: true, conversation: conv!.id, spam, attachments: atts.length, droppedAttachments: p.attachments.length - atts.length };
    });
  }
}

const uuid = new ParseUUIDPipe();
const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const InboxBody = z.object({ domainId: z.uuid(), localPart: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/, "Letters, numbers, dots, dashes and underscores."), name: z.string().trim().min(1).max(80) });
const InboxPatch = z.object({ name: z.string().trim().min(1).max(80).optional(), signature: z.string().max(2000).optional(), hourlyLimit: z.number().int().min(1).max(100_000).optional() });
const ListQuery = z.object({ status: z.enum(["open", "pending", "closed", "spam", "all"]).default("open"), assignee: z.enum(["any", "me", "unassigned"]).default("any"), q: z.string().trim().max(200).optional(), page: z.coerce.number().int().min(1).max(1000).default(1) });
const ConvPatch = z.object({ status: z.enum(["open", "pending", "closed", "spam"]).optional(), assigneeId: z.uuid().nullable().optional(), tags: z.array(z.string().trim().min(1).max(40)).max(20).optional() });
const ReplyBody = z.object({ text: z.string().trim().min(1, "Write a reply.").max(100_000), cc: z.array(email).max(10).default([]), then: z.enum(["pending", "closed", "open"]).default("pending") });
const NoteBody = z.object({ text: z.string().trim().min(1, "Write a note.").max(20_000) });
const StartBody = z.object({ to: email, name: z.string().trim().max(200).default(""), subject: z.string().trim().min(1, "Write a subject.").max(200), text: z.string().trim().min(1, "Write the email.").max(100_000), cc: z.array(email).max(10).default([]) });

@Controller("orgs/:orgId/inboxes")
export class InboxesController {
  constructor(private inboxes: InboxesService) {}
  @Get() all(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.inboxes.all(u, o); }
  @Post() create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(InboxBody)) b: z.infer<typeof InboxBody>, @Req() r: Request) { return this.inboxes.create(u, o, b, clientIp(r)); }
  @Patch(":id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(InboxPatch)) b: z.infer<typeof InboxPatch>, @Req() r: Request) { return this.inboxes.update(u, o, id, b, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.inboxes.remove(u, o, id, clientIp(r)); }
  @Get(":id/conversations") list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Query(new Zod(ListQuery)) q: z.infer<typeof ListQuery>) { return this.inboxes.conversations(u, o, id, q); }
  @Post(":id/conversations") start(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(StartBody)) b: z.infer<typeof StartBody>) { return this.inboxes.start(u, o, id, b); }
}

@Controller("orgs/:orgId/conversations")
export class ConversationsController {
  constructor(private inboxes: InboxesService) {}
  @Get(":id") one(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string) { return this.inboxes.one(u, o, id); }
  @Patch(":id") patch(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ConvPatch)) b: z.infer<typeof ConvPatch>, @Req() r: Request) { return this.inboxes.patch(u, o, id, b, clientIp(r)); }
  @Post(":id/reply") reply(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(ReplyBody)) b: z.infer<typeof ReplyBody>) { return this.inboxes.reply(u, o, id, b); }
  @Post(":id/notes") note(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(NoteBody)) b: z.infer<typeof NoteBody>) { return this.inboxes.note(u, o, id, b.text); }
  @Get(":id/attachments/:attId")
  async attachment(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Param("attId", uuid) a: string, @Res() res: Response) {
    const f = await this.inboxes.attachment(u, o, id, a);
    // Always a download, never rendered in the app's origin.
    res.setHeader("content-type", "application/octet-stream");
    res.setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(f.filename)}`);
    res.setHeader("x-content-type-options", "nosniff");
    res.send(f.data);
  }
}

/**
 * Postfix hands mail for shared inbox addresses here (pipe transport, see docs/infrastructure/mail-servers.md §6):
 *   POST /v1/relay/shared?rcpt=support@example.com   Authorization: Bearer RELAY_INBOUND_TOKEN   Content-Type: message/rfc822
 */
@Controller("relay")
export class SharedRelayController {
  private tokenHash: Buffer | null;
  constructor(private inbound: SharedInboundService, @Inject(CONFIG) config: Config) {
    this.tokenHash = config.relayInboundToken ? sha256(config.relayInboundToken) : null;
  }

  @Public() @Post("shared") @HttpCode(200)
  async receive(@Headers("authorization") auth: string | undefined, @Query("rcpt") rcpt: string | undefined, @Req() req: Request) {
    const given = /^Bearer (\S+)$/.exec(auth ?? "")?.[1];
    if (!this.tokenHash || !given || !timingSafeEqual(sha256(given), this.tokenHash)) throw new UnauthorizedException({ error: "unauthenticated", message: "Relay token missing or wrong." });
    if (!rcpt) throw new BadRequestException({ error: "invalid_request", message: "Pass the recipient address as ?rcpt=." });
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new BadRequestException({ error: "invalid_request", message: "Send the message as the raw email with Content-Type: message/rfc822." });
    return this.inbound.receive(req.body, rcpt);
  }
}

