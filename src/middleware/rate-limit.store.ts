import { type PrismaClient } from '@prisma/client';

// ---------------------------------------------------------------------------
// The shared (PostgreSQL) store of the rate limiter. Algorithm: FIXED WINDOW. One row per counter key holds the count and the instant the
// window ends. Every operation is ONE SQL statement with bound parameters (no SQL is built from values):
//
//   hit   INSERT ... ON CONFLICT ("key") DO UPDATE ... RETURNING. The row is created at 1, incremented, or - when its window has ended -
//         restarted at 1 with a new window, all in one atomic statement. Concurrent hits on one key serialise on the row lock, so N parallel
//         requests receive the counts 1..N exactly once each, from any number of API instances.
//   peek  a plain SELECT: reads a live counter without writing (so "count failures only" policies can check before they count).
//   cleanupExpired  deletes expired rows in batches (FOR UPDATE SKIP LOCKED: several instances can clean at once without waiting for each other).
//
// Time is the DATABASE's clock (now()), never the application's, so API instances with skewed clocks agree on every window.
// A fixed window admits up to 2 x the limit across a window boundary; that is the documented trade-off of the algorithm (cheap, one row per key).
// ---------------------------------------------------------------------------

export interface CounterState {
  /** The count in the current window, including the hit just made (for `hit`). */
  count: number;
  /** Whole seconds until the window ends, rounded up, at least 1. */
  retryAfterSeconds: number;
}

export interface RateLimitStore {
  hit(key: string, windowMs: number): Promise<CounterState>;
  /** The live counter of `key`, or null when it has none (never hit, or its window ended). Writes nothing. */
  peek(key: string): Promise<CounterState | null>;
  /** Delete up to `limit` expired counters. Returns how many were deleted. */
  cleanupExpired(limit?: number): Promise<number>;
}

type Db = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

const MAX_KEY_LENGTH = 200;
export const DEFAULT_CLEANUP_BATCH = 1_000;

interface Row { count: number; retry_after: number }

function assertKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) throw new Error('Invalid rate-limit key');
}

export class PostgresRateLimitStore implements RateLimitStore {
  constructor(private readonly db: Db) {}

  async hit(key: string, windowMs: number): Promise<CounterState> {
    assertKey(key);
    if (!Number.isFinite(windowMs) || windowMs < 1) throw new Error('Invalid rate-limit window');
    const seconds = windowMs / 1000;
    // The window is anchored to now() TRUNCATED to milliseconds (the column keeps milliseconds): the stored end is then exactly start + window, so the
    // Retry-After of a fresh window is exactly the window (rounding a microsecond now() up to the next millisecond could otherwise add one second).
    const rows = await this.db.$queryRaw<Row[]>`
      INSERT INTO "rate_limit_counters" AS c ("key", "count", "expiresAt")
      VALUES (${key}, 1, date_trunc('milliseconds', now()) + make_interval(secs => ${seconds}::double precision))
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN c."expiresAt" <= now() THEN 1 ELSE c."count" + 1 END,
        "expiresAt" = CASE WHEN c."expiresAt" <= now() THEN date_trunc('milliseconds', now()) + make_interval(secs => ${seconds}::double precision) ELSE c."expiresAt" END
      RETURNING c."count"::int AS "count", GREATEST(1, ceil(extract(epoch FROM (c."expiresAt" - date_trunc('milliseconds', now())))))::int AS "retry_after"`;
    const row = rows[0];
    if (!row) throw new Error('Rate-limit store returned no row');
    return { count: row.count, retryAfterSeconds: row.retry_after };
  }

  async peek(key: string): Promise<CounterState | null> {
    assertKey(key);
    const rows = await this.db.$queryRaw<Row[]>`
      SELECT "count"::int AS "count", GREATEST(1, ceil(extract(epoch FROM ("expiresAt" - now()))))::int AS "retry_after"
      FROM "rate_limit_counters" WHERE "key" = ${key} AND "expiresAt" > now()`;
    const row = rows[0];
    return row ? { count: row.count, retryAfterSeconds: row.retry_after } : null;
  }

  async cleanupExpired(limit: number = DEFAULT_CLEANUP_BATCH): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Invalid cleanup batch size');
    return this.db.$executeRaw`
      DELETE FROM "rate_limit_counters" WHERE "key" IN (
        SELECT "key" FROM "rate_limit_counters" WHERE "expiresAt" <= now() ORDER BY "expiresAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)`;
  }
}

export interface CleanupHandle { stop(): void }

/**
 * Remove expired counters on a timer. Every API instance may run this: the batches use SKIP LOCKED, so they never wait for or double-delete each other.
 * The timer is unref'd (it never keeps the process alive) and a failure is logged, never thrown (a database blip must not crash the server).
 */
export function startRateLimitCleanup(store: RateLimitStore, options: { intervalMs?: number; batch?: number; onError?: (error: unknown) => void } = {}): CleanupHandle {
  const intervalMs = options.intervalMs ?? 5 * 60_000;
  const batch = options.batch ?? DEFAULT_CLEANUP_BATCH;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        // drain in batches, but never loop forever in one tick
        for (let i = 0; i < 50; i++) if ((await store.cleanupExpired(batch)) < batch) break;
      } catch (error) {
        options.onError?.(error);
      } finally {
        running = false;
      }
    })();
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
