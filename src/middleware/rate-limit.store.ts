import { type PrismaClient } from '@prisma/client';

// ---------------------------------------------------------------------------
// The shared (PostgreSQL) store of the rate limiter. Algorithm: FIXED WINDOW. One row per counter key holds the count and the instant the
// window ends. Every operation is ONE SQL statement with bound parameters (no SQL is built from values):
//
//   hit      INSERT ... ON CONFLICT ("key") DO UPDATE ... RETURNING. The row is created at 1, incremented, or - when its window has ended -
//            restarted at 1 with a new window, all in one atomic statement. Concurrent hits on one key serialise on the row lock, so N parallel
//            requests receive the counts 1..N exactly once each, from any number of API instances.
//   peek     a plain SELECT: reads a live counter without writing.
//   release  gives one hit back (never below 0) while the window is live: used by "count failures only" policies that reserve first.
//   clear    deletes one counter.
//   cleanupExpired  deletes expired rows in batches (FOR UPDATE SKIP LOCKED: several instances can clean at once without waiting for each other).
//
// Time is the DATABASE's clock (now()), never the application's, so API instances with skewed clocks agree on every window.
// A fixed window admits up to 2 x the limit across a window boundary; that is the documented trade-off of the algorithm (cheap, one row per key).
//
// BOUNDED RESOURCE USE. Every call goes through an in-flight gate:
//   * at most `maxInFlight` store operations are outstanding in this process (default 8, below the 10-connection pool, so the rate limiter can
//     never take the whole pool);
//   * a call that finds no free slot waits in a bounded queue (at most `maxWaiting`, default 256; more are refused at once with StoreOverloadedError);
//   * a call that does not finish within `timeoutMs` (default 3 s, waiting included) is abandoned by the caller and fails (so the request fails closed);
//   * the SLOT is released only when the underlying query really settles, not when the caller gives up. Repeated timeouts therefore cannot pile up
//     queries: once `maxInFlight` stalled queries exist, no further query is sent, callers just time out or are refused, and recovery is automatic.
// REMAINING LIMITATION: a timed-out query is not cancelled on the server (Prisma's driver adapter exposes no per-query cancellation). It keeps its
// connection until PostgreSQL or the connection layer ends it; the gate bounds how many such queries can exist (at most `maxInFlight` per process).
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
  /** Give one hit back (never below 0) if the counter's window is still live. */
  release(key: string): Promise<void>;
  /** Delete the counter of `key`. */
  clear(key: string): Promise<void>;
  /** Delete up to `limit` expired counters. Returns how many were deleted. */
  cleanupExpired(limit?: number): Promise<number>;
}

type Db = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

const MAX_KEY_LENGTH = 200;
export const DEFAULT_CLEANUP_BATCH = 1_000;
export const STORE_TIMEOUT_MS = 3_000;
export const DEFAULT_MAX_IN_FLIGHT = 8;
export const DEFAULT_MAX_WAITING = 256;

export class StoreOverloadedError extends Error {
  constructor() { super('Rate-limit store is overloaded'); this.name = 'StoreOverloadedError'; }
}

