import {
  BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, Inject, Injectable, Logger, NotFoundException, Param,
  ParseUUIDPipe, Post, ServiceUnavailableException, UnprocessableEntityException, type OnModuleDestroy,
} from "@nestjs/common";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ImapFlow, type ListResponse } from "imapflow";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { Public } from "../common/auth.js";
import { open, seal } from "../crypto/secretbox.js";
import { isPrivateAddress } from "../mailer/webhooks.js";
import { WebmailService, type Ctx } from "./webmail.js";

type Tls = "tls" | "starttls" | "none";
export type FolderPlan = { source: string; target: string; uidValidity: string | null; lastUid: number; total: number; copied: number };

/** Folders that aren't real mail of their own (Gmail's All Mail, Starred, Important) or that people don't want moved. */
const SKIP_USES = new Set(["\\All", "\\Flagged", "\\Important", "\\Junk", "\\Trash"]);
const SPECIAL: Record<string, [string, string]> = { "\\Sent": ["\\Sent", "Sent"], "\\Drafts": ["\\Drafts", "Drafts"], "\\Archive": ["\\Archive", "Archive"] };
const BATCH = 50, MAX_MESSAGE = 50 * 1024 * 1024, SLICE_MS = 4 * 60_000, RETRY_MINUTES = [1, 5, 15, 60], MAX_ATTEMPTS = 5;
const KEEP_FLAGS = new Set(["\\Seen", "\\Flagged", "\\Answered", "\\Draft"]);

/** Resolves the old server's name to one address, refusing private and internal networks unless allowed (SSRF). */
export async function resolveImportHost(host: string, allowPrivate: boolean): Promise<string> {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!isIP(h) && !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h) && !(allowPrivate && h === "localhost"))
    throw new BadRequestException({ error: "invalid_host", fields: [{ field: "host", problem: "Enter the server name, like imap.example.com." }] });
  const addrs = isIP(h) ? [h] : (await lookup(h, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addrs.length) throw new BadRequestException({ error: "invalid_host", fields: [{ field: "host", problem: `Couldn't find ${h} in DNS.` }] });
  if (!allowPrivate && addrs.some(isPrivateAddress)) throw new BadRequestException({ error: "invalid_host", fields: [{ field: "host", problem: "That server is on a private or internal network address, which imports can't reach." }] });
  return addrs.find((a) => isIP(a) === 4) ?? addrs[0];
}

/** Where a folder from the old server goes in this mailbox. */
export function targetFor(f: Pick<ListResponse, "path" | "delimiter" | "specialUse">, destDelimiter: string): string | { special: [string, string] } {
  if (f.path.toUpperCase() === "INBOX") return "INBOX";
  if (f.specialUse && SPECIAL[f.specialUse]) return { special: SPECIAL[f.specialUse] };
  let parts = f.delimiter ? f.path.split(f.delimiter) : [f.path];
  // Courier and cPanel servers keep every folder under INBOX ("INBOX.Projects").
  if (parts.length > 1 && parts[0].toUpperCase() === "INBOX") parts = parts.slice(1);
  return parts.map((p) => p.split(destDelimiter).join("-")).join(destDelimiter);
}

/** Identifies a message by its Message-ID, or by when it arrived and its size when it has none. */
export function messageKey(headers: Buffer | undefined, date: Date | string | undefined, size: number): string {
  return /^message-id:\s*(<[^>\r\n]+>)/im.exec((headers ?? Buffer.alloc(0)).toString())?.[1] ?? `${date ? Math.floor(new Date(date).getTime() / 1000) : ""}:${size}`;
}

const authFailed = (e: unknown) => !!(e as { authenticationFailed?: boolean })?.authenticationFailed;

