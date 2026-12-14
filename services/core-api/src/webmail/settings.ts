import { Body, Controller, Get, Headers, Inject, Injectable, Put, ServiceUnavailableException, BadRequestException, UnauthorizedException, HttpCode } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { Public } from "../common/auth.js";
import { WebmailService, type Ctx } from "./webmail.js";
import { buildScript, ManageSieve, SCRIPT_NAME, SieveError, type Rule, type Vacation } from "./sieve.js";
import { cleanMailHtml, textFromHtml } from "./html.js";

const DEFAULT_VACATION: Vacation = { enabled: false, subject: "Away from the office", text: "", start: null, end: null, days: 1 };

/** Signature, mail rules and automatic reply for the signed-in mailbox. */
@Injectable()
export class MailSettingsService {
  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  get rulesAvailable() { return !!this.config.webmail?.sieve; }

  private async row(mailboxId: string) {
    return (await this.db.one("SELECT * FROM mailbox_settings WHERE mailbox_id = $1", [mailboxId])) ?? null;
  }

  /** The mailbox's own address and every alias that delivers to it: the automatic reply answers mail sent to any of them. */
  private async addresses(ctx: Ctx) {
    const r = await this.db.query("SELECT address::text FROM mail_aliases WHERE $1 = ANY (destinations) ORDER BY address", [ctx.address]);
    return [ctx.address, ...r.rows.map((x) => x.address as string)];
  }

  async get(ctx: Ctx) {
    const s = await this.row(ctx.mailboxId);
    return {
      signature: { text: s?.signature ?? "", html: s?.signature_html ?? null, onNew: s?.signature_new ?? true, onReplies: s?.signature_replies ?? true },
      rules: (s?.rules ?? []) as Rule[],
      vacation: (s?.vacation ?? DEFAULT_VACATION) as Vacation,
      rulesAvailable: this.rulesAvailable,
      savedToServerAt: s?.sieve_saved_at ?? null,
      addresses: await this.addresses(ctx),
    };
  }

  async setSignature(ctx: Ctx, b: { text: string; html?: string | null; onNew: boolean; onReplies: boolean }) {
    // An HTML signature also gets a text version, used in plain-text mail.
    const html = b.html?.trim() ? cleanMailHtml(b.html) : null;
    const text = html && !b.text.trim() ? textFromHtml(html).slice(0, 5000) : b.text;
    await this.db.query(
      `INSERT INTO mailbox_settings (mailbox_id, signature, signature_html, signature_new, signature_replies) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (mailbox_id) DO UPDATE SET signature = $2, signature_html = $3, signature_new = $4, signature_replies = $5, updated_at = now()`,
      [ctx.mailboxId, text, html, b.onNew, b.onReplies]);
    return { text, html, onNew: b.onNew, onReplies: b.onReplies };
  }

  /** Writes the script to the mail server first; only what the server accepted is saved here. */
  private async upload(ctx: Ctx, rules: Rule[], vacation: Vacation) {
    const cfg = this.config.webmail?.sieve;
    if (!cfg) throw new ServiceUnavailableException({ error: "rules_unavailable", message: "Mail rules and automatic replies aren't switched on for this server yet (ManageSieve isn't set up)." });
    if (vacation.enabled && vacation.start && vacation.end && vacation.end < vacation.start) {
      throw new BadRequestException({ error: "invalid_request", message: "Some fields need fixing.", fields: [{ field: "end", problem: "The last day must be on or after the first day." }] });
    }
    const script = buildScript(rules, vacation, await this.addresses(ctx));
    const s = new ManageSieve({ ...cfg, rejectUnauthorized: this.config.webmail!.rejectUnauthorized });
    try {
      await s.connect(ctx.address, ctx.password);
      await s.put(SCRIPT_NAME, script);
      await s.activate(SCRIPT_NAME);
    } catch (e) {
      if (e instanceof SieveError) {
        if (e.kind === "auth") {
          await this.db.query("UPDATE webmail_sessions SET revoked_at = now() WHERE id = $1", [ctx.sessionId]);
          throw new UnauthorizedException({ error: "mailbox_signed_out", message: "The mailbox password has changed. Sign in again." });
        }
        if (e.kind === "unreachable") throw new ServiceUnavailableException({ error: "rules_unreachable", message: e.message });
        throw new BadRequestException({ error: "rules_rejected", message: e.message });
      }
      throw e;
    } finally { await s.close(); }
    await this.db.query(
      `INSERT INTO mailbox_settings (mailbox_id, rules, vacation, sieve_saved_at) VALUES ($1,$2,$3, now())
       ON CONFLICT (mailbox_id) DO UPDATE SET rules = $2, vacation = $3, sieve_saved_at = now(), updated_at = now()`,
      [ctx.mailboxId, JSON.stringify(rules), JSON.stringify(vacation)]);
    return this.get(ctx);
  }

