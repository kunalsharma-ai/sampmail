import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Db } from "../db/db.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CONFIG, HOSTED_AI, type Config } from "../config.js";
import { clientIp, CurrentUser, type AuthUser } from "../common/auth.js";
import { Zod } from "../common/zod.js";
import { open, seal } from "../crypto/secretbox.js";
import { PlatformAccess } from "../platform/staff.js";

/**
 * The model registry: SampMail's own model servers, by kind. "chat" models write, "embedding" models turn text into
 * vectors for knowledge search by meaning, and "vision" models read pictures. Every server speaks the OpenAI-compatible
 * API that vLLM serves. Models come from two places: the server settings (AI_BASE_URL/AI_MODEL and the optional
 * AI_EMBEDDING_* and AI_VISION_* settings) and models the platform team adds in Super Admin → AI models. Hosted AI
 * services are refused in both.
 */

export type Kind = "chat" | "embedding" | "vision";
export interface ModelRef { id: string | null; name: string; kind: Kind; baseUrl: string; model: string; apiKey: string | null; source: "registry" | "server" }
export interface ChatResult { text: string; usage: { prompt_tokens?: number; completion_tokens?: number } | null; ms: number }
type Content = string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[];
export type ChatMessage = { role: "system" | "user" | "assistant"; content: Content };

/** A model server didn't give a usable answer. `kind` says why, for logs and for the person. */
export class AiCallError extends Error {
  constructor(public kind: "timeout" | "unreachable" | "http" | "empty", public status: number | null, public usage: ChatResult["usage"] = null) { super(`model server: ${kind}${status ? ` ${status}` : ""}`); }
}

const TTL_MS = 5_000;
/** Label stored with each embedding, so switching the embedding model re-indexes the knowledge base. */
export const embedLabel = (m: ModelRef) => `${m.id ?? "server"}:${m.model}`;

