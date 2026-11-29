import { type FastifyReply, type FastifyRequest } from 'fastify';
import { counterKey, getDefaultRateLimitStore, handleStoreFailure, sendTooManyRequests } from './rate-limit.distributed.js';
import { type RateLimitStore } from './rate-limit.store.js';

// ---------------------------------------------------------------------------
// Limits on EXPENSIVE operations (generation, feasibility, auto-assignment, cloning, bulk writes), shared by all API instances (PostgreSQL counters).
//
//  * WHO: the identity comes from the VERIFIED session (request.admin, set by the authentication guard), never from the body, query or a header.
//  * RESERVE, THEN REFUND: the limiter reserves one unit on every counter BEFORE the handler runs (atomic, so parallel requests cannot all slip through),
//    and gives the units back when the request does not succeed (any status >= 400: a validation failure, a refused request, a server error). Only work
//    that was actually accepted uses the allowance. Requests that fail schema validation never reach this limiter at all.
//  * A request that is over any of its limits is answered 429 + Retry-After (the largest of the exceeded windows) and uses nothing.
//  * FAIL CLOSED: if the store cannot be reached the request gets 503 (these limits protect the CPU-heavy paths).
// The refund is best effort: if it fails it is logged (no identifier) and the unit simply expires with its window.
// ---------------------------------------------------------------------------

export interface OperationLimit {
  /** A short fixed label (also the hash purpose). */
  name: string;
  max: number;
  windowMs: number;
  /** Count per school (all admins of the school share it) or per admin. */
  by: 'school' | 'admin';
}

export interface OperationLimiter {
  preHandler: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void>;
  onResponse: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

export function createOperationLimiter(limits: OperationLimit[], options: { store?: () => RateLimitStore; /** count only the requests this returns true for (an opt-in expensive mode of a cheap endpoint) */ when?: (request: FastifyRequest) => boolean } = {}): OperationLimiter {
  const store = options.store ?? getDefaultRateLimitStore;
  const reserved = new WeakMap<FastifyRequest, string[]>();

  const refund = async (request: FastifyRequest, keys: string[]): Promise<void> => {
    await Promise.all(keys.map(async (key) => {
      try {
        await store().release(key);
      } catch (error) {
        request.log.error({ event: 'operation_limit_release_failed', err: error instanceof Error ? error.message : 'unknown error' }, 'operation limit refund failed');
      }
    }));
  };

  return {
    async preHandler(request, reply) {
      if (options.when && !options.when(request)) return;
      const admin = request.admin;
      if (!admin) { reply.status(401).send({ success: false, message: 'Authentication required' }); return reply; }
      const taken: string[] = [];
      let retryAfter = 0;
      let exceeded = false;
      for (const limit of limits) {
        const id = limit.by === 'school' ? `school:${admin.schoolId}` : `admin:${admin.id}`;
        const key = counterKey(limit.name, id);
        try {
          const state = await store().hit(key, limit.windowMs);
          taken.push(key);
          if (state.count > limit.max) { exceeded = true; retryAfter = Math.max(retryAfter, state.retryAfterSeconds); }
        } catch (error) {
          await refund(request, taken);
          handleStoreFailure(request, reply, limit.name, 'closed', error);
          return reply;
        }
      }
      if (exceeded) {
        await refund(request, taken); // a refused request uses nothing
        sendTooManyRequests(reply, retryAfter);
        return reply;
      }
      reserved.set(request, taken);
    },

    async onResponse(request, reply) {
      const keys = reserved.get(request);
      if (!keys) return;
      reserved.delete(request);
      if (reply.statusCode >= 400) await refund(request, keys);
    },
  };
}

// The approved policies. Each is a shared PostgreSQL counter; windows are fixed windows.
/** POST /timetable-generations: 6 per school and 3 per admin per 10 minutes (before any snapshot is loaded). The per-school queue limits stay as they are. */
export const generationLimiter = createOperationLimiter([
  { name: 'generation-school', max: 6, windowMs: 10 * 60_000, by: 'school' },
  { name: 'generation-admin', max: 3, windowMs: 10 * 60_000, by: 'admin' },
]);
/** GET /timetable-feasibility: 30 per school per 5 minutes. */
export const feasibilityLimiter = createOperationLimiter([{ name: 'feasibility', max: 30, windowMs: 5 * 60_000, by: 'school' }]);
/** Both automatic substitute assignment endpoints (they share one allowance): 20 per school per 5 minutes. */
export const autoAssignLimiter = createOperationLimiter([{ name: 'auto-assign', max: 20, windowMs: 5 * 60_000, by: 'school' }]);
/** POST /timetable-versions/:id/clone: 10 per school per 10 minutes. */
export const cloneLimiter = createOperationLimiter([{ name: 'version-clone', max: 10, windowMs: 10 * 60_000, by: 'school' }]);
/** GET /timetable-versions with includeStaleness=true (rebuilds and compares stored snapshots): 60 per school per 5 minutes. The plain list is not limited by this. */
export const stalenessLimiter = createOperationLimiter([{ name: 'staleness', max: 60, windowMs: 5 * 60_000, by: 'school' }], { when: (request) => (request.query as { includeStaleness?: unknown } | undefined)?.includeStaleness === 'true' });
/** Bulk creates and curriculum writes (subjects, grades, teachers, curriculum): 30 per school per 5 minutes, one shared allowance. */
export const bulkWriteLimiter = createOperationLimiter([{ name: 'bulk-write', max: 30, windowMs: 5 * 60_000, by: 'school' }]);