@Injectable()
export class ImportService {
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private wm: WebmailService) {}

  get available() { return !!this.config.webmail?.master; }
  private get allowPrivate() { return !!this.config.webmail?.importAllowPrivate; }

  sourceImap(ip: string, j: { host: string; port: number; tls: Tls; username: string }, password: string) {
    const servername = isIP(j.host) ? undefined : j.host;
    return new ImapFlow({
      host: ip, port: j.port, secure: j.tls === "tls", doSTARTTLS: j.tls === "starttls" ? true : j.tls === "none" ? false : undefined,
      servername, auth: { user: j.username, pass: password }, logger: false, tls: { rejectUnauthorized: true, servername },
      connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 120_000,
    });
  }

  destImap(address: string) {
    const m = this.config.webmail?.master;
    if (!m) throw new ServiceUnavailableException({ error: "master_unavailable", message: "Background mailbox access isn't set up on this server." });
    return this.wm.imap(`${address}${m.separator}${m.user}`, m.password);
  }

  /** Folders to copy, with how many messages each has now. */
  async plan(c: ImapFlow): Promise<{ folders: FolderPlan[]; left: string[] }> {
    const list = await c.list({ statusQuery: { messages: true, uidValidity: true } });
    const folders: FolderPlan[] = [], left: string[] = [];
    for (const f of list) {
      if (f.flags.has("\\Noselect") || f.flags.has("\\NonExistent")) continue;
      if (f.specialUse && SKIP_USES.has(f.specialUse)) { left.push(f.path); continue; }
      const t = targetFor(f, "/");
      folders.push({ source: f.path, target: typeof t === "string" ? t : `special:${t.special[0]}:${t.special[1]}`, uidValidity: f.status?.uidValidity?.toString() ?? null, lastUid: 0, total: f.status?.messages ?? 0, copied: 0 });
    }
    return { folders, left };
  }

  async start(ctx: Ctx, b: { host: string; port: number; tls: Tls; username: string; password: string }) {
    if (!this.available) throw new ServiceUnavailableException({ error: "import_unavailable", message: "Importing mail isn't set up on this server." });
    if (b.tls === "none" && !this.allowPrivate) throw new BadRequestException({ error: "tls_required", fields: [{ field: "tls", problem: "Use an encrypted connection (SSL/TLS or STARTTLS) so the password isn't sent in clear text." }] });
    const active = await this.db.one("SELECT 1 FROM mail_imports WHERE mailbox_id = $1 AND status IN ('queued', 'running')", [ctx.mailboxId]);
    if (active) throw new ConflictException({ error: "import_running", message: "An import is already running for this mailbox. Wait for it to finish or stop it first." });
    const ip = await resolveImportHost(b.host, this.allowPrivate);
    const host = b.host.trim().toLowerCase();
    if (b.username.toLowerCase() === ctx.address.toLowerCase() && host === this.config.webmail?.imap.host.toLowerCase())
      throw new BadRequestException({ error: "same_mailbox", message: "That's this mailbox. Enter the details of the other server you're moving from." });
    // Sign in now so a wrong password or server shows straight away, not later in the background.
    const c = this.sourceImap(ip, { host, port: b.port, tls: b.tls, username: b.username }, b.password);
    let plan: Awaited<ReturnType<ImportService["plan"]>>;
    try {
      await c.connect();
      plan = await this.plan(c);
    } catch (e) {
      if (authFailed(e)) throw new UnprocessableEntityException({ error: "source_auth", fields: [{ field: "password", problem: "The other server didn't accept that username and password. Gmail, Yahoo and iCloud need an app password." }] });
      throw new UnprocessableEntityException({ error: "source_unreachable", message: `Couldn't connect to ${host} on port ${b.port}: ${(e as Error).message}. Check the server name, port and security setting.` });
    } finally { await c.logout().catch(() => c.close()); }
    const total = plan.folders.reduce((n, f) => n + f.total, 0);
    const row = await this.db.one(
      `INSERT INTO mail_imports (mailbox_id, host, port, tls, username, password_enc, folders, total) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT DO NOTHING RETURNING id`,
      [ctx.mailboxId, host, b.port, b.tls, b.username, seal(this.config.secretKey, b.password, `import:${ctx.mailboxId}`), JSON.stringify(plan.folders), total]);
    if (!row) throw new ConflictException({ error: "import_running", message: "An import is already running for this mailbox." });
    return { ...(await this.get(ctx, row.id)), leftOut: plan.left };
  }

  private view(r: any) {
    return {
      id: r.id, host: r.host, port: r.port, username: r.username, status: r.status, total: r.total, copied: r.copied, skipped: r.skipped,
      folders: (r.folders as FolderPlan[]).map((f) => ({ source: f.source, target: f.target.startsWith("special:") ? f.target.split(":")[2] : f.target, total: f.total, copied: f.copied })),
      lastError: r.last_error, createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at,
    };
  }

  async get(ctx: Ctx, id: string) {
    const r = await this.db.one("SELECT * FROM mail_imports WHERE id = $1 AND mailbox_id = $2", [id, ctx.mailboxId]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "That import doesn't exist." });
    return this.view(r);
  }

  async list(ctx: Ctx) {
    const rows = (await this.db.query("SELECT * FROM mail_imports WHERE mailbox_id = $1 ORDER BY created_at DESC LIMIT 20", [ctx.mailboxId])).rows;
    return { available: this.available, items: rows.map((r) => this.view(r)) };
  }

  async cancel(ctx: Ctx, id: string) {
    const r = await this.db.one(
      `UPDATE mail_imports SET status = 'cancelled', password_enc = NULL, finished_at = now() WHERE id = $1 AND mailbox_id = $2 AND status IN ('queued', 'running') RETURNING *`, [id, ctx.mailboxId]);
    if (!r) return this.get(ctx, id);
    return this.view(r);
  }
}