export function checkModelUrl(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { return "Enter the model server's address, like http://gpu1.internal:8000/v1."; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "Use an http:// or https:// address.";
  if (u.username || u.password) return "Put the key in the API key field, not in the address.";
  if (HOSTED_AI.test(u.hostname)) return "Only SampMail's own model servers can be used, not a hosted AI service.";
  return null;
}

@Injectable()
export class AiModels {
  private cache: { at: number; rows: ModelRef[] & { isDefault?: boolean }[]; defaults: Map<Kind, string> } | null = null;
  constructor(private db: Db, @Inject(CONFIG) private config: Config) {}

  get timeoutMs() { return this.config.ai?.timeoutMs ?? 60_000; }
  get monthlyRequests() { return this.config.ai?.monthlyRequests ?? 2000; }
  forget() { this.cache = null; }

  serverModels(): ModelRef[] {
    const ai = this.config.ai;
    if (!ai) return [];
    const out: ModelRef[] = [{ id: null, name: ai.model, kind: "chat", baseUrl: ai.baseUrl, model: ai.model, apiKey: ai.apiKey, source: "server" }];
    if (ai.embedding) out.push({ id: null, name: ai.embedding.model, kind: "embedding", ...ai.embedding, source: "server" });
    if (ai.vision) out.push({ id: null, name: ai.vision.model, kind: "vision", ...ai.vision, source: "server" });
    return out;
  }

  private async registry() {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache;
    const rows = (await this.db.query("SELECT id, name, kind, base_url, served_model, api_key_enc, is_default FROM ai_models WHERE enabled ORDER BY created_at")).rows;
    const defaults = new Map<Kind, string>();
    const refs = rows.map((r) => {
      if (r.is_default) defaults.set(r.kind, r.id);
      return { id: r.id, name: r.name, kind: r.kind, baseUrl: r.base_url, model: r.served_model, apiKey: r.api_key_enc ? open(this.config.secretKey, r.api_key_enc, `ai-model:${r.id}`) : null, source: "registry" as const };
    });
    this.cache = { at: Date.now(), rows: refs, defaults };
    return this.cache;
  }

  /**
   * The model to use for a kind of work: the one asked for (an app's or AI employee's choice) if it's still on, else the
   * platform team's default, else the server settings, else any model of that kind.
   */
  async resolve(kind: Kind, id?: string | null): Promise<ModelRef | null> {
    const r = await this.registry();
    if (id) { const m = r.rows.find((x) => x.id === id && x.kind === kind); if (m) return m; }
    const def = r.defaults.get(kind);
    if (def) return r.rows.find((x) => x.id === def)!;
    return this.serverModels().find((m) => m.kind === kind) ?? r.rows.find((x) => x.kind === kind) ?? null;
  }

  /** What organisations may choose from (no addresses or keys). */
  async choices() {
    const out: { id: string | null; name: string; kind: Kind; isDefault: boolean }[] = [];
    for (const kind of ["chat", "embedding", "vision"] as Kind[]) {
      const d = await this.resolve(kind);
      const r = await this.registry();
      for (const m of [...this.serverModels().filter((s) => s.kind === kind), ...r.rows.filter((x) => x.kind === kind)]) {
        out.push({ id: m.id, name: m.name, kind, isDefault: !!d && d.id === m.id && d.model === m.model });
      }
    }
    return out;
  }

  private headers(m: ModelRef) { return { "content-type": "application/json", ...(m.apiKey ? { authorization: `Bearer ${m.apiKey}` } : {}) }; }

  private async post(m: ModelRef, path: string, body: unknown, timeoutMs = this.timeoutMs) {
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(`${m.baseUrl}${path}`, { method: "POST", headers: this.headers(m), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new AiCallError((e as Error).name === "TimeoutError" ? "timeout" : "unreachable", null);
    }
    const data = await res.json().catch(() => null) as any;
    return { res, data, ms: Date.now() - started };
  }

  /** `schema`: a JSON schema the answer must follow, or "any" for any JSON object. */
  async chat(m: ModelRef, b: { messages: ChatMessage[]; maxTokens: number; temperature: number; schema?: Record<string, unknown> | "any" }): Promise<ChatResult> {
    const { res, data, ms } = await this.post(m, "/chat/completions", {
      model: m.model, messages: b.messages, max_tokens: b.maxTokens, temperature: b.temperature, stream: false,
      // vLLM's structured output: the answer is guaranteed to parse as JSON of this shape.
      ...(b.schema === "any" ? { response_format: { type: "json_object" } } : b.schema ? { response_format: { type: "json_schema", json_schema: { name: "answer", schema: b.schema, strict: true } } } : {}),
    });
    const text = typeof data?.choices?.[0]?.message?.content === "string" ? data.choices[0].message.content.trim() : "";
    if (!res.ok) throw new AiCallError("http", res.status, data?.usage ?? null);
    if (!text) throw new AiCallError("empty", res.status, data?.usage ?? null);
    return { text, usage: data?.usage ?? null, ms };
  }

  /** Vectors for the texts, normalised to length 1 (so a dot product is the cosine similarity). */
  async embed(m: ModelRef, input: string[]): Promise<{ vectors: number[][]; ms: number }> {
    const { res, data, ms } = await this.post(m, "/embeddings", { model: m.model, input });
    const rows = Array.isArray(data?.data) ? [...data.data].sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0)) : null;
    if (!res.ok) throw new AiCallError("http", res.status);
    if (!rows || rows.length !== input.length || !rows.every((r: any) => Array.isArray(r.embedding) && r.embedding.length > 0)) throw new AiCallError("empty", res.status);
    return { vectors: rows.map((r: any) => normalise(r.embedding as number[])), ms };
  }

  /** Asks the server which models it serves, and whether this one is among them. */
  async check(m: ModelRef) {
    const started = Date.now();
    try {
      const res = await fetch(`${m.baseUrl}/models`, { headers: this.headers(m), signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10_000)) });
      const data = await res.json().catch(() => null) as { data?: { id: string }[] } | null;
      if (res.status === 401 || res.status === 403) return { ok: false, detail: "The server refused the API key." };
      if (!res.ok) return { ok: false, detail: `The server answered ${res.status}.` };
      const served = (data?.data ?? []).map((x) => x.id);
      if (!served.includes(m.model)) return { ok: false, detail: `Connected, but it doesn't serve "${m.model}". It serves: ${served.join(", ") || "nothing"}.` };
      return { ok: true, detail: `Connected in ${Date.now() - started} ms; serves ${m.model}.` };
    } catch (e) {
      return { ok: false, detail: (e as Error).name === "TimeoutError" ? "No answer within 10 seconds." : "Can't reach the server at that address." };
    }
  }
}

