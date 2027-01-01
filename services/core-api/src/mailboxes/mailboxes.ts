import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { PlanService } from "../billing/plans.js";
import { AuditService } from "../audit/audit.service.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { passwordProblem } from "../crypto/password.js";
import { hashMailboxPassword } from "../crypto/sha512-crypt.js";
import { MailboxRecoveryService, maskEmail, recoveryEmail } from "./recovery.js";

const MB_COLS = "m.id, m.address, m.local_part, m.name, m.quota_mb, m.status, m.created_at, m.password_changed_at, m.recovery_email, m.recovery_pending, d.id AS domain_id, d.name AS domain";
/** The recovery email is usually someone's personal address, so colleagues see only enough to recognise it. */
const shown = <T extends { recovery_email: string | null; recovery_pending: string | null }>(m: T) => ({ ...m, recovery_email: maskEmail(m.recovery_email), recovery_pending: maskEmail(m.recovery_pending) });
const RESERVED = new Set(["postmaster", "abuse", "mailer-daemon", "bounces"]);

/** 20 characters from an alphabet without look-alikes (no 0/O, 1/l/I), grouped for reading aloud. */
export function generatePassword() {
  const A = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const raw = [...randomBytes(20)].map((b) => A[b % A.length]).join("");
  return raw.match(/.{5}/g)!.join("-");
}

@Injectable()
export class MailboxesService {
  constructor(private db: Db, private audit: AuditService, private access: AccessService, private plans: PlanService, private recovery: MailboxRecoveryService) {}

  private async domain(orgId: string, domainId: string) {
    const d = await this.db.one("SELECT id, name, verified_at FROM domains WHERE id = $1 AND org_id = $2", [domainId, orgId]);
    if (!d) throw new NotFoundException({ error: "not_found", message: "Domain not found in this organisation." });
    if (!d.verified_at) throw new BadRequestException({ error: "domain_not_verified", message: `Prove you own ${d.name} (Domains → Check DNS now) before adding addresses on it.` });
    return d;
  }

  private async addressFree(address: string, localPart: string) {
    if (RESERVED.has(localPart.toLowerCase())) {
      throw new BadRequestException({ error: "reserved", message: `${localPart}@ is kept for the mail system. Choose another name, or make it an alias.`, fields: [{ field: "localPart", problem: "This name is reserved." }] });
    }
    const taken = await this.db.one("SELECT 'a mailbox' AS kind FROM mailboxes WHERE address = $1 UNION ALL SELECT 'an alias' FROM mail_aliases WHERE address = $1 UNION ALL SELECT 'a shared inbox' FROM shared_inboxes WHERE address = $1 LIMIT 1", [address]);
    if (taken) throw new ConflictException({ error: "address_taken", message: `${address} is already ${taken.kind}.`, fields: [{ field: "localPart", problem: "Already in use." }] });
  }

