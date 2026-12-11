import { type CounterState, type RateLimitStore } from '../src/middleware/rate-limit.store.js';

/**
 * An in-memory RateLimitStore for tests that must run WITHOUT any database. It reproduces the contract of PostgresRateLimitStore:
 * a FIXED window per key (the first hit starts it, later hits never extend it), hit returns the count including itself, release never goes below 0 and only
 * while the window is live, clear deletes. Time is a controllable clock, so "the block has expired" is a statement, not a sleep.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly rows = new Map<string, { count: number; expiresAt: number }>();
  /** Milliseconds; tests advance it with advance(). */
  now = 1_000_000;
  /** Every key that was ever hit, in order (to prove which namespaces were touched). */
  readonly hitKeys: string[] = [];
  /** When set, any call whose key matches throws (simulates PostgreSQL being unavailable for that limiter). */
  failWhen: ((operation: string, key: string) => boolean) | null = null;
  /** When set, hit() never settles for matching keys (a hung store). */
  hangWhen: ((operation: string, key: string) => boolean) | null = null;
  calls = 0;

  advance(ms: number): void { this.now += ms; }

  private async guard(operation: string, key: string): Promise<void> {
    this.calls++;
    if (this.hangWhen?.(operation, key)) await new Promise<never>(() => undefined);
    if (this.failWhen?.(operation, key)) throw new Error('connect ECONNREFUSED (simulated store outage)');
  }

  private live(key: string) {
    const row = this.rows.get(key);
    return row && row.expiresAt > this.now ? row : undefined;
  }

  async hit(key: string, windowMs: number): Promise<CounterState> {
    await this.guard('hit', key);
    this.hitKeys.push(key);
    let row = this.live(key);
    if (row) row.count++;
    else { row = { count: 1, expiresAt: this.now + windowMs }; this.rows.set(key, row); }
    return { count: row.count, retryAfterSeconds: Math.max(1, Math.ceil((row.expiresAt - this.now) / 1000)) };
  }

  async peek(key: string): Promise<CounterState | null> {
    await this.guard('peek', key);
    const row = this.live(key);
    return row ? { count: row.count, retryAfterSeconds: Math.max(1, Math.ceil((row.expiresAt - this.now) / 1000)) } : null;
  }

  async release(key: string): Promise<void> {
    await this.guard('release', key);
    const row = this.live(key);
    if (row) row.count = Math.max(0, row.count - 1);
  }

  async clear(key: string): Promise<void> {
    await this.guard('clear', key);
    this.rows.delete(key);
  }

  async cleanupExpired(): Promise<number> { return 0; }

  /** The live count of a key whose name starts with `prefix` (tests look keys up by namespace, never by identifier). */
  countsByPrefix(prefix: string): number[] {
    return [...this.rows.entries()].filter(([k, r]) => k.startsWith(prefix) && r.expiresAt > this.now).map(([, r]) => r.count);
  }

  keys(): string[] { return [...this.rows.keys()]; }
}