/** Copies mail for queued imports, a few minutes per turn, resuming where it stopped. Safe to run on several servers. */
@Injectable()
export class ImportWorker implements OnModuleDestroy {
  private log = new Logger("ImportWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private db: Db, @Inject(CONFIG) private config: Config, private imports: ImportService, private wm: WebmailService) {}

  start(intervalMs = 10_000) {
    this.timer = setInterval(() => { if (this.imports.available) void this.tick().catch((e) => this.log.error(e)); }, intervalMs);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** Works on one due import. Returns its id, or null when nothing was due. */
  async tick(sliceMs = SLICE_MS): Promise<string | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const r = await this.db.one(
        `UPDATE mail_imports SET status = 'running', claimed_until = now() + interval '6 minutes', started_at = coalesce(started_at, now())
          WHERE id = (SELECT id FROM mail_imports WHERE status IN ('queued', 'running') AND next_attempt_at <= now() AND (claimed_until IS NULL OR claimed_until < now())
                       ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING *`);
      if (!r) return null;
      await this.work(r, sliceMs);
      return r.id;
    } finally { this.running = false; }
  }

  private async work(r: any, sliceMs: number) {
    const mb = await this.db.one("SELECT address::text, status FROM mailboxes WHERE id = $1", [r.mailbox_id]);
    if (!mb || mb.status !== "active") return this.finish(r.id, "failed", "The mailbox is suspended or was removed.");
    const deadline = Date.now() + sliceMs;
    const folders: FolderPlan[] = r.folders;
    let src: ImapFlow | null = null, dst: ImapFlow | null = null;
    try {
      const password = open(this.config.secretKey, r.password_enc, `import:${r.mailbox_id}`);
      const ip = await resolveImportHost(r.host, !!this.config.webmail?.importAllowPrivate);
      src = this.imports.sourceImap(ip, r, password);
      dst = this.imports.destImap(mb.address);
      await src.connect(); await dst.connect();
      const destList = await dst.list();
      const delim = destList.find((f) => f.path.toUpperCase() === "INBOX")?.delimiter || "/";
      const existing = new Set(destList.map((f) => f.path));
      let copied = r.copied as number, skipped = r.skipped as number;
      for (const f of folders) {
        if (f.lastUid === -1) continue; // finished
        let target = f.target;
        if (target.startsWith("special:")) { const [, use, name] = target.split(":"); target = await this.wm.special(dst, use, name); }
        else {
          target = target.split("/").join(delim);
          if (!existing.has(target)) { await dst.mailboxCreate(target.split(delim)).catch(() => null); existing.add(target); }
        }
        const lock = await src.getMailboxLock(f.source, { readOnly: true }).catch(() => null);
        if (!lock) { f.lastUid = -1; continue; } // folder removed on the old server since the import started
        try {
          const mbx = src.mailbox as { uidValidity?: bigint; exists: number };
          const v = mbx.uidValidity?.toString() ?? null;
          if (f.uidValidity && v && v !== f.uidValidity) { f.lastUid = 0; f.uidValidity = v; } // renumbered: start over; duplicates are skipped below
          const uids = mbx.exists ? ((await src.search({ uid: `${f.lastUid + 1}:*` }, { uid: true })) || []).filter((u) => u > f.lastUid).sort((a, b) => a - b) : [];
          if (f.total < f.copied + uids.length) f.total = f.copied + uids.length;
          const there = uids.length ? await this.present(dst, target) : new Set<string>();
          for (let i = 0; i < uids.length; i += BATCH) {
            const status = (await this.db.one("SELECT status FROM mail_imports WHERE id = $1", [r.id]))?.status;
            if (status !== "running") return; // stopped by the person
            const batch = uids.slice(i, i + BATCH);
            const sizes = new Map<number, number>();
            for await (const m of src.fetch(batch, { uid: true, size: true }, { uid: true })) sizes.set(m.uid, m.size ?? 0);
            for (const uid of batch) {
              if ((sizes.get(uid) ?? 0) > MAX_MESSAGE) { skipped++; f.lastUid = uid; continue; }
              const m = await src.fetchOne(String(uid), { uid: true, source: true, flags: true, internalDate: true, headers: ["message-id"] }, { uid: true });
              if (!m || !m.source) { f.lastUid = uid; continue; }
              const key = messageKey(m.headers, m.internalDate, m.source.length);
              if (there.has(key)) skipped++;
              else {
                const flags = [...(m.flags ?? [])].filter((x) => KEEP_FLAGS.has(x) || (!x.startsWith("\\") && /^[\x21-\x7e]+$/.test(x)));
                await dst.append(target, m.source, flags, m.internalDate ? new Date(m.internalDate) : undefined);
                there.add(key);
                copied++; f.copied++;
              }
              f.lastUid = uid;
            }
            await this.db.query(
              "UPDATE mail_imports SET folders = $2, copied = $3, skipped = $4, total = $5, attempts = 0, last_error = NULL, claimed_until = now() + interval '6 minutes' WHERE id = $1 AND status = 'running'",
              [r.id, JSON.stringify(folders), copied, skipped, folders.reduce((n, x) => n + x.total, 0)]);
            if (Date.now() > deadline) { await this.db.query("UPDATE mail_imports SET claimed_until = NULL WHERE id = $1", [r.id]); return; }
          }
          f.lastUid = -1;
        } finally { lock.release(); }
        await this.db.query("UPDATE mail_imports SET folders = $2, copied = $3, skipped = $4 WHERE id = $1 AND status = 'running'", [r.id, JSON.stringify(folders), copied, skipped]);
      }
      await this.finish(r.id, "done", null);
    } catch (e) {
      if (authFailed(e) && src && !src.authenticated) return this.finish(r.id, "failed", "The other server stopped accepting the username and password. Start the import again with the new password.");
      const attempts = (r.attempts as number) + 1;
      const msg = (e as Error).message ?? String(e);
      this.log.warn(`import ${r.id}: ${msg}`);
      if (attempts >= MAX_ATTEMPTS) return this.finish(r.id, "failed", `Stopped after ${attempts} tries: ${msg}`);
      await this.db.query(
        `UPDATE mail_imports SET attempts = $2, last_error = $3, claimed_until = NULL, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1 AND status = 'running'`,
        [r.id, attempts, msg, RETRY_MINUTES[Math.min(attempts - 1, RETRY_MINUTES.length - 1)]]);
    } finally {
      await src?.logout().catch(() => src?.close());
      await dst?.logout().catch(() => dst?.close());
    }
  }

