import { type FastifyReply, type FastifyRequest } from 'fastify';
import { counterKey, getDefaultRateLimitStore, handleStoreFailure, sendTooManyRequests } from './rate-limit.distributed.js';
import { withStoreTimeout, type RateLimitStore } from './rate-limit.store.js';

// ---------------------------------------------------------------------------
// The rate limit of POST /api/admin/register (a school's first administrator registering with the school's one-time code).
//
// WHY NOT PER CLIENT ADDRESS. With TRUST_PROXY unset (the required production posture until the real topology is verified, see
// docs/deployment-readiness.md section 2), request.ip is the socket peer: behind Render's load balancer and the Vercel rewrite that is the SAME address for
// every visitor. A per-address limit (the previous design: 3 per address per hour) was therefore ONE bucket for the whole platform, which anyone could empty
// with three junk requests (security review finding V-1). This limiter never keys on request.ip and never reads a forwarded header.
//
// TWO LAYERS, both on the shared PostgreSQL counters (one atomic INSERT ... ON CONFLICT per hit; correct across instances), both FAIL CLOSED (503):
//
//   1. GLOBAL ceiling "registration-global:<hash('all')>", REGISTRATION_GLOBAL_MAX per REGISTRATION_GLOBAL_WINDOW_MS. Infrastructure protection only: every
//      registration that passes the limiter costs one PBKDF2 hash (220,000 iterations) and one database transaction, whether or not its code is valid. The
//      ceiling bounds that work and bounds how many per-school counter rows can be created (see 3).
//   2. PER SCHOOL "registration-school:<hash('school:' + schoolId)>", REGISTRATION_SCHOOL_MAX per REGISTRATION_SCHOOL_WINDOW_MS. Attempts against ONE school:
//      a school's administrator gets several tries (typos), and a flood aimed at one school cannot use the others' capacity.
//
//   3. ORDER AND BOUNDS. The global counter is hit first; a request over it is refused before any per-school row exists, so at most REGISTRATION_GLOBAL_MAX
//      new school rows can appear per global window, whatever school ids are sent. When the per-school layer refuses, the global unit is GIVEN BACK
//      (release), so hammering one school (or one unknown id) does not consume the platform's capacity: it stays inside that school's bucket. Expired rows
//      are deleted by the existing periodic cleanup (rate-limit.store.ts cleanupExpired, started in server.ts), which covers every namespace.
//
// The school id comes from the body. That is deliberate: this layer limits attempts AGAINST a school (like the per-account login throttle limits attempts
// against an email), not attempts BY a client. Ajv has already checked it is a UUID; it is lower-cased so one school has one bucket. No database lookup is
// made: an existing and an unknown school id are limited, counted and answered identically, so the limiter reveals nothing about which schools exist.
//
// RESIDUAL (documented): without a trustworthy client identity, a caller spraying RANDOM school ids can still fill the GLOBAL ceiling for the rest of its
// window. That now takes REGISTRATION_GLOBAL_MAX requests every minute (instead of 3 an hour), and the block lasts at most one minute after the flood stops.
// A per-client layer can be added once a verified client address exists (an authenticated hop, docs/deployment-readiness.md section 2.3).
// ---------------------------------------------------------------------------

export const REGISTRATION_GLOBAL_LIMITER = 'registration-global';
export const REGISTRATION_SCHOOL_LIMITER = 'registration-school';
/**
 * 60 a minute for the whole platform. Legitimate volume is tiny (each new school registers ONE administrator, usually at the first or second attempt), so this is
 * far above any real onboarding peak, while capping the CPU spent on PBKDF2 for registration at about one hash a second on average. A one-minute window keeps a
 * flood's effect short: capacity returns at the next minute.
 */
export const REGISTRATION_GLOBAL_MAX = 60;
export const REGISTRATION_GLOBAL_WINDOW_MS = 60_000;
/** 10 an hour per school: room for typos and a retry after the code was re-issued, far below anything useful for guessing a 256-bit code. */
export const REGISTRATION_SCHOOL_MAX = 10;
export const REGISTRATION_SCHOOL_WINDOW_MS = 60 * 60_000;

/** The per-school identity: the body's school id, lower-cased. A missing or non-string id (Ajv refuses it before this runs) maps to one fixed bucket. */
export function registrationSchoolIdentity(request: FastifyRequest): string {
  const schoolId = (request.body as { schoolId?: unknown } | undefined)?.schoolId;
  return typeof schoolId === 'string' ? `school:${schoolId.trim().toLowerCase()}` : 'school:invalid';
}

export interface RegistrationLimiterOptions {
  store?: () => RateLimitStore;
  timeoutMs?: number;
  globalMax?: number;
  globalWindowMs?: number;
  schoolMax?: number;
  schoolWindowMs?: number;
}

/** A preHandler for POST /api/admin/register: the global ceiling, then the per-school limit. Every request that reaches it counts. */
export function createRegistrationRateLimiter(options: RegistrationLimiterOptions = {}) {
  const store = options.store ?? getDefaultRateLimitStore;
  const globalMax = options.globalMax ?? REGISTRATION_GLOBAL_MAX;
  const globalWindowMs = options.globalWindowMs ?? REGISTRATION_GLOBAL_WINDOW_MS;
  const schoolMax = options.schoolMax ?? REGISTRATION_SCHOOL_MAX;
  const schoolWindowMs = options.schoolWindowMs ?? REGISTRATION_SCHOOL_WINDOW_MS;

  return async function registrationRateLimit(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
    // keys are built before the store guard: a missing key secret is a programming error, never a store outage to wave through
    const globalKey = counterKey(REGISTRATION_GLOBAL_LIMITER, 'all');
    const schoolKey = counterKey(REGISTRATION_SCHOOL_LIMITER, registrationSchoolIdentity(request));

    let global;
    try {
      global = await withStoreTimeout(store().hit(globalKey, globalWindowMs), options.timeoutMs);
    } catch (error) {
      handleStoreFailure(request, reply, REGISTRATION_GLOBAL_LIMITER, 'closed', error);
      return reply;
    }
    if (global.count > globalMax) { sendTooManyRequests(reply, global.retryAfterSeconds); return reply; }

    let school;
    try {
      school = await withStoreTimeout(store().hit(schoolKey, schoolWindowMs), options.timeoutMs);
    } catch (error) {
      handleStoreFailure(request, reply, REGISTRATION_SCHOOL_LIMITER, 'closed', error);
      return reply;
    }
    if (school.count > schoolMax) {
      // this attempt is refused by its school's own limit: give the platform-wide unit back, so one school's flood stays in that school's bucket
      try {
        await withStoreTimeout(store().release(globalKey), options.timeoutMs);
      } catch (error) {
        request.log.warn({ event: 'rate_limit_release_failed', limiter: REGISTRATION_GLOBAL_LIMITER, err: error instanceof Error ? error.message : 'unknown error' }, 'global registration unit not released');
      }
      sendTooManyRequests(reply, school.retryAfterSeconds);
      return reply;
    }
  };
}

export const registrationRateLimiter = createRegistrationRateLimiter();
