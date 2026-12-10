import { type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';

// ---------------------------------------------------------------------------
// LIVENESS vs READINESS.
//
//   GET /health        LIVENESS. "The process is running and answering HTTP." Static 200, touches nothing (not the database), so a database outage can never make a
//                      supervisor restart a healthy process (a restart does not fix a database).
//   GET /health/ready  READINESS. "This instance can do useful work": one `SELECT 1` on the application's pool with a short timeout. 200 {status:"ready"} or, when the database
//                      does not answer in time (or the process is shutting down), 503 {status:"unavailable"}. Use it to decide where traffic goes and to gate a deploy.
//   GET /api/platform/health   (owner-only, unchanged) the detailed console view: database latency AND a stat-only solver installation check. The solver check is
//                      deliberately NOT part of readiness: schools can sign in and edit without it, and a missing solver must not take the whole API out of rotation.
//
// SAFETY OF A PUBLIC PROBE. It is unauthenticated (a load balancer cannot sign in), so it must be cheap and must reveal nothing:
//   * the body is one of two FIXED shapes: no error text, no database name, host, URL, version, latency or environment variable;
//   * the database is asked at most once per READINESS_CACHE_MS no matter how many requests arrive, and concurrent requests share one in-flight query, so the probe
//     cannot be used to amplify load onto the database;
//   * the query is bounded by READINESS_TIMEOUT_MS; a hung connection answers 503 on time (the abandoned query's result is ignored).
// During graceful shutdown the instance reports 503 at once (setDraining), so the proxy stops sending it new traffic while in-flight requests finish.
// ---------------------------------------------------------------------------

export const READINESS_TIMEOUT_MS = 2_000;
export const READINESS_CACHE_MS = 2_000;

let draining = false;
/** Called at the start of graceful shutdown: readiness reports "unavailable" from then on. */
export function setDraining(value: boolean): void {
  draining = value;
}
export const isDraining = (): boolean => draining;

export interface ReadinessOptions {
  db?: Pick<PrismaClient, '$queryRaw'>;
  timeoutMs?: number;
  cacheMs?: number;
  now?: () => number;
}

export class ReadinessService {
  private readonly db: Pick<PrismaClient, '$queryRaw'>;
  private readonly timeoutMs: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private last: { ready: boolean; at: number } | undefined;
  private inFlight: Promise<boolean> | undefined;

  constructor(options: ReadinessOptions = {}) {
    this.db = options.db ?? prisma;
    this.timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS;
    this.cacheMs = options.cacheMs ?? READINESS_CACHE_MS;
    this.now = options.now ?? Date.now;
  }

  private async probe(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.db.$queryRaw`SELECT 1`,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), this.timeoutMs); timer.unref?.(); }),
      ]);
      return true;
    } catch {
      return false; // the reason is deliberately not kept: nothing from a database error may reach a public response
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** True when the database answered a trivial query in time (and the process is not shutting down). Shared and briefly cached; never throws. */
  async isReady(): Promise<boolean> {
    if (draining) return false;
    if (this.last && this.now() - this.last.at < this.cacheMs) return this.last.ready;
    this.inFlight ??= this.probe().then((ready) => {
      this.last = { ready, at: this.now() };
      return ready;
    }).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
}

export const readinessService = new ReadinessService();