export function normalise(v: number[]) {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

// Super Admin → AI models -------------------------------------------------------------------------------------------

const ModelBody = z.object({
  name: z.string().trim().min(2, "Give the model a name people will recognise.").max(80),
  kind: z.enum(["chat", "embedding", "vision"]),
  baseUrl: z.string().trim().max(300).transform((s) => s.replace(/\/+$/, "")).superRefine((s, ctx) => { const p = checkModelUrl(s); if (p) ctx.addIssue({ code: "custom", message: p }); }),
  model: z.string().trim().min(1, "Enter the name the server serves it as (vLLM's --served-model-name).").max(200),
  apiKey: z.string().max(500).optional(),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  contextTokens: z.number().int().min(512).max(10_000_000).nullable().optional(),
  notes: z.string().max(2000).default(""),
});

@Injectable()
export class AiRegistryService {
  constructor(private db: Db, private models: AiModels, private audit: AuditService, @Inject(CONFIG) private config: Config, private staff: PlatformAccess) {}

  async list(user: AuthUser) {
    await this.staff.require(user, "platform.infrastructure");
    const rows = (await this.db.query(
      `SELECT m.id, m.name, m.kind, m.base_url, m.served_model AS model, m.api_key_enc IS NOT NULL AS has_key, m.enabled, m.is_default,
              m.context_tokens, m.notes, m.last_check_at, m.last_check_ok, m.last_check_detail, m.updated_at,
              (SELECT count(*)::int FROM ai_requests r WHERE r.model_id = m.id AND r.created_at > now() - interval '30 days') AS requests30,
              (SELECT round(avg(ms))::int FROM ai_requests r WHERE r.model_id = m.id AND r.ok AND r.created_at > now() - interval '30 days') AS avg_ms30
         FROM ai_models m ORDER BY m.kind, m.created_at`)).rows;
    const defaults = { chat: await this.models.resolve("chat"), embedding: await this.models.resolve("embedding"), vision: await this.models.resolve("vision") };
    const server = this.models.serverModels().map((m) => ({ kind: m.kind, name: m.name, model: m.model, baseUrl: m.baseUrl, isDefault: defaults[m.kind]?.source === "server" && defaults[m.kind]?.model === m.model }));
    return { models: rows, server, defaults: Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, v ? { id: v.id, name: v.name, source: v.source } : null])) };
  }

  async save(user: AuthUser, id: string | null, b: z.infer<typeof ModelBody>, ip: string | null) {
    await this.staff.require(user, "platform.infrastructure");
    const out = await this.db.tx(async (c) => {
      if (b.isDefault && b.enabled) await c.query("UPDATE ai_models SET is_default = false WHERE kind = $1 AND is_default AND id IS DISTINCT FROM $2", [b.kind, id]);
      const row = id
        ? (await c.query(
            `UPDATE ai_models SET name = $2, kind = $3, base_url = $4, served_model = $5, enabled = $6, is_default = $7 AND $6, context_tokens = $8, notes = $9, updated_at = now(),
                    last_check_at = CASE WHEN base_url = $4 AND served_model = $5 THEN last_check_at END,
                    last_check_ok = CASE WHEN base_url = $4 AND served_model = $5 THEN last_check_ok END,
                    last_check_detail = CASE WHEN base_url = $4 AND served_model = $5 THEN last_check_detail END
              WHERE id = $1 RETURNING id`, [id, b.name, b.kind, b.baseUrl, b.model, b.enabled, b.isDefault, b.contextTokens ?? null, b.notes])).rows[0]
        : (await c.query(
            "INSERT INTO ai_models (name, kind, base_url, served_model, enabled, is_default, context_tokens, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6 AND $5,$7,$8,$9) RETURNING id",
            [b.name, b.kind, b.baseUrl, b.model, b.enabled, b.isDefault, b.contextTokens ?? null, b.notes, user.id])).rows[0];
      if (!row) throw new NotFoundException({ error: "not_found", message: "Model not found." });
      // The key is sealed with the model's id; blank clears it, leaving it out keeps it.
      if (b.apiKey !== undefined) await c.query("UPDATE ai_models SET api_key_enc = $2 WHERE id = $1", [row.id, b.apiKey ? seal(this.config.secretKey, b.apiKey, `ai-model:${row.id}`) : null]);
      return row.id as string;
    });
    this.models.forget();
    await this.audit.record({ orgId: null, actorId: user.id, action: id ? "platform.ai_model_updated" : "platform.ai_model_added", target: `${b.name} (${b.kind})`, ip });
    return { id: out, ...(await this.list(user)) };
  }

  async remove(user: AuthUser, id: string, ip: string | null) {
    await this.staff.require(user, "platform.infrastructure");
    const m = await this.db.one("DELETE FROM ai_models WHERE id = $1 RETURNING name, kind", [id]);
    if (!m) throw new NotFoundException({ error: "not_found", message: "Model not found." });
    this.models.forget();
    await this.audit.record({ orgId: null, actorId: user.id, action: "platform.ai_model_removed", target: `${m.name} (${m.kind})`, ip });
    return this.list(user);
  }

  async check(user: AuthUser, id: string) {
    await this.staff.require(user, "platform.infrastructure");
    const r = await this.db.one("SELECT id, name, kind, base_url, served_model, api_key_enc FROM ai_models WHERE id = $1", [id]);
    if (!r) throw new NotFoundException({ error: "not_found", message: "Model not found." });
    const ref: ModelRef = { id: r.id, name: r.name, kind: r.kind, baseUrl: r.base_url, model: r.served_model, apiKey: r.api_key_enc ? open(this.config.secretKey, r.api_key_enc, `ai-model:${r.id}`) : null, source: "registry" };
    const res = await this.models.check(ref);
    await this.db.query("UPDATE ai_models SET last_check_at = now(), last_check_ok = $2, last_check_detail = $3 WHERE id = $1", [id, res.ok, res.detail]);
    return res;
  }

  async checkServer(user: AuthUser, kind: Kind) {
    await this.staff.require(user, "platform.infrastructure");
    const m = this.models.serverModels().find((x) => x.kind === kind);
    if (!m) throw new BadRequestException({ error: "not_configured", message: "No model of that kind is set in the server settings." });
    return this.models.check(m);
  }
}

