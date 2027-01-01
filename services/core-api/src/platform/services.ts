import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Injectable, Logger, Post, Put, Req, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { connect as tcp, type Socket } from "node:net";
import { connect as tls } from "node:tls";
import type { Request } from "express";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { CONFIG, type Config } from "../config.js";
import { open, seal } from "../crypto/secretbox.js";
import { Db } from "../db/db.service.js";
import { ownMailStatus } from "./own-mail.js";
import { PlatformAccess } from "./staff.js";

/**
 * Services this server uses, set in Super Admin instead of environment variables: webmail (IMAP, SMTP, rules, background
 * access), the module that sends SampMail's own email, and the spam checker for drafts. What's saved is laid over the
 * shared Config object, which everything reads when it needs it, so a change applies without a restart. A service that
 * was never saved here keeps its environment variables; once saved, only the saved values count.
 *
 * Where SampMail's own mail server runs (config.ownMail), webmail uses that one unless someone chose another server, or
 * off, since it was added: settings saved before then have no "choice" and point at the server it replaces.
 */

type Key = "webmail" | "system_mail" | "spam_checker";
interface Row { key: Key; value: any; secret_enc: string | null }
type Overlay = Pick<Config, "webmail" | "mailClient" | "systemMail" | "rspamd">;

/** Other API servers pick up a change within this time. */
const REFRESH_MS = 10_000;
const MB = 1024 * 1024;

@Injectable()
export class ServiceSettings implements OnModuleInit, OnModuleDestroy {
  private log = new Logger("ServiceSettings");
  /** What the environment variables say. */
  private readonly env: Overlay;
  private timer: NodeJS.Timeout | null = null;
  private saved = new Set<Key>();

  constructor(private db: Db, private audit: AuditService, private staff: PlatformAccess, @Inject(CONFIG) private config: Config) {
    this.env = { webmail: config.webmail, mailClient: config.mailClient, systemMail: config.systemMail, rspamd: config.rspamd };
  }