  async setRules(ctx: Ctx, rules: Rule[]) {
    const s = await this.row(ctx.mailboxId);
    return this.upload(ctx, rules.map((r) => ({ ...r, id: r.id ?? randomUUID() })), (s?.vacation ?? DEFAULT_VACATION) as Vacation);
  }

  async setVacation(ctx: Ctx, v: Vacation) {
    const s = await this.row(ctx.mailboxId);
    return this.upload(ctx, (s?.rules ?? []) as Rule[], v);
  }
}

// Folder names: anything a mail app could show, but no control characters, and no leading or trailing "/".
const folderName = z.string().trim().min(1, "Choose a folder.").max(200).regex(/^[^\x00-\x1f\x7f]+$/, "No line breaks or control characters.").regex(/^[^/].*[^/]$|^[^/]$/, "Can't start or end with /.");
const Condition = z.discriminatedUnion("field", [
  z.object({ field: z.enum(["from", "to", "subject"]), op: z.enum(["contains", "is", "starts", "ends"]), value: z.string().trim().min(1, "Enter what to look for.").max(300) }),
  z.object({ field: z.literal("header"), header: z.string().trim().regex(/^[A-Za-z0-9-]{1,60}$/, "A header name has only letters, digits and dashes."), op: z.enum(["contains", "is", "starts", "ends"]), value: z.string().trim().min(1, "Enter what to look for.").max(300) }),
  z.object({ field: z.literal("size"), op: z.enum(["over", "under"]), value: z.string().regex(/^\d{1,7}$/, "Size in KB, a whole number.") }),
]);
const ActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["move", "copy"]), folder: folderName }),
  z.object({ type: z.enum(["markRead", "flag", "delete", "stop"]) }),
  z.object({ type: z.literal("forward"), to: z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase()), keepCopy: z.boolean().default(true) }),
]);
const RuleSchema = z.object({
  id: z.string().max(60).optional(), name: z.string().trim().min(1, "Give the rule a name.").max(100), enabled: z.boolean().default(true), match: z.enum(["all", "any"]).default("all"),
  conditions: z.array(Condition).max(10, "At most 10 conditions per rule."), actions: z.array(ActionSchema).min(1, "Choose what the rule does.").max(10),
}).refine((r) => !(r.actions.some((a) => a.type === "delete") && r.actions.some((a) => a.type === "move" || a.type === "copy")), { message: "A rule can't both delete and file the same message.", path: ["actions"] });
const RulesBody = z.object({ rules: z.array(RuleSchema).max(100, "At most 100 rules.") });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-24.").nullable().default(null);
const VacationBody = z.object({
  enabled: z.boolean(), subject: z.string().trim().min(1, "Enter a subject.").max(200).transform((s) => s.replace(/[\r\n]+/g, " ")),
  text: z.string().max(5000), start: day, end: day, days: z.number().int().min(1).max(30).default(1),
}).refine((v) => !v.enabled || v.text.trim().length > 0, { message: "Write the reply people will get.", path: ["text"] });
const SignatureBody = z.object({ text: z.string().max(5000, "Keep the signature under 5,000 characters.").default(""), html: z.string().max(300_000, "Keep the signature under 300 KB (use smaller pictures).").nullish(), onNew: z.boolean().default(true), onReplies: z.boolean().default(true) });

@Controller("webmail/settings")
export class MailSettingsController {
  constructor(private wm: WebmailService, private s: MailSettingsService) {}

  @Public() @Get()
  async get(@Headers("x-webmail-session") h: string | undefined) { return this.s.get(await this.wm.session(h)); }

  @Public() @Put("signature") @HttpCode(200)
  async signature(@Headers("x-webmail-session") h: string | undefined, @Body(new Zod(SignatureBody)) b: z.infer<typeof SignatureBody>) { return this.s.setSignature(await this.wm.session(h), b); }

  @Public() @Put("rules") @HttpCode(200)
  async rules(@Headers("x-webmail-session") h: string | undefined, @Body(new Zod(RulesBody)) b: z.infer<typeof RulesBody>) { return this.s.setRules(await this.wm.session(h), b.rules as Rule[]); }

  @Public() @Put("vacation") @HttpCode(200)
  async vacation(@Headers("x-webmail-session") h: string | undefined, @Body(new Zod(VacationBody)) b: z.infer<typeof VacationBody>) { return this.s.setVacation(await this.wm.session(h), b); }
}
