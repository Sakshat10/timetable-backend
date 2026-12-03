import { type FastifyReply, type FastifyRequest } from 'fastify';
import { sendTooManyRequests } from './rate-limit.distributed.js';

// ---------------------------------------------------------------------------
// General ceiling on AUTHENTICATED traffic: at most `max` requests per school per minute (default 600 = 10 per second for a whole school; a timetable UI
// needs a small fraction of that). In MEMORY and per API process: no database write per request, so it costs nothing and cannot be a database load.
// With N instances behind a load balancer the effective ceiling is up to N x max; a global ceiling belongs at the proxy. The expensive operations have their
// own shared PostgreSQL limits (operation-limits.ts). The identity is the school of the VERIFIED session; /health, /documentation and the public routes are never
// counted (they carry no session). Fixed window; the map is bounded (oldest entries are dropped at capacity), so the school count cannot grow memory.
// ---------------------------------------------------------------------------

export interface SchoolCeilingSettings { max: number; windowMs: number; maxEntries: number }
export const DEFAULT_SCHOOL_CEILING: SchoolCeilingSettings = { max: 600, windowMs: 60_000, maxEntries: 10_000 };

export function createSchoolCeiling(settings: SchoolCeilingSettings = DEFAULT_SCHOOL_CEILING) {
  const counters = new Map<string, { count: number; resetTime: number }>();
  return {
    get size(): number { return counters.size; },
    /** Count one request of this school. Returns the Retry-After in seconds when the school is over its ceiling, else 0. */
    hit(schoolId: string, now: number = Date.now()): number {
      let entry = counters.get(schoolId);
      if (!entry || entry.resetTime <= now) {
        if (entry) counters.delete(schoolId);
        else if (counters.size >= settings.maxEntries) {
          for (const [key, value] of counters) if (value.resetTime <= now) counters.delete(key);
          while (counters.size >= settings.maxEntries) { const oldest = counters.keys().next().value; if (oldest === undefined) break; counters.delete(oldest); }
        }
        entry = { count: 0, resetTime: now + settings.windowMs };
        counters.set(schoolId, entry);
      }
      entry.count++;
      return entry.count > settings.max ? Math.max(1, Math.ceil((entry.resetTime - now) / 1000)) : 0;
    },
  };
}

/** The guard: call after authentication. Answers 429 (+ Retry-After) and returns true when the request was refused. */
export function enforceSchoolCeiling(ceiling: ReturnType<typeof createSchoolCeiling>, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.admin) return false;
  const retryAfter = ceiling.hit(request.admin.schoolId);
  if (retryAfter === 0) return false;
  sendTooManyRequests(reply, retryAfter);
  return true;
}
