import {
  BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Req,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Request } from "express";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { z } from "zod";
import { Db, type Queryable } from "../db/db.service.js";
import { CONFIG, type Config } from "../config.js";
import { Zod } from "../common/zod.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { AccessService, CAN } from "../orgs/access.service.js";
import { AuditService } from "../audit/audit.service.js";
import { open, seal } from "../crypto/secretbox.js";
import { isPrivateAddress } from "../mailer/webhooks.js";

/**
 * Organisation encryption keys (envelope encryption).
 *
 * Everything the security features keep (quarantined mail, confidential messages, mailbox backups) is encrypted with
 * the organisation's data key (DEK, AES-256-GCM). The DEK itself is only ever stored wrapped:
 *  - provider "sampmail": wrapped with this server's key (SAMPMAIL_SECRET_KEY);
 *  - provider "vault": wrapped by a Transit key in the customer's own HashiCorp Vault or OpenBao. SampMail asks
 *    the customer's Vault to unwrap it when needed and keeps it in memory for a few minutes only. If the customer
 *    revokes SampMail's token or disables the key, SampMail can no longer read that data (within CACHE_MS).
 */
const CACHE_MS = 5 * 60_000;
const MAGIC = Buffer.from("SMK1");

export type KeyProvider = "sampmail" | "vault";
interface VaultCfg { url: string; key: string; namespace: string | null; token: string }

export class KeyUnavailable extends ServiceUnavailableException {
  constructor(detail: string) {
    super({ error: "key_unavailable", message: `This organisation's encryption key can't be reached, so its protected data can't be opened right now (${detail}). Its key is held in its own key service; ask its security administrator.` });
  }
}

