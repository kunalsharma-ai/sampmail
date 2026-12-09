import { HttpException, HttpStatus, Logger, type OnModuleDestroy } from "@nestjs/common";
import { Redis } from "ioredis";

/**
 * Counters for wrong passwords and request floods, shared by every API server when REDIS_URL is set (otherwise each
 * server counts on its own, which is fine for one server). Windows are fixed: they start at the first hit and last
 * `windowMs`. If Redis stops answering, counting carries on in this server's memory until it's back, so sign-in keeps
 * working and attempts are still limited.
 */
export abstract class Throttle {
  abstract readonly kind: "memory" | "redis";
  /** Adds one and returns the count in the current window. */
  abstract hit(key: string, windowMs: number): Promise<number>;
  abstract count(key: string): Promise<number>;
  abstract clear(key: string): Promise<void>;
  /** Is the shared store reachable? (Always true for memory.) */
  abstract healthy(): Promise<boolean>;

  /** Refuses with 429 once `max` hits are already in the window. */
  async check(key: string, max: number, message: string) {
    if ((await this.count(key)) >= max) throw new HttpException({ error: "too_many_attempts", message }, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** Counts this request and refuses with 429 past `max` in the window: for floods of requests, not wrong passwords. */
  async limit(key: string, max: number, windowMs: number, message = "Too many requests from your network. Wait a few minutes and try again.") {
    if ((await this.hit(key, windowMs)) > max) throw new HttpException({ error: "rate_limited", message }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

export class MemoryThrottle extends Throttle {
  readonly kind: "memory" | "redis" = "memory";
  private m = new Map<string, { n: number; until: number }>();
  private sweepAt = 0;

  private live(key: string) {
    const now = Date.now();
    if (now > this.sweepAt) { for (const [k, v] of this.m) if (v.until <= now) this.m.delete(k); this.sweepAt = now + 60_000; }
    const e = this.m.get(key);
    return e && e.until > now ? e : undefined;
  }
  async hit(key: string, windowMs: number) {
    const e = this.live(key);
    if (e) { e.n += 1; return e.n; }
    this.m.set(key, { n: 1, until: Date.now() + windowMs });
    return 1;
  }
  async count(key: string) { return this.live(key)?.n ?? 0; }
  async clear(key: string) { this.m.delete(key); }
  async healthy() { return true; }
}

// INCR and set the expiry on the first hit, in one step, so a crash can't leave a counter that never expires.
const HIT = "local n = redis.call('INCR', KEYS[1]) if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end return n";

export class RedisThrottle extends Throttle implements OnModuleDestroy {
  readonly kind: "memory" | "redis" = "redis";
  private redis: Redis;
  private fallback = new MemoryThrottle();
  private log = new Logger("Throttle");
  private warned = 0;

  constructor(url: string, private prefix = "sampmail:throttle:") {
    super();
    this.redis = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 1000 });
    this.redis.on("error", (e) => this.warn(e));
  }

  private warn(e: unknown) {
    if (Date.now() - this.warned > 60_000) { this.warned = Date.now(); this.log.warn(`Redis isn't answering (${(e as Error).message}); counting in this server's memory until it's back.`); }
  }
  private async attempt<T>(fn: () => Promise<T>, local: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) { this.warn(e); return local(); }
  }

  hit(key: string, windowMs: number) {
    return this.attempt(async () => Number(await this.redis.eval(HIT, 1, this.prefix + key, String(windowMs))), () => this.fallback.hit(key, windowMs));
  }
  count(key: string) {
    return this.attempt(async () => Number((await this.redis.get(this.prefix + key)) ?? 0), () => this.fallback.count(key));
  }
  async clear(key: string) {
    await this.fallback.clear(key);
    await this.attempt(async () => void (await this.redis.del(this.prefix + key)), async () => undefined);
  }
  async healthy() {
    try { return (await this.redis.ping()) === "PONG"; } catch { return false; }
  }
  async onModuleDestroy() { this.redis.disconnect(); }
}