/** Run a call with a time limit. The work itself is not cancelled; its eventual result is ignored. */
export async function withStoreTimeout<T>(work: Promise<T>, timeoutMs: number = STORE_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Rate-limit store timed out')), timeoutMs); timer.unref?.(); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface Waiter {
  start: () => void;
  fail: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Limits the queries really outstanding. A slot is freed when the query SETTLES, NOT when its caller times out.
 * A call that finds no free slot WAITS (it holds no database resource, only a small object) for at most the remaining timeout; at most `maxWaiting` calls
 * may wait, the rest are refused at once. So a burst is served in order, while a stalled database can neither multiply queries nor grow the queue.
 */
export class InFlightGate {
  private active = 0;
  private readonly waiting: Waiter[] = [];
  constructor(readonly max: number, readonly maxWaiting: number = 256) {
    if (!Number.isInteger(max) || max < 1) throw new Error('maxInFlight must be a positive whole number');
    if (!Number.isInteger(maxWaiting) || maxWaiting < 0) throw new Error('maxWaiting must be a whole number');
  }

  get inFlight(): number { return this.active; }
  get queued(): number { return this.waiting.length; }

  run<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    return new Promise<T>((resolve, reject) => {
      const launch = (): void => {
        this.active++;
        let started: Promise<T>;
        try {
          started = work();
        } catch (error) {
          this.freeSlot();
          reject(error);
          return;
        }
        // frees the slot on settle (also swallows a late rejection after the caller timed out: no unhandled rejection)
        started.then(() => this.freeSlot(), () => this.freeSlot());
        withStoreTimeout(started, Math.max(1, deadline - Date.now())).then(resolve, reject);
      };
      if (this.active < this.max) { launch(); return; }
      if (this.waiting.length >= this.maxWaiting) { reject(new StoreOverloadedError()); return; }
      const waiter: Waiter = {
        start: launch,
        fail: reject,
        timer: setTimeout(() => {
          const i = this.waiting.indexOf(waiter);
          if (i >= 0) this.waiting.splice(i, 1);
          reject(new Error('Rate-limit store timed out'));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      this.waiting.push(waiter);
    });
  }

  private freeSlot(): void {
    this.active--;
    const next = this.waiting.shift();
    if (next) { clearTimeout(next.timer); next.start(); }
  }
}

export interface StoreOptions {
  timeoutMs?: number;
  maxInFlight?: number;
  /** Calls allowed to wait for a free slot (default 256); more are refused at once. */
  maxWaiting?: number;
}

interface Row { count: number; retry_after: number }

function assertKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) throw new Error('Invalid rate-limit key');
}

export class PostgresRateLimitStore implements RateLimitStore {
  private readonly gate: InFlightGate;
  private readonly timeoutMs: number;

  constructor(private readonly db: Db, options: StoreOptions = {}) {
    this.gate = new InFlightGate(options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT, options.maxWaiting ?? DEFAULT_MAX_WAITING);
    this.timeoutMs = options.timeoutMs ?? STORE_TIMEOUT_MS;
  }

  /** Store operations currently outstanding in this process (for tests and diagnostics). */
  get inFlight(): number { return this.gate.inFlight; }

  hit(key: string, windowMs: number): Promise<CounterState> {
    assertKey(key);
    if (!Number.isFinite(windowMs) || windowMs < 1) throw new Error('Invalid rate-limit window');
    const seconds = windowMs / 1000;
    // The window is anchored to now() TRUNCATED to milliseconds (the column keeps milliseconds): the stored end is then exactly start + window, so the
    // Retry-After of a fresh window is exactly the window (rounding a microsecond now() up to the next millisecond could otherwise add one second).
    return this.gate.run(async () => {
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
    }, this.timeoutMs);
  }

  peek(key: string): Promise<CounterState | null> {
    assertKey(key);
    return this.gate.run(async () => {
      const rows = await this.db.$queryRaw<Row[]>`
        SELECT "count"::int AS "count", GREATEST(1, ceil(extract(epoch FROM ("expiresAt" - now()))))::int AS "retry_after"
        FROM "rate_limit_counters" WHERE "key" = ${key} AND "expiresAt" > now()`;
      const row = rows[0];
      return row ? { count: row.count, retryAfterSeconds: row.retry_after } : null;
    }, this.timeoutMs);
  }

  release(key: string): Promise<void> {
    assertKey(key);
    return this.gate.run(async () => {
      await this.db.$executeRaw`UPDATE "rate_limit_counters" SET "count" = GREATEST("count" - 1, 0) WHERE "key" = ${key} AND "expiresAt" > now()`;
    }, this.timeoutMs);
  }

  clear(key: string): Promise<void> {
    assertKey(key);
    return this.gate.run(async () => {
      await this.db.$executeRaw`DELETE FROM "rate_limit_counters" WHERE "key" = ${key}`;
    }, this.timeoutMs);
  }

  cleanupExpired(limit: number = DEFAULT_CLEANUP_BATCH): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Invalid cleanup batch size');
    return this.gate.run(async () => this.db.$executeRaw`
      DELETE FROM "rate_limit_counters" WHERE "key" IN (
        SELECT "key" FROM "rate_limit_counters" WHERE "expiresAt" <= now() ORDER BY "expiresAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)`, this.timeoutMs);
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