/** Minimal client for the Vault / OpenBao Transit secrets engine (same API in both). */
export class VaultTransit {
  constructor(private c: VaultCfg, private timeoutMs = 10_000) {}
  private async call(method: "GET" | "POST", path: string, body?: unknown) {
    const res = await fetch(`${this.c.url.replace(/\/+$/, "")}/v1/${path}`, {
      method, signal: AbortSignal.timeout(this.timeoutMs), redirect: "error",
      headers: { "x-vault-token": this.c.token, "content-type": "application/json", ...(this.c.namespace ? { "x-vault-namespace": this.c.namespace } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch((e: Error) => { throw new Error(`couldn't reach the key service: ${e.message}`); });
    const text = await res.text();
    if (!res.ok) {
      let why = text.slice(0, 200);
      try { why = (JSON.parse(text).errors ?? []).join("; ") || why; } catch { /* plain text */ }
      throw new Error(`the key service said ${res.status}${why ? `: ${why}` : ""}`);
    }
    return JSON.parse(text || "{}") as { data?: Record<string, any> };
  }
  private get k() { return encodeURIComponent(this.c.key); }
  async wrap(dek: Buffer, context: string): Promise<string> {
    const r = await this.call("POST", `transit/encrypt/${this.k}`, { plaintext: dek.toString("base64"), context: Buffer.from(context).toString("base64") });
    const ct = r.data?.ciphertext;
    if (typeof ct !== "string" || !ct.startsWith("vault:")) throw new Error("the key service didn't return a wrapped key");
    return ct;
  }
  async unwrap(wrapped: string, context: string): Promise<Buffer> {
    const r = await this.call("POST", `transit/decrypt/${this.k}`, { ciphertext: wrapped, context: Buffer.from(context).toString("base64") });
    const p = Buffer.from(String(r.data?.plaintext ?? ""), "base64");
    if (p.length !== 32) throw new Error("the key service returned a key of the wrong size");
    return p;
  }
  async rewrap(wrapped: string, context: string): Promise<string> {
    const r = await this.call("POST", `transit/rewrap/${this.k}`, { ciphertext: wrapped, context: Buffer.from(context).toString("base64") });
    return String(r.data?.ciphertext ?? wrapped);
  }
  async describe(): Promise<{ type: string; latestVersion: number; derived: boolean }> {
    const r = await this.call("GET", `transit/keys/${this.k}`);
    return { type: String(r.data?.type ?? ""), latestVersion: Number(r.data?.latest_version ?? 0), derived: !!r.data?.derived };
  }
}

/** AES-256-GCM blob: "SMK1" | DEK version (u32 BE) | 12-byte IV | 16-byte tag | ciphertext. */
export function encryptBlob(dek: Buffer, version: number, data: Buffer, aad: string): Buffer {
  const iv = randomBytes(12), head = Buffer.alloc(8);
  MAGIC.copy(head, 0); head.writeUInt32BE(version, 4);
  const c = createCipheriv("aes-256-gcm", dek, iv);
  c.setAAD(Buffer.concat([head, Buffer.from(aad)]));
  const ct = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([head, iv, c.getAuthTag(), ct]);
}
export function blobVersion(blob: Buffer): number {
  if (blob.length < 36 || !blob.subarray(0, 4).equals(MAGIC)) throw new Error("Not an encrypted SampMail blob");
  return blob.readUInt32BE(4);
}
export function decryptBlob(dek: Buffer, blob: Buffer, aad: string): Buffer {
  blobVersion(blob);
  const d = createDecipheriv("aes-256-gcm", dek, blob.subarray(8, 20));
  d.setAAD(Buffer.concat([blob.subarray(0, 8), Buffer.from(aad)]));
  d.setAuthTag(blob.subarray(20, 36));
  return Buffer.concat([d.update(blob.subarray(36)), d.final()]);
}

@Injectable()
export class OrgKeys {
  private cache = new Map<string, { dek: Buffer; until: number }>();
  constructor(private db: Db, @Inject(CONFIG) private config: Config, private access: AccessService, private audit: AuditService) {}

  private context(orgId: string, version: number) { return `sampmail-org:${orgId}:dek:${version}`; }
  private async settings(orgId: string, q: Queryable = this.db.pool) {
    return (await q.query("SELECT provider, vault_url, vault_key, vault_namespace, vault_token_enc FROM org_key_settings WHERE org_id = $1", [orgId])).rows[0] as
      { provider: KeyProvider; vault_url: string | null; vault_key: string | null; vault_namespace: string | null; vault_token_enc: string | null } | undefined;
  }
  vaultFor(orgId: string, s: { vault_url: string | null; vault_key: string | null; vault_namespace: string | null; vault_token_enc: string | null }) {
    return new VaultTransit({ url: s.vault_url!, key: s.vault_key!, namespace: s.vault_namespace, token: open(this.config.secretKey, s.vault_token_enc!, `vault-token:${orgId}`) });
  }

  private async wrapWith(orgId: string, provider: KeyProvider, vault: VaultTransit | null, dek: Buffer, version: number) {
    return provider === "sampmail" ? seal(this.config.secretKey, dek.toString("base64"), this.context(orgId, version)) : vault!.wrap(dek, this.context(orgId, version));
  }
  private async unwrapWith(orgId: string, row: { provider: KeyProvider; wrapped: string; version: number }, vault: VaultTransit | null) {
    if (row.provider === "sampmail") return Buffer.from(open(this.config.secretKey, row.wrapped, this.context(orgId, row.version)), "base64");
    if (!vault) throw new Error("the key service settings are missing");
    return vault.unwrap(row.wrapped, this.context(orgId, row.version));
  }

  private async noteResult(orgId: string, err: Error | null) {
    if (err) await this.db.query("UPDATE org_key_settings SET last_error = $2, last_error_at = now() WHERE org_id = $1", [orgId, err.message.slice(0, 500)]);
    else await this.db.query("UPDATE org_key_settings SET last_ok_at = now() WHERE org_id = $1 AND (last_ok_at IS NULL OR last_ok_at < now() - interval '1 minute')", [orgId]);
  }

  /** The DEK of a version (latest when omitted), creating the organisation's first key on first use. */
  async dek(orgId: string, version?: number): Promise<{ dek: Buffer; version: number }> {
    let row = (await this.db.query(
      `SELECT version, provider, wrapped FROM org_data_keys WHERE org_id = $1 ${version ? "AND version = $2" : ""} ORDER BY version DESC LIMIT 1`, version ? [orgId, version] : [orgId])).rows[0];
    if (!row && version) throw new KeyUnavailable(`key version ${version} no longer exists`);
    if (!row) row = await this.create(orgId);
    const hit = this.cache.get(`${orgId}:${row.version}`);
    if (hit && hit.until > Date.now()) return { dek: hit.dek, version: row.version };
    const s = row.provider === "vault" ? await this.settings(orgId) : null;
    try {
      const dek = await this.unwrapWith(orgId, row, s?.vault_url ? this.vaultFor(orgId, s) : null);
      this.cache.set(`${orgId}:${row.version}`, { dek, until: Date.now() + CACHE_MS });
      if (row.provider === "vault") await this.noteResult(orgId, null);
      return { dek, version: row.version };
    } catch (e) {
      if (row.provider === "vault") await this.noteResult(orgId, e as Error);
      throw new KeyUnavailable((e as Error).message);
    }
  }

  private async create(orgId: string) {
    return this.db.tx(async (q) => {
      await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org-dek:${orgId}`]);
      const have = (await q.query("SELECT version, provider, wrapped FROM org_data_keys WHERE org_id = $1 ORDER BY version DESC LIMIT 1", [orgId])).rows[0];
      if (have) return have;
      const s = await this.settings(orgId, q);
      const provider: KeyProvider = s?.provider ?? "sampmail";
      const dek = randomBytes(32);
      const wrapped = await this.wrapWith(orgId, provider, provider === "vault" ? this.vaultFor(orgId, s!) : null, dek, 1).catch((e: Error) => { throw new KeyUnavailable(e.message); });
      return (await q.query("INSERT INTO org_data_keys (org_id, version, provider, wrapped) VALUES ($1, 1, $2, $3) RETURNING version, provider, wrapped", [orgId, provider, wrapped])).rows[0];
    });
  }

  async encrypt(orgId: string, data: Buffer, aad: string): Promise<Buffer> {
    const { dek, version } = await this.dek(orgId);
    return encryptBlob(dek, version, data, `${orgId}:${aad}`);
  }
  async decrypt(orgId: string, blob: Buffer, aad: string): Promise<Buffer> {
    const { dek } = await this.dek(orgId, blobVersion(blob));
    return decryptBlob(dek, blob, `${orgId}:${aad}`);
  }

  forget(orgId: string) { for (const k of [...this.cache.keys()]) if (k.startsWith(`${orgId}:`)) this.cache.delete(k); }

  // ---- Management ----
  private async assertSafeVaultUrl(raw: string) {
    let u: URL;
    try { u = new URL(raw); } catch { throw new BadRequestException({ error: "invalid", fields: [{ field: "vaultUrl", problem: "Enter the key service's full address, like https://vault.example.com:8200." }] }); }
    if (u.username || u.password || u.search || (u.pathname !== "/" && u.pathname !== "")) throw new BadRequestException({ error: "invalid", fields: [{ field: "vaultUrl", problem: "Enter only the address (scheme, host and port), without a path, login or query." }] });
    if (this.config.allowPrivateKeyService) return;
    if (u.protocol !== "https:") throw new BadRequestException({ error: "invalid", fields: [{ field: "vaultUrl", problem: "The key service must use https://." }] });
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
    if (!addrs.length) throw new BadRequestException({ error: "invalid", fields: [{ field: "vaultUrl", problem: `Couldn't find ${host} in DNS.` }] });
    if (addrs.some(isPrivateAddress)) throw new BadRequestException({ error: "invalid", fields: [{ field: "vaultUrl", problem: "The key service is on a private network address SampMail can't reach. Publish it over https, limited to SampMail's addresses." }] });
  }

  private async guard(user: AuthUser, orgId: string) {
    await this.access.require(user, orgId, CAN.manageSecurity);
    if (!user.totpEnabled && user.ssoMfaOrgId !== orgId)
      throw new ForbiddenException({ error: "mfa_required", message: "Turn on two-step sign-in (MFA) for your account first. Encryption key settings need it." });
  }

  async status(user: AuthUser, orgId: string) {
    await this.guard(user, orgId);
    const s = (await this.db.query("SELECT provider, vault_url, vault_key, vault_namespace, last_ok_at, last_error, last_error_at, updated_at FROM org_key_settings WHERE org_id = $1", [orgId])).rows[0];
    const keys = (await this.db.query("SELECT version, provider, created_at FROM org_data_keys WHERE org_id = $1 ORDER BY version DESC", [orgId])).rows;
    const counts = (await this.db.query(
      `SELECT (SELECT count(*)::int FROM quarantine WHERE org_id = $1 AND content IS NOT NULL) AS quarantined`, [orgId])).rows[0];
    return {
      provider: (s?.provider ?? "sampmail") as KeyProvider,
      vault: s?.provider === "vault" ? { url: s.vault_url, key: s.vault_key, namespace: s.vault_namespace } : null,
      lastOkAt: s?.last_ok_at ?? null, lastError: s?.last_error ?? null, lastErrorAt: s?.last_error_at ?? null, updatedAt: s?.updated_at ?? null,
      versions: keys.map((k) => ({ version: k.version, provider: k.provider, createdAt: k.created_at })),
      protects: { quarantinedMessages: counts.quarantined },
      cacheMinutes: CACHE_MS / 60_000,
    };
  }

  /** Checks a Vault Transit key works for wrapping and unwrapping, without saving anything. */
  async test(user: AuthUser, orgId: string, b: VaultInput) {
    await this.guard(user, orgId);
    await this.assertSafeVaultUrl(b.vaultUrl);
    return this.probe(new VaultTransit({ url: b.vaultUrl, key: b.keyName, namespace: b.namespace ?? null, token: b.token }));
  }
  private async probe(v: VaultTransit) {
    const steps: { step: string; ok: boolean; detail: string }[] = [];
    try {
      const d = await v.describe().catch((e: Error) => ({ error: e.message }));
      if ("error" in d) steps.push({ step: "read key", ok: false, detail: `${d.error}. Reading the key's details is optional; give the token "read" on transit/keys/<name> to see its version here.` });
      else steps.push({ step: "read key", ok: true, detail: `Transit key of type ${d.type}, version ${d.latestVersion}${d.derived ? ", derived" : ""}.` });
      const sample = randomBytes(32);
      const w = await v.wrap(sample, "sampmail-key-test");
      steps.push({ step: "wrap", ok: true, detail: "The key service wrapped a test key." });
      const back = await v.unwrap(w, "sampmail-key-test");
      if (!back.equals(sample)) throw new Error("the unwrapped test key didn't match");
      steps.push({ step: "unwrap", ok: true, detail: "…and unwrapped it again correctly." });
      return { ok: true, steps };
    } catch (e) {
      steps.push({ step: steps.some((s) => s.step === "wrap") ? "unwrap" : "wrap", ok: false, detail: (e as Error).message });
      return { ok: false, steps };
    }
  }

  /**
   * Moves every key version to another provider: each DEK is unwrapped with the current provider and wrapped with
   * the new one. Data never needs re-encrypting. Needs the current key service to still answer.
   */
  async setProvider(user: AuthUser, orgId: string, b: ProviderInput, ip: string | null) {
    await this.guard(user, orgId);
    let next: VaultTransit | null = null;
    if (b.provider === "vault") {
      await this.assertSafeVaultUrl(b.vault!.vaultUrl);
      next = new VaultTransit({ url: b.vault!.vaultUrl, key: b.vault!.keyName, namespace: b.vault!.namespace ?? null, token: b.vault!.token });
      const p = await this.probe(next);
      if (!p.ok) throw new BadRequestException({ error: "key_test_failed", message: `The key service didn't pass the test: ${p.steps.filter((s) => !s.ok).map((s) => s.detail).join(" ")}`, steps: p.steps });
    }
    const cur = await this.settings(orgId);
    const curVault = cur?.provider === "vault" ? this.vaultFor(orgId, cur) : null;
    await this.db.tx(async (q) => {
      await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org-dek:${orgId}`]);
      const rows = (await q.query("SELECT version, provider, wrapped FROM org_data_keys WHERE org_id = $1 ORDER BY version", [orgId])).rows;
      for (const r of rows) {
        const dek = await this.unwrapWith(orgId, r, curVault).catch((e: Error) => { throw new KeyUnavailable(`can't unwrap key version ${r.version} with the current key service: ${e.message}`); });
        await q.query("UPDATE org_data_keys SET provider = $3, wrapped = $4 WHERE org_id = $1 AND version = $2", [orgId, r.version, b.provider, await this.wrapWith(orgId, b.provider, next, dek, r.version)]);
      }
      await q.query(
        `INSERT INTO org_key_settings (org_id, provider, vault_url, vault_key, vault_namespace, vault_token_enc, updated_by, last_ok_at, last_error, last_error_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now(), NULL, NULL)
         ON CONFLICT (org_id) DO UPDATE SET provider = EXCLUDED.provider, vault_url = EXCLUDED.vault_url, vault_key = EXCLUDED.vault_key, vault_namespace = EXCLUDED.vault_namespace,
           vault_token_enc = EXCLUDED.vault_token_enc, updated_by = EXCLUDED.updated_by, updated_at = now(), last_ok_at = now(), last_error = NULL, last_error_at = NULL`,
        [orgId, b.provider, b.vault?.vaultUrl ?? null, b.vault?.keyName ?? null, b.vault?.namespace ?? null, b.vault ? seal(this.config.secretKey, b.vault.token, `vault-token:${orgId}`) : null, user.id]);
      await this.audit.record({ orgId, actorId: user.id, action: "keys.provider_changed", detail: { provider: b.provider, vaultUrl: b.vault?.vaultUrl, keyName: b.vault?.keyName, versions: rows.length }, ip }, q);
    });
    this.forget(orgId);
    return this.status(user, orgId);
  }

  /** Replaces only the Vault token (tokens expire); checks the new one first. */
  async setToken(user: AuthUser, orgId: string, token: string, ip: string | null) {
    await this.guard(user, orgId);
    const s = await this.settings(orgId);
    if (s?.provider !== "vault") throw new BadRequestException({ error: "not_vault", message: "This organisation's keys are held by SampMail, so there's no token to replace." });
    const v = new VaultTransit({ url: s.vault_url!, key: s.vault_key!, namespace: s.vault_namespace, token });
    const row = (await this.db.query("SELECT version, provider, wrapped FROM org_data_keys WHERE org_id = $1 ORDER BY version DESC LIMIT 1", [orgId])).rows[0];
    if (row) await this.unwrapWith(orgId, row, v).catch((e: Error) => { throw new BadRequestException({ error: "key_test_failed", message: `The new token can't unwrap this organisation's key: ${e.message}` }); });
    await this.db.query("UPDATE org_key_settings SET vault_token_enc = $2, updated_by = $3, updated_at = now(), last_ok_at = now(), last_error = NULL WHERE org_id = $1",
      [orgId, seal(this.config.secretKey, token, `vault-token:${orgId}`), user.id]);
    await this.audit.record({ orgId, actorId: user.id, action: "keys.token_replaced", ip });
    this.forget(orgId);
    return this.status(user, orgId);
  }

  /**
   * Starts a new data key version: new data is encrypted with it, older data keeps its own version. With Vault, the
   * older wrapped keys are also re-wrapped with the Transit key's newest version (after a rotation in Vault).
   */
  async rotate(user: AuthUser, orgId: string, ip: string | null) {
    await this.guard(user, orgId);
    const s = await this.settings(orgId);
    const provider: KeyProvider = s?.provider ?? "sampmail";
    const vault = provider === "vault" ? this.vaultFor(orgId, s!) : null;
    const version = await this.db.tx(async (q) => {
      await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org-dek:${orgId}`]);
      const rows = (await q.query("SELECT version, wrapped, provider FROM org_data_keys WHERE org_id = $1 ORDER BY version", [orgId])).rows;
      if (vault) for (const r of rows) if (r.provider === "vault")
        await q.query("UPDATE org_data_keys SET wrapped = $3 WHERE org_id = $1 AND version = $2", [orgId, r.version, await vault.rewrap(r.wrapped, this.context(orgId, r.version)).catch((e: Error) => { throw new KeyUnavailable(e.message); })]);
      const v = (rows.at(-1)?.version ?? 0) + 1;
      const wrapped = await this.wrapWith(orgId, provider, vault, randomBytes(32), v).catch((e: Error) => { throw new KeyUnavailable(e.message); });
      await q.query("INSERT INTO org_data_keys (org_id, version, provider, wrapped) VALUES ($1,$2,$3,$4)", [orgId, v, provider, wrapped]);
      await this.audit.record({ orgId, actorId: user.id, action: "keys.rotated", detail: { version: v, provider }, ip }, q);
      return v;
    });
    this.forget(orgId);
    return { ...(await this.status(user, orgId)), rotatedTo: version };
  }
}

const VaultBody = z.object({
  vaultUrl: z.string().trim().max(300),
  keyName: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/, "Use the Transit key's name (letters, digits, - _ .)."),
  namespace: z.string().trim().max(200).optional().nullable(),
  token: z.string().trim().min(8, "Paste the token SampMail should use.").max(2000),
});
type VaultInput = z.infer<typeof VaultBody>;
const ProviderBody = z.discriminatedUnion("provider", [z.object({ provider: z.literal("sampmail") }), z.object({ provider: z.literal("vault"), vault: VaultBody })]);
type ProviderInput = { provider: KeyProvider; vault?: VaultInput };
const TokenBody = z.object({ token: z.string().trim().min(8).max(2000) });
const uuid = new ParseUUIDPipe();

@Controller("orgs/:orgId/security/keys")
export class KeysController {
  constructor(private k: OrgKeys) {}
  @Get() status(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string) { return this.k.status(u, o); }
  @Post("test") @HttpCode(200) test(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(VaultBody)) b: VaultInput) { return this.k.test(u, o, b); }
  @Put() setProvider(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(ProviderBody)) b: ProviderInput, @Req() r: Request) { return this.k.setProvider(u, o, b, clientIp(r)); }
  @Put("token") setToken(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Body(new Zod(TokenBody)) b: z.infer<typeof TokenBody>, @Req() r: Request) { return this.k.setToken(u, o, b.token, clientIp(r)); }
  @Post("rotate") @HttpCode(200) rotate(@CurrentUser() u: AuthUser, @Param("orgId", uuid) o: string, @Req() r: Request) { return this.k.rotate(u, o, clientIp(r)); }
}
