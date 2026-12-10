import { createLoginThrottle } from './login-throttle.js';
import { createOwnerLoginThrottle } from './owner-login-throttle.js';
import { createDistributedRateLimiter, ipIdentity } from './rate-limit.distributed.js';

// The authentication rate limits that must hold across API instances (shared PostgreSQL counters, fail closed).
// The session-probing limit is a separate decision.

/** POST /admin/login: 20 FAILED attempts per client address per 15 minutes, and a progressive delay per account. See login-throttle.ts. */
export const loginThrottle = createLoginThrottle();

/** POST /admin/register: 3 attempts per client address per hour (every request counts: each one tests a setup token). */
export const registrationRateLimiter = createDistributedRateLimiter({
  name: 'registration',
  max: 3,
  windowMs: 60 * 60_000,
  identify: ipIdentity,
});

/** POST /schools: 3 school creations per client address per 24 hours (every request counts), shared by all API instances. Replaces the per-instance in-memory limiter. */
export const schoolCreationRateLimiter = createDistributedRateLimiter({
  name: 'school-creation',
  max: 3,
  windowMs: 24 * 60 * 60_000,
  identify: ipIdentity,
});

/** POST /admin/change-password: 10 attempts per ADMIN per 15 minutes (every request counts: each one tests a current password for a session holder), shared by all API instances. */
export const passwordChangeRateLimiter = createDistributedRateLimiter({
  name: 'password-change',
  max: 10,
  windowMs: 15 * 60_000,
  identify: (request) => `admin:${request.admin?.id ?? 'anonymous'}`,
});

/**
 * POST /platform/auth/login: the platform owner's own throttle, in its OWN counter namespaces ("owner-login-ip", "owner-login-account"). Unlike the school
 * login it is strict: a request from an address past its limit (10 failed attempts per 15 minutes) is refused 429 BEFORE any password is verified, and the
 * per-account delay is reserved atomically BEFORE verification. See owner-login-throttle.ts for the design, its trade-offs and its limits.
 */
export { OWNER_THROTTLE_SCOPE } from './owner-login-throttle.js';
export const ownerLoginThrottle = createOwnerLoginThrottle();
