import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { Db } from "../db/db.service.js";
import { AiCallError, AiModels, embedLabel } from "./models.js";
import { chunkArticle } from "./ai.js";
import { EmployeesService } from "./employees.js";
import { EvalService } from "./evals.js";

/**
 * Background AI work, on every API server (claims use SKIP LOCKED, so servers share it): turning knowledge base
 * passages into vectors for meaning search, AI employees answering shared inbox mail, and model evaluation runs.
 */
@Injectable()
export class AiWorker implements OnModuleDestroy {
  private log = new Logger("AiWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private db: Db, private models: AiModels, private employees: EmployeesService, private evals: EvalService) {}

  start(intervalMs = 3000) { this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), intervalMs); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /** One round of each kind of work. Returns how many things were done. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let n = 0;
    try {
      n += await this.index();
      for (let i = 0; i < 20 && (await this.employees.step()); i++) n++;
      for (let i = 0; i < 10 && (await this.evals.step()); i++) n++;
      return n;
    } finally { this.running = false; }
  }

  /** Splits articles saved before meaning search existed, then embeds passages that have no vector for the current model. */
  async index(): Promise<number> {
    const m = await this.models.resolve("embedding");
    if (!m) return 0;
    const label = embedLabel(m);
    const missing = (await this.db.query(
      "SELECT a.id, a.org_id, a.title, a.body FROM kb_articles a WHERE NOT EXISTS (SELECT 1 FROM kb_chunks c WHERE c.article_id = a.id) LIMIT 50")).rows;
    for (const a of missing) {
      await this.db.query(
        "INSERT INTO kb_chunks (article_id, org_id, seq, text) SELECT $1, $2, i - 1, t FROM unnest($3::text[]) WITH ORDINALITY AS x(t, i) ON CONFLICT DO NOTHING",
        [a.id, a.org_id, chunkArticle(a.title, a.body)]);
    }
    const rows = await this.db.tx(async (c) => {
      const r = (await c.query(
        `SELECT id, org_id, text FROM kb_chunks WHERE (embedding IS NULL OR embed_model IS DISTINCT FROM $1) AND next_try_at <= now()
          ORDER BY next_try_at, id LIMIT 32 FOR UPDATE SKIP LOCKED`, [label])).rows as { id: string; org_id: string; text: string }[];
      if (r.length) await c.query("UPDATE kb_chunks SET next_try_at = now() + interval '2 minutes' WHERE id = ANY($1)", [r.map((x) => x.id)]);
      return r;
    });
    if (!rows.length) return 0;
    const started = Date.now();
    try {
      const { vectors } = await this.models.embed(m, rows.map((r) => r.text));
      await this.db.tx(async (c) => {
        for (const [i, r] of rows.entries()) {
          await c.query("UPDATE kb_chunks SET embedding = $2::real[], embed_model = $3, embedded_at = now(), attempts = 0, error = NULL, next_try_at = now() WHERE id = $1", [r.id, vectors[i], label]);
        }
      });
      for (const org of new Set(rows.map((r) => r.org_id))) {
        await this.db.query("INSERT INTO ai_requests (org_id, task, model, model_id, ms, ok) VALUES ($1, 'embed', $2, $3, $4, true)", [org, m.model, m.id, Date.now() - started]);
      }
      return rows.length;
    } catch (e) {
      const why = e instanceof AiCallError ? e.message : (e as Error).message;
      this.log.warn(`Indexing for meaning search failed, will retry: ${why}`);
      await this.db.query(
        "UPDATE kb_chunks SET attempts = attempts + 1, error = $2, next_try_at = now() + make_interval(secs => least(3600, 30 * power(2, attempts))) WHERE id = ANY($1)",
        [rows.map((r) => r.id), why.slice(0, 200)]);
      return 0;
    }
  }
}