  async onModuleInit() {
    await this.load();
    this.timer = setInterval(() => void this.load().catch((e) => this.log.error(`Couldn't read the settings: ${(e as Error).message}`)), REFRESH_MS);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  private async load() {
    const rows = (await this.db.query("SELECT key, value, secret_enc FROM platform_settings")).rows as Row[];
    for (const r of rows) this.apply(r.key, r.value, r.secret_enc && open(this.config.secretKey, r.secret_enc, `platform:${r.key}`));
    this.saved = new Set(rows.map((r) => r.key));
  }

  private apply(key: Key, v: any, secret: string | null) {
    const c = this.config;
    if (key === "system_mail") c.systemMail = v;
    else if (key === "spam_checker") c.rspamd = v && { url: v.url, password: secret };
    else if (v?.choice === "own" || (c.ownMail && !v?.choice)) { c.webmail = this.env.webmail; c.mailClient = this.env.mailClient; }
    else {
      if (v?.choice === "off") v = null;
      c.mailClient = v && v.appImapHost && v.appSmtpHost ? {
        // Settings saved before ports could be chosen have none.
        imapHost: v.appImapHost, imapPort: v.appImapPort ?? 993, smtpHost: v.appSmtpHost, smtpPort: v.appSmtpPort ?? 587, smtpTls: v.appSmtpTls ?? "starttls",
      } : null;
      c.webmail = v && {
        imap: v.imap, smtp: v.smtp, sieve: v.sieve, maxAttachmentBytes: Math.round(v.maxAttachmentMb * MB),
        master: v.master && secret ? { ...v.master, password: secret } : null,
        // For tests and closed networks only, so these stay with the server.
        rejectUnauthorized: this.env.webmail?.rejectUnauthorized ?? true, importAllowPrivate: this.env.webmail?.importAllowPrivate ?? false,
      };
    }
  }

  /** Secrets are never sent back, only whether they're set. */
  async view(user: AuthUser) {
    await this.staff.require(user, "platform.infrastructure");
    const { webmail: w, mailClient: m, systemMail: s, rspamd: r } = this.config;
    const modules = (await this.db.query(
      `SELECT o.slug AS org_slug, md.slug AS module_slug, o.name AS org_name, md.name, md.from_email FROM mail_modules md JOIN organisations o ON o.id = md.org_id ORDER BY o.name, md.name LIMIT 500`)).rows;
    return {
      webmail: w ? {
        imap: w.imap, smtp: w.smtp, sieve: w.sieve ?? null, maxAttachmentMb: Math.round(((w.maxAttachmentBytes ?? 7 * MB) / MB) * 10) / 10,
        master: w.master ? { user: w.master.user, separator: w.master.separator } : null, appImapHost: m?.imapHost ?? null, appSmtpHost: m?.smtpHost ?? null,
        appImapPort: m?.imapPort ?? 993, appSmtpPort: m?.smtpPort ?? 587, appSmtpTls: m?.smtpTls ?? "starttls",
      } : null,
      systemMail: s ?? null, modules, passwordResetReady: !!s && !!this.config.webAppUrl,
      spamChecker: r ? { url: r.url, passwordSet: !!r.password } : null,
      /** The mail server SampMail already sends through: usually the one for webmail too. */
      suggestedHost: this.config.relay?.host ?? null,
      savedHere: [...this.saved],
      /** SampMail's own mail server, where there is one. */
      ownServer: this.config.ownMail && this.env.mailClient ? { inUse: !!w && w === this.env.webmail, ...this.env.mailClient, status: await ownMailStatus(this.config.ownMail.dir) } : null,
    };
  }

  private async save(user: AuthUser, key: Key, value: object | null, secret: string | null, detail: Record<string, unknown>, ip: string | null) {
    await this.db.query(
      `INSERT INTO platform_settings (key, value, secret_enc) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = $2, secret_enc = $3, updated_at = now()`,
      [key, value === null ? null : JSON.stringify(value), secret && seal(this.config.secretKey, secret, `platform:${key}`)]);
    await this.audit.record({ actorId: user.id, action: "platform.service_saved", target: key, detail, ip });
    await this.load();
    return this.view(user);
  }

  async saveWebmail(user: AuthUser, b: z.infer<typeof WebmailBody>["webmail"], ip: string | null) {
    await this.staff.require(user, "platform.infrastructure");
    if (!b) return this.save(user, "webmail", { choice: "off" }, null, { on: false }, ip);
    const { master, ...rest } = b;
    let password: string | null = null;
    if (master) {
      // An empty password keeps the current one, but only for the same user on the same server: it's never sent elsewhere.
      const now = this.config.webmail;
      const same = now?.master?.user === master.user && now.imap.host === b.imap.host && (now.sieve?.host ?? null) === (b.sieve?.host ?? null);
      password = master.password || (same ? now.master!.password : null);
      if (!password) throw new BadRequestException({ error: "invalid_request", message: "Enter the background access password.", fields: [{ field: "webmail.master.password", problem: "Enter the background access password again: it's new, or the server or user changed." }] });
    }
    const value = { choice: "other", ...rest, master: master && { user: master.user, separator: master.separator } };
    return this.save(user, "webmail", value, password, { on: true, ...value, passwordChanged: !!master?.password }, ip);
  }

  async useOwnServer(user: AuthUser, ip: string | null) {
    await this.staff.require(user, "platform.infrastructure");
    if (!this.config.ownMail) throw new BadRequestException({ error: "no_own_server", message: "This installation doesn't run SampMail's own mail server." });
    return this.save(user, "webmail", { choice: "own" }, null, { on: true, server: "own" }, ip);
  }

  async saveSystemMail(user: AuthUser, b: z.infer<typeof SystemMailBody>["systemMail"], ip: string | null) {
    await this.staff.require(user, "platform.infrastructure");
    if (b && !(await this.db.one("SELECT 1 FROM mail_modules md JOIN organisations o ON o.id = md.org_id WHERE o.slug = $1 AND md.slug = $2", [b.orgSlug, b.moduleSlug])))
      throw new BadRequestException({ error: "invalid_request", message: "That sender doesn't exist any more. Choose another.", fields: [{ field: "systemMail", problem: "Choose a sender." }] });
    return this.save(user, "system_mail", b, null, { sender: b && `${b.orgSlug}/${b.moduleSlug}` }, ip);
  }

  async saveSpamChecker(user: AuthUser, b: z.infer<typeof SpamCheckerBody>["spamChecker"], ip: string | null) {
    await this.staff.require(user, "platform.infrastructure");
    if (!b) return this.save(user, "spam_checker", null, null, { on: false }, ip);
    const url = b.url.replace(/\/+$/, ""), now = this.config.rspamd;
    const password = b.password || (now?.url === url ? now.password : null);
    return this.save(user, "spam_checker", { url }, password, { on: true, url, passwordChanged: !!b.password }, ip);
  }

  /** Whether the webmail servers in use answer, without signing in. */
  async checkWebmail(user: AuthUser) {
    await this.staff.require(user, "platform.infrastructure");
    const w = this.config.webmail;
    if (!w) throw new BadRequestException({ error: "webmail_off", message: "Webmail is off." });
    const list: [string, { host: string; port: number; tls: string }, RegExp][] = [["Reading mail (IMAP)", w.imap, /^\* (OK|PREAUTH)/], ["Sending mail (SMTP)", w.smtp, /^220/]];
    if (w.sieve) list.push(["Mail rules (ManageSieve)", w.sieve, /^(OK|"[A-Z]+")/m]);
    return Promise.all(list.map(async ([name, s, want]) => {
      const problem = await greeting(s, w.rejectUnauthorized).then((g) => (want.test(g) ? null : "Something answers there, but it isn't the right kind of mail server."), (e) => (e as Error).message);
      return { name, server: `${s.host}:${s.port}`, ok: !problem, problem };
    }));
  }
}

/** Connects and returns the first thing the server says. */
function greeting(s: { host: string; port: number; tls: string }, rejectUnauthorized: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const c: Socket = s.tls === "tls" ? tls({ host: s.host, port: s.port, servername: s.host, rejectUnauthorized }) : tcp({ host: s.host, port: s.port });
    c.setTimeout(8000, () => c.destroy(new Error("It didn't answer within 8 seconds.")));
    c.once("data", (d) => { resolve(d.toString("utf8").slice(0, 2000)); c.destroy(); });
    c.once("error", reject);
    c.once("close", () => reject(new Error("It closed the connection without answering.")));
  });
}

