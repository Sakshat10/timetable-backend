import { type FastifyRequest } from 'fastify';
import { createDistributedRateLimiter } from './rate-limit.distributed.js';

// ---------------------------------------------------------------------------
// Rate limits of the PLATFORM OWNER's own operations (everything under /api/platform/ except the login, which has its own throttle: owner-login-throttle.ts).
//
// WHO IS LIMITED: the signed-in OWNER (request.owner.id, set by the server-side session check; never anything the client sent), so the limits follow the account, not
// the network address (the owner console's server funnels every request through one address, and the address is only as trustworthy as TRUST_PROXY). The limiters run
// AFTER owner authentication, so an unauthenticated caller cannot use up an owner's allowance, and a refused request never reaches its handler (no password hashing,
// no transaction).
//
// HOW: the shared PostgreSQL counters (rate_limit_counters): one atomic upsert per request, so N concurrent requests receive the counts 1..N and exactly `max` pass,
// across any number of API instances. FAIL CLOSED: if the counter store cannot answer, the request is refused with 503 (never waved through). A refusal is a 429 with
// Retry-After. Every operation type has its OWN counter namespace ("owner-*"), distinct from the school login/registration limits and from each other, so a burst of
// one kind of operation never consumes another's allowance and school sign-in traffic is never affected.
//
// EVERY request that reaches a limiter counts, including one that is later refused for a validation error: a caller must not be able to probe for free.
//
// THE THRESHOLDS are per owner, chosen far above what a person using the console needs and far below what a stolen session or a runaway script could do in an hour. They
// are constants on purpose (like the owner login throttle): a security limit that can be raised by an environment variable can be raised by whoever controls it.
// OPERATIONAL IMPACT of each is listed in docs/owner-security-operations.md; raise one in code (with review) if a real workflow needs it.
// ---------------------------------------------------------------------------

export const OWNER_LIMITS = {
  /** POST /platform/schools: creating schools in bulk (each one also creates credentials). More than 10 an hour needs a deliberate code change. */
  schoolCreate: { name: 'owner-school-create', max: 10, windowMs: 60 * 60_000 },
  /** PATCH /platform/schools/:id/suspend and /reactivate: account-state changes that lock a whole school out or back in. */
  schoolState: { name: 'owner-school-state', max: 30, windowMs: 60 * 60_000 },
  /** POST/PATCH of a subscription and POST .../extend: commercial state changes. */
  subscriptionChange: { name: 'owner-subscription-change', max: 60, windowMs: 60 * 60_000 },
  /** PATCH .../admins/:id/deactivate and /reactivate: locks a school administrator out or back in. */
  adminState: { name: 'owner-admin-state', max: 30, windowMs: 60 * 60_000 },
  /** POST .../admins/:id/reset-password: mints a credential (shown once); the most sensitive per-request operation. */
  adminReset: { name: 'owner-admin-reset', max: 10, windowMs: 60 * 60_000 },
  /** POST .../registration-invitation and .../registration-invitation/revoke: mints (shown once) or revokes a school's one-time registration code. */
  invitation: { name: 'owner-invitation', max: 20, windowMs: 60 * 60_000 },
  /** POST /platform/auth/change-password: every request tests a current password for a session holder, so it is also a guessing surface. */
  passwordChange: { name: 'owner-password-change', max: 5, windowMs: 15 * 60_000 },
  /** Every owner GET (lists, details, analytics, audit log, health): protects the database from a runaway poller or scraper. 300 a minute is 5 per second. */
  read: { name: 'owner-read', max: 300, windowMs: 60_000 },
} as const;

/** The verified owner. A missing owner means the limiter ran before authentication (a wiring error): everything then shares ONE bucket, which fails safe. */
export const ownerIdentity = (request: FastifyRequest): string => `owner:${request.owner?.id ?? 'anonymous'}`;

const make = (limit: { name: string; max: number; windowMs: number }) => createDistributedRateLimiter({ ...limit, identify: ownerIdentity });

export const ownerSchoolCreateLimiter = make(OWNER_LIMITS.schoolCreate);
export const ownerSchoolStateLimiter = make(OWNER_LIMITS.schoolState);
export const ownerSubscriptionChangeLimiter = make(OWNER_LIMITS.subscriptionChange);
export const ownerAdminStateLimiter = make(OWNER_LIMITS.adminState);
export const ownerAdminResetLimiter = make(OWNER_LIMITS.adminReset);
export const ownerInvitationLimiter = make(OWNER_LIMITS.invitation);
export const ownerPasswordChangeLimiter = make(OWNER_LIMITS.passwordChange);
export const ownerReadLimiter = make(OWNER_LIMITS.read);