const uuid = new ParseUUIDPipe();

@Controller("platform/ai/models")
export class AiRegistryController {
  constructor(private reg: AiRegistryService) {}
  @Get() list(@CurrentUser() u: AuthUser) { return this.reg.list(u); }
  @Post() create(@CurrentUser() u: AuthUser, @Body(new Zod(ModelBody)) b: z.infer<typeof ModelBody>, @Req() r: Request) { return this.reg.save(u, null, b, clientIp(r)); }
  @Put(":id") update(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Body(new Zod(ModelBody)) b: z.infer<typeof ModelBody>, @Req() r: Request) { return this.reg.save(u, id, b, clientIp(r)); }
  @Delete(":id") remove(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string, @Req() r: Request) { return this.reg.remove(u, id, clientIp(r)); }
  @Post(":id/check") @HttpCode(200) check(@CurrentUser() u: AuthUser, @Param("id", uuid) id: string) { return this.reg.check(u, id); }
  @Post("server/:kind/check") @HttpCode(200) checkServer(@CurrentUser() u: AuthUser, @Param("kind") k: string) {
    if (!["chat", "embedding", "vision"].includes(k)) throw new BadRequestException({ error: "invalid_request", message: "Kind is chat, embedding or vision." });
    return this.reg.checkServer(u, k as Kind);
  }
}