  async list(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.db.query(`SELECT ${MB_COLS} FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.org_id = $1 ORDER BY m.address`, [orgId])).rows.map(shown);
  }

  async create(user: AuthUser, orgId: string, b: { domainId: string; localPart: string; name: string; quotaMb: number; password?: string; recoveryEmail?: string }, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageMail);
    await this.plans.requireSeat(orgId);
    const maxMb = await this.plans.maxQuotaMb(orgId);
    if (maxMb !== null && b.quotaMb > maxMb) throw new BadRequestException({ error: "plan_quota", message: `Your plan allows mailboxes up to ${Math.round(maxMb / 1024)} GB.`, fields: [{ field: "quotaMb", problem: `At most ${maxMb} MB on your plan.` }] });
    const d = await this.domain(orgId, b.domainId);
    const address = `${b.localPart}@${d.name}`.toLowerCase();
    await this.addressFree(address, b.localPart);
    if (b.recoveryEmail) {
      this.recovery.requireAvailable();
      if (b.recoveryEmail === address) throw new BadRequestException({ error: "invalid_request", message: "The recovery email must be a different mailbox.", fields: [{ field: "recoveryEmail", problem: "Use another address, like the person's own." }] });
    }
    const password = b.password ?? generatePassword();
    const m = await this.db.one(
      `INSERT INTO mailboxes (org_id, domain_id, local_part, address, name, password_hash, quota_mb, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (address) DO NOTHING RETURNING id`,
      [orgId, d.id, b.localPart.toLowerCase(), address, b.name, hashMailboxPassword(password), b.quotaMb, user.id]);
    if (!m) throw new ConflictException({ error: "address_taken", message: `${address} is already a mailbox.` });
    await this.audit.record({ orgId, actorId: user.id, action: "mailbox.created", target: address, detail: { quotaMb: b.quotaMb, generatedPassword: !b.password }, ip });
    // The mailbox exists by now, so a confirmation email that can't go out is reported, not thrown.
    let recoveryProblem: string | undefined;
    if (b.recoveryEmail) await this.recovery.start(m.id, b.recoveryEmail, user.id, ip).catch((e) => { recoveryProblem = (e as { response?: { message?: string } }).response?.message ?? "The confirmation email couldn't be sent."; });
    const row = { ...(await this.get(orgId, m.id)), ...(recoveryProblem ? { recoveryProblem } : {}) };
    // A generated password is shown once; one the admin typed isn't echoed back.
    return { ...row, ...(b.password ? {} : { password, notice: "Copy this password now and give it to the person securely. SampMail can't show it again." }) };
  }

  private async get(orgId: string, id: string) {
    const m = await this.db.one(`SELECT ${MB_COLS} FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.id = $1 AND m.org_id = $2`, [id, orgId]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Mailbox not found in this organisation." });
    return shown(m as { address: string; status: string; recovery_email: string | null; recovery_pending: string | null });
  }

  async setRecovery(user: AuthUser, orgId: string, id: string, email: string | null, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageMail, { type: "mailbox", id });
    await this.get(orgId, id);
    await (email ? this.recovery.start(id, email, user.id, ip) : this.recovery.remove(id, user.id, ip));
    return this.get(orgId, id);
  }

  async update(user: AuthUser, orgId: string, id: string, b: { name?: string; quotaMb?: number; status?: "active" | "suspended" }, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageMail, { type: "mailbox", id });
    const cur = await this.get(orgId, id);
    await this.db.query(
      "UPDATE mailboxes SET name = COALESCE($2, name), quota_mb = COALESCE($3, quota_mb), status = COALESCE($4, status) WHERE id = $1",
      [id, b.name ?? null, b.quotaMb ?? null, b.status ?? null]);
    const action = b.status && b.status !== cur.status ? (b.status === "suspended" ? "mailbox.suspended" : "mailbox.reactivated") : "mailbox.updated";
    await this.audit.record({ orgId, actorId: user.id, action, target: cur.address, detail: b, ip });
    return this.get(orgId, id);
  }

  async setPassword(user: AuthUser, orgId: string, id: string, password: string | undefined, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageMail, { type: "mailbox", id });
    const cur = await this.get(orgId, id);
    const pw = password ?? generatePassword();
    await this.db.query("UPDATE mailboxes SET password_hash = $2, password_changed_at = now() WHERE id = $1", [id, hashMailboxPassword(pw)]);
    await this.audit.record({ orgId, actorId: user.id, action: "mailbox.password_reset", target: cur.address, detail: { generated: !password }, ip });
    return password ? { ok: true } : { ok: true, password: pw, notice: "Copy this password now. SampMail can't show it again. Mail apps using the old one will stop working." };
  }

  async remove(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.requireOn(user, orgId, CAN.manageMail, { type: "mailbox", id });
    const cur = await this.get(orgId, id);
    if (await this.db.one("SELECT 1 FROM mailbox_holds WHERE mailbox_id = $1 AND released_at IS NULL", [id]))
      throw new ConflictException({ error: "on_hold", message: `${cur.address} is on legal hold, so it can't be deleted. Suspend it instead, or ask a compliance officer to release the hold.` });
    await this.db.query("DELETE FROM mailboxes WHERE id = $1", [id]);
    await this.audit.record({ orgId, actorId: user.id, action: "mailbox.deleted", target: cur.address, ip });
    return { ok: true, notice: "The address stops receiving mail now. Stored mail stays on the mail server until the hosting team removes it." };
  }

  async aliases(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.view);
    return (await this.db.query(
      "SELECT a.id, a.address, a.destinations::text[] AS destinations, a.created_at, d.id AS domain_id, d.name AS domain FROM mail_aliases a JOIN domains d ON d.id = a.domain_id WHERE a.org_id = $1 ORDER BY a.address", [orgId])).rows;
  }

  async createAlias(user: AuthUser, orgId: string, b: { domainId: string; localPart: string; destinations: string[] }, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageMail);
    const d = await this.domain(orgId, b.domainId);
    const address = `${b.localPart}@${d.name}`.toLowerCase();
    // Reserved names may be aliases: postmaster@ and abuse@ must reach a person.
    const taken = await this.db.one("SELECT 1 FROM mailboxes WHERE address = $1 UNION ALL SELECT 1 FROM mail_aliases WHERE address = $1 UNION ALL SELECT 1 FROM shared_inboxes WHERE address = $1 LIMIT 1", [address]);
    if (taken) throw new ConflictException({ error: "address_taken", message: `${address} is already in use.`, fields: [{ field: "localPart", problem: "Already in use." }] });
    const dest = [...new Set(b.destinations.map((x) => x.toLowerCase()))];
    if (dest.includes(address)) throw new BadRequestException({ error: "invalid_request", message: "An alias can't deliver to itself.", fields: [{ field: "destinations", problem: "Remove the alias's own address." }] });
    const a = await this.db.one(
      "INSERT INTO mail_aliases (org_id, domain_id, address, destinations, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, address, destinations::text[] AS destinations, created_at",
      [orgId, d.id, address, dest, user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "alias.created", target: address, detail: { destinations: dest }, ip });
    return { ...a, domain_id: d.id, domain: d.name };
  }

  async removeAlias(user: AuthUser, orgId: string, id: string, ip: string | null) {
    await this.access.require(user, orgId, CAN.manageMail);
    const a = await this.db.one("DELETE FROM mail_aliases WHERE id = $1 AND org_id = $2 RETURNING address", [id, orgId]);
    if (!a) throw new NotFoundException({ error: "not_found", message: "Alias not found in this organisation." });
    await this.audit.record({ orgId, actorId: user.id, action: "alias.deleted", target: a.address, ip });
    return { ok: true };
  }
}

