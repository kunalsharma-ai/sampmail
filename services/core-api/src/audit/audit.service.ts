import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { Db, type Queryable } from "../db/db.service.js";

export interface AuditInput { orgId?: string | null; actorId?: string | null; action: string; target?: string | null; detail?: Record<string, unknown>; ip?: string | null }

/** Canonical JSON (sorted keys) so the hash doesn't depend on key order. */
function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  // Keys whose value is undefined are dropped, as PostgreSQL's jsonb drops them, so the stored row hashes the same.
  return `{${Object.keys(v as object).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function eventHash(prev: Buffer | null, e: { org_id: string | null; actor_id: string | null; action: string; target: string | null; detail: unknown; at: string }): Buffer {
  return createHash("sha256").update(prev ?? Buffer.alloc(0)).update(canonical(e)).digest();
}

@Injectable()
export class AuditService {
  constructor(private db: Db) {}

  /** Appends an event, chained to the previous event of the same organisation (or the platform chain when orgId is null). */
  async record(e: AuditInput, q: Queryable = this.db.pool): Promise<void> {
    const orgId = e.orgId ?? null;
    // Lock per chain so two concurrent writers can't both chain to the same previous row.
    await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`audit:${orgId ?? "platform"}`]);
    const prev = (await q.query("SELECT hash FROM audit_events WHERE org_id IS NOT DISTINCT FROM $1 ORDER BY id DESC LIMIT 1", [orgId])).rows[0]?.hash ?? null;
    const at = new Date().toISOString();
    const row = { org_id: orgId, actor_id: e.actorId ?? null, action: e.action, target: e.target ?? null, detail: e.detail ?? {}, at };
    await q.query(
      "INSERT INTO audit_events (org_id, actor_id, action, target, detail, ip, at, prev_hash, hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [orgId, row.actor_id, row.action, row.target, row.detail, e.ip ?? null, at, prev, eventHash(prev, row)],
    );
  }

  async list(orgId: string, limit = 100) {
    const r = await this.db.query(
      `SELECT a.id, a.action, a.target, a.detail, a.ip, a.at, u.email AS actor
         FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id
        WHERE a.org_id = $1 ORDER BY a.id DESC LIMIT $2`, [orgId, limit]);
    return r.rows.map((x) => ({ ...x, id: String(x.id) }));
  }

  /** Recomputes the chain. Returns the id of the first broken event, or null when intact. */
  async verify(orgId: string | null): Promise<string | null> {
    const r = await this.db.query(
      "SELECT id, org_id, actor_id, action, target, detail, at, prev_hash, hash FROM audit_events WHERE org_id IS NOT DISTINCT FROM $1 ORDER BY id", [orgId]);
    let prev: Buffer | null = null;
    for (const x of r.rows) {
      const want = eventHash(prev, { org_id: x.org_id, actor_id: x.actor_id, action: x.action, target: x.target, detail: x.detail, at: new Date(x.at).toISOString() });
      const linked = prev === null ? x.prev_hash === null : x.prev_hash !== null && prev.equals(x.prev_hash);
      if (!linked || !want.equals(x.hash)) return String(x.id);
      prev = x.hash;
    }
    return null;
  }
}
