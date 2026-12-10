import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import pg from "pg";
import { CONFIG, type Config } from "../config.js";

export type Queryable = Pick<pg.PoolClient, "query">;

@Injectable()
export class Db implements OnModuleDestroy {
  readonly pool: pg.Pool;
  constructor(@Inject(CONFIG) config: Config) {
    this.pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.dbPoolMax ?? 20 });
  }

  query<R extends pg.QueryResultRow = any>(text: string, params: unknown[] = []) {
    return this.pool.query<R>(text, params);
  }

  async one<R extends pg.QueryResultRow = any>(text: string, params: unknown[] = []): Promise<R | undefined> {
    return (await this.pool.query<R>(text, params)).rows[0];
  }

  /** Run fn in a transaction; rolls back on any error. */
  async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