  /**
   * What the target folder already holds, so a resumed or repeated import doesn't copy it twice. Read from the messages
   * themselves: Stalwart doesn't index Message-ID by default, so searching for one there finds nothing.
   */
  private async present(dst: ImapFlow, folder: string) {
    const keys = new Set<string>();
    const lock = await dst.getMailboxLock(folder, { readOnly: true });
    try {
      if ((dst.mailbox as { exists: number }).exists)
        for await (const m of dst.fetch("1:*", { uid: true, size: true, internalDate: true, headers: ["message-id"] })) keys.add(messageKey(m.headers, m.internalDate, m.size ?? 0));
    } finally { lock.release(); }
    return keys;
  }

  private async finish(id: string, status: "done" | "failed", error: string | null) {
    await this.db.query(
      "UPDATE mail_imports SET status = $2, last_error = $3, password_enc = NULL, claimed_until = NULL, finished_at = now() WHERE id = $1 AND status = 'running'", [id, status, error]);
  }
}

const StartBody = z.object({
  host: z.string().trim().min(1, "Enter the server name.").max(253),
  port: z.coerce.number().int().min(1).max(65535).default(993),
  tls: z.enum(["tls", "starttls", "none"]).default("tls"),
  username: z.string().trim().min(1, "Enter the username for the old mailbox.").max(320),
  password: z.string().min(1, "Enter the password for the old mailbox.").max(1024),
});
const H = "x-webmail-session";

@Controller("webmail/imports")
export class ImportController {
  constructor(private wm: WebmailService, private imports: ImportService) {}
  @Public() @Get() async list(@Headers(H) h: string | undefined) { return this.imports.list(await this.wm.session(h)); }
  @Public() @Post() @HttpCode(201) async start(@Headers(H) h: string | undefined, @Body(new Zod(StartBody)) b: z.infer<typeof StartBody>) { return this.imports.start(await this.wm.session(h), b); }
  @Public() @Get(":id") async get(@Headers(H) h: string | undefined, @Param("id", ParseUUIDPipe) id: string) { return this.imports.get(await this.wm.session(h), id); }
  @Public() @Post(":id/cancel") @HttpCode(200) async cancel(@Headers(H) h: string | undefined, @Param("id", ParseUUIDPipe) id: string) { return this.imports.cancel(await this.wm.session(h), id); }
}