const host = z.string().trim().toLowerCase().max(253).regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/, "Enter a host name like mail.example.com.");
const port = z.number().int().min(1).max(65535);
const server = z.object({ host, port, tls: z.enum(["tls", "starttls", "none"]) });
const secretText = z.string().max(300).nullish().transform((v) => v || null);
const WebmailBody = z.object({
  webmail: z.object({
    imap: server, smtp: server, sieve: server.nullable(),
    maxAttachmentMb: z.number().min(1).max(50),
    master: z.object({ user: z.string().trim().min(1, "Enter the background access user.").max(200), separator: z.string().min(1).max(5), password: secretText }).nullable(),
    appImapHost: host.nullable(), appSmtpHost: host.nullable(),
    appImapPort: port.default(993), appSmtpPort: port.default(587), appSmtpTls: z.enum(["tls", "starttls"]).default("starttls"),
  }).nullable(),
});
const SystemMailBody = z.object({ systemMail: z.object({ orgSlug: z.string().min(1).max(100), moduleSlug: z.string().min(1).max(100) }).nullable() });
const SpamCheckerBody = z.object({ spamChecker: z.object({ url: z.string().trim().max(500).regex(/^https?:\/\/[^\s/]+/, "Enter an address like http://rspamd:11334."), password: secretText }).nullable() });

@Controller("platform/services")
export class ServiceSettingsController {
  constructor(private s: ServiceSettings) {}
  @Get() get(@CurrentUser() u: AuthUser) { return this.s.view(u); }
  @Put("webmail") webmail(@CurrentUser() u: AuthUser, @Body(new Zod(WebmailBody)) b: z.infer<typeof WebmailBody>, @Req() r: Request) { return this.s.saveWebmail(u, b.webmail, clientIp(r)); }
  @Put("webmail/own-server") ownServer(@CurrentUser() u: AuthUser, @Req() r: Request) { return this.s.useOwnServer(u, clientIp(r)); }
  @Post("webmail/check") @HttpCode(200) check(@CurrentUser() u: AuthUser) { return this.s.checkWebmail(u); }
  @Put("system-mail") systemMail(@CurrentUser() u: AuthUser, @Body(new Zod(SystemMailBody)) b: z.infer<typeof SystemMailBody>, @Req() r: Request) { return this.s.saveSystemMail(u, b.systemMail, clientIp(r)); }
  @Put("spam-checker") spamChecker(@CurrentUser() u: AuthUser, @Body(new Zod(SpamCheckerBody)) b: z.infer<typeof SpamCheckerBody>, @Req() r: Request) { return this.s.saveSpamChecker(u, b.spamChecker, clientIp(r)); }
}