const uuid = new ParseUUIDPipe();
const localPart = z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/, "Use letters, numbers, dots, dashes or underscores, starting and ending with a letter or number.")
  .refine((s) => !s.includes(".."), "Don't use two dots in a row.");
const password = z.string().superRefine((pw, ctx) => { const p = passwordProblem(pw); if (p) ctx.addIssue({ code: "custom", message: p }); });
const quota = z.number().int().min(100, "At least 100 MB.").max(1_048_576, "At most 1 TB.");
const CreateBody = z.object({ domainId: z.uuid("Choose a domain."), localPart, name: z.string().trim().min(1, "Enter the person's name.").max(120), quotaMb: quota.default(5120), password: password.optional(), recoveryEmail: recoveryEmail.optional() });
const RecoveryBody = z.object({ email: recoveryEmail });
const UpdateBody = z.object({ name: z.string().trim().min(1).max(120).optional(), quotaMb: quota.optional(), status: z.enum(["active", "suspended"]).optional() });
const PasswordBody = z.object({ password: password.optional() });
const AliasBody = z.object({ domainId: z.uuid("Choose a domain."), localPart, destinations: z.array(z.email("Each destination must be an email address.").max(254)).min(1, "Add at least one destination.").max(50) });

@Controller("orgs/:orgId")
export class MailboxesController {
  constructor(private mb: MailboxesService) {}
  @Get("mailboxes") list(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.mb.list(u, o); }
  @Post("mailboxes") create(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(CreateBody)) b: z.infer<typeof CreateBody>, @Req() r: Request) { return this.mb.create(u, o, b, clientIp(r)); }
  @Patch("mailboxes/:id") update(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(UpdateBody)) b: z.infer<typeof UpdateBody>, @Req() r: Request) { return this.mb.update(u, o, id, b, clientIp(r)); }
  @Post("mailboxes/:id/password") @HttpCode(200) password(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(PasswordBody)) b: z.infer<typeof PasswordBody>, @Req() r: Request) { return this.mb.setPassword(u, o, id, b.password, clientIp(r)); }
  @Put("mailboxes/:id/recovery-email") setRecovery(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Body(new Zod(RecoveryBody)) b: z.infer<typeof RecoveryBody>, @Req() r: Request) { return this.mb.setRecovery(u, o, id, b.email, clientIp(r)); }
  @Delete("mailboxes/:id/recovery-email") removeRecovery(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.mb.setRecovery(u, o, id, null, clientIp(r)); }
  @Delete("mailboxes/:id") remove(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.mb.remove(u, o, id, clientIp(r)); }
  @Get("aliases") aliases(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.mb.aliases(u, o); }
  @Post("aliases") createAlias(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(AliasBody)) b: z.infer<typeof AliasBody>, @Req() r: Request) { return this.mb.createAlias(u, o, b, clientIp(r)); }
  @Delete("aliases/:id") removeAlias(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Param("id", uuid) id: string, @Req() r: Request) { return this.mb.removeAlias(u, o, id, clientIp(r)); }
}
