import { createHmac } from 'node:crypto';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import prisma from '../config/database.js';
import { type ApiErrorResponse } from '../types/api.js';
import { clientKey } from './rate-limit.middleware.js';
import { PostgresRateLimitStore, withStoreTimeout, type RateLimitStore } from './rate-limit.store.js';

// ---------------------------------------------------------------------------
// Distributed (shared PostgreSQL) rate limiting, for the limits that must hold across API instances: authentication and the expensive operations.
// The in-memory limiter (rate-limit.middleware.ts) stays for high-volume coarse protection.
//
// KEYS. A counter key is "<limiter name>:<HMAC-SHA256(identifier)>". The identifier (an IP address, an email, a school id, an admin id) is NEVER stored
// or logged raw. The HMAC key is derived from the application's COOKIE_SECRET (shared by every instance, which is what makes the keys agree) with a
// fixed purpose label, so it is not the cookie key itself and not guessable from the table.
//
// FAILURE. If the shared store cannot enforce the limit (database error, or no answer within `timeoutMs`), the DEFAULT is to FAIL CLOSED: the request
// is refused with 503 and the standard error envelope. Failing OPEN is possible only where a limiter is explicitly created with onStoreError 'open'
// (an operational limit, never a security limit); it is always logged. A database error never silently disables rate limiting.
// ---------------------------------------------------------------------------

let keySecret: Buffer | undefined;

/** Called once at startup (buildApp) with the validated cookie secret. */
export function setRateLimitKeySecret(secret: string): void {
  keySecret = createHmac('sha256', secret).update('timetable-rate-limit-key-v1').digest();
}

/**
 * The keyed hash of an identifier (32 hex characters = 128 bits). Throws if the secret was never set: a limiter that cannot key its counters must not run.
 * With a `purpose` the hash key is separated per purpose (HMAC of the base key and the purpose), so the same identifier hashes differently for the login
 * throttle and for any other use: a key for one purpose is useless for another.
 */
export function hashIdentifier(identifier: string, purpose?: string): string {
  if (!keySecret) throw new Error('Rate-limit key secret is not configured');
  const key = purpose === undefined ? keySecret : createHmac('sha256', keySecret).update(`purpose:${purpose}`).digest();
  return createHmac('sha256', key).update(identifier).digest('hex').slice(0, 32);
}

/** "<limiter name>:<keyed hash>". The name is a short fixed label chosen in code, never user input, and is also the hash purpose. */
export function counterKey(limiterName: string, identifier: string): string {
  return `${limiterName}:${hashIdentifier(identifier, limiterName)}`;
}

/** The client address as the limiter sees it (IPv4-mapped IPv6 folded, IPv6 bucketed by /64): the same identity the in-memory limiter uses. */
export const ipIdentity = (request: FastifyRequest): string => `ip:${clientKey(request.ip)}`;

let defaultStore: RateLimitStore | undefined;
/** The store on the application's own database pool (no separate pool). */
export function getDefaultRateLimitStore(): RateLimitStore {
  defaultStore ??= new PostgresRateLimitStore(prisma);
  return defaultStore;
}
/** Replace the default store (tests inject an unavailable one to prove the failure behaviour of the real routes). Pass undefined to restore. */
export function setDefaultRateLimitStore(store: RateLimitStore | undefined): void {
  defaultStore = store;
}

const STORE_UNAVAILABLE_RETRY_SECONDS = 5;

// Re-exported for callers that already import them from here
export { STORE_TIMEOUT_MS, withStoreTimeout } from './rate-limit.store.js';

/** The 429 envelope shared with the in-memory limiter (unchanged contract). */
export function sendTooManyRequests(reply: FastifyReply, retryAfterSeconds: number): void {
  const response: ApiErrorResponse = { success: false, message: 'Too many requests. Please try again later.' };
  reply.header('Retry-After', String(Math.max(1, Math.ceil(retryAfterSeconds))));
  reply.status(429).send(response);
}

/**
 * Handle a store failure. Fail CLOSED (default): log, answer 503 with a generic message, return true (the request has been answered).
 * Fail OPEN (only when explicitly configured): log and return false (the caller lets the request through).
 */
export function handleStoreFailure(request: FastifyRequest, reply: FastifyReply, limiter: string, policy: 'closed' | 'open', error: unknown): boolean {
  // Never log the identifier or the key; the limiter name and the error are enough to act on
  request.log.error({ event: 'rate_limit_store_unavailable', limiter, policy, err: error instanceof Error ? error.message : 'unknown error' }, 'rate-limit store unavailable');
  if (policy === 'open') return false;
  const response: ApiErrorResponse = { success: false, message: 'Service temporarily unavailable. Please try again shortly.' };
  reply.header('Retry-After', String(STORE_UNAVAILABLE_RETRY_SECONDS));
  reply.status(503).send(response);
  return true;
}

export interface DistributedLimiterOptions {
  /** A short fixed label. Counters of different limiters never share a key. */
  name: string;
  max: number;
  windowMs: number;
  /**
   * WHO is limited. Must come from the request context the server verified (the socket address, the session's admin or school), never from the body,
   * query or headers the client chose. Return the raw identifier; it is hashed before it reaches the database.
   */
  identify: (request: FastifyRequest) => string;
  /** 'closed' (default): refuse with 503 when the store fails. 'open' must be chosen explicitly and only for operational (non-security) limits. */
  onStoreError?: 'closed' | 'open';
  /** Defaults to the store on the application's database pool. */
  store?: RateLimitStore;
  timeoutMs?: number;
}

/** A preHandler counting EVERY request that reaches it (one shared counter per identity). */
export function createDistributedRateLimiter(options: DistributedLimiterOptions) {
  const { name, max, windowMs } = options;
  const policy = options.onStoreError ?? 'closed';
  return async function distributedRateLimit(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
    // The key is built outside the store guard: a missing identity or secret is a programming error, not a store outage, and must never be waved through
    const key = counterKey(name, options.identify(request));
    let state;
    try {
      state = await withStoreTimeout((options.store ?? getDefaultRateLimitStore()).hit(key, windowMs), options.timeoutMs);
    } catch (error) {
      // closed: the request was answered with 503; open: it continues (the failure is logged either way)
      if (handleStoreFailure(request, reply, name, policy, error)) return reply;
      return;
    }
    // an async hook that answers must return the reply, or Fastify goes on to run the handler
    if (state.count > max) { sendTooManyRequests(reply, state.retryAfterSeconds); return reply; }
  };
}
