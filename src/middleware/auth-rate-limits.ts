import { createLoginThrottle } from './login-throttle.js';
import { createDistributedRateLimiter, ipIdentity } from './rate-limit.distributed.js';

// The authentication rate limits that must hold across API instances (shared PostgreSQL counters, fail closed).
// School creation stays on the in-memory limiter for now (see rate-limit.middleware.ts); the session-probing limit is a separate decision.

/** POST /admin/login: 20 FAILED attempts per client address per 15 minutes, and a progressive delay per account. See login-throttle.ts. */
export const loginThrottle = createLoginThrottle();

/** POST /admin/register: 3 attempts per client address per hour (every request counts: each one tests a setup token). */
export const registrationRateLimiter = createDistributedRateLimiter({
  name: 'registration',
  max: 3,
  windowMs: 60 * 60_000,
  identify: ipIdentity,
});
