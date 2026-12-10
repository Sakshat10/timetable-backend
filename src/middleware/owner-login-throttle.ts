import { type FastifyReply, type FastifyRequest } from 'fastify';
import { counterKey, getDefaultRateLimitStore, handleStoreFailure, ipIdentity, sendTooManyRequests } from './rate-limit.distributed.js';
import { accountIdentity, loginDelayMs } from './login-throttle.js';
import { withStoreTimeout, type RateLimitStore } from './rate-limit.store.js';

// ---------------------------------------------------------------------------
// PLATFORM OWNER login throttle (POST /api/platform/auth/login). Shared PostgreSQL counters, so it holds across API instances, and in its OWN counter
// namespaces ("owner-login-ip", "owner-login-account"): a flood against the owner login can never use up a school login's allowance, nor the reverse.
//
// This is deliberately STRICTER than the school login throttle (login-throttle.ts), which lets a correct password through a blocked address so that an attacker
// sharing a NAT can never stop a school's admins signing in. The owner is a single high-value account with no such population behind one address, and the
// portal funnels every owner sign-in through its own server, so the owner login uses the safer order:
//
//   1. ADDRESS GATE, BEFORE ANYTHING IS VERIFIED. Each request reserves one unit of its client address's failure allowance (10 per 15 minutes) in ONE atomic
//      statement, so N parallel requests receive the counts 1..N and exactly `max` get through. A request over the limit is answered 429 + Retry-After
//      immediately: its password is never looked at, no account is looked up and no PBKDF2 runs. A CORRECT password cannot bypass the block, and a blocked
//      request tells the caller nothing about any account.
//      A successful login gives its unit back, so only FAILURES (and requests still in flight) consume the allowance. The window is FIXED: it starts at the
//      first reserved unit and ends 15 minutes later whatever happens in between (blocked requests do not extend it), so a block always expires on its own.
//
//   2. ACCOUNT DELAY, RESERVED BEFORE THE PASSWORD IS CHECKED. Once the body is valid, the attempt reserves one unit on the account (the normalized email only;
//      there is one owner namespace) and waits BEFORE verification for a delay chosen from the count it received: the first 3 attempts are free, then 1 s, 2 s,
//      4 s, 8 s at most. Because the reservation is atomic and made before the wait, a burst of parallel guesses cannot all be verified at once: each one gets a
//      different count and sleeps accordingly (the earlier design counted a failure only AFTER verifying, so a parallel burst was verified before any delay existed).
//      Only requests that PASSED the address gate reach this step, so an attacker's blocked requests never raise the account's counter.
//
// WHAT THE ACCOUNT DELAY CAN AND CANNOT DO TO THE REAL OWNER. It never refuses and never locks: the delay is bounded (8 s), the counter expires with its fixed
// 15-minute window, and a correct password signs in whatever the counter says and clears it. An attacker who keeps the counter high can therefore make the owner
// WAIT up to 8 s per sign-in; they cannot stop it. The key does not depend on whether the owner exists: an unknown email earns the same counter and delays as a
// real one, every wrong password gets the same 401, and no identifier is stored or logged raw (see rate-limit.distributed.ts).
//
// FAILURE. If the shared store cannot answer (database error, timeout, overload) at EITHER step, the request is refused with 503 BEFORE any password is
// verified: a correct password does not bypass an outage. Bookkeeping that fails AFTER a verdict (giving a unit back, clearing the counter) is logged and
// never changes the outcome of that login.
//
// KNOWN LIMITS (see docs/rate-limiting-and-proxy-trust.md): the address gate is only as good as the client address (TRUST_PROXY and what the portal forwards);
// behind a shared egress address every owner sign-in shares one allowance, so a flood from anywhere can temporarily (15 minutes at most) block the owner's
// sign-in. A botnet spread over many addresses is limited only by the 8 s account delay. There is no MFA.
// ---------------------------------------------------------------------------

export const OWNER_LOGIN_IP_LIMITER = 'owner-login-ip';
export const OWNER_LOGIN_ACCOUNT_LIMITER = 'owner-login-account';
export const OWNER_LOGIN_IP_MAX_FAILURES = 10;
export const OWNER_LOGIN_WINDOW_MS = 15 * 60_000;
/** The constant that stands for "the platform owner" in the account identity (there is no school); callers pass it with the normalized email. */
export const OWNER_THROTTLE_SCOPE = 'platform-owner';

export interface OwnerLoginThrottleOptions {
  store?: () => RateLimitStore;
  sleep?: (ms: number) => Promise<void>;
  ipLimiter?: string;
  accountLimiter?: string;
  ipMaxFailures?: number;
  windowMs?: number;
  /** Time allowed for each store call before it counts as a failure (the request is then refused with 503). Default: the store's own. */
  storeTimeoutMs?: number | undefined;
}

interface Reservation {
  ipKey: string;
  accountKey?: string;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

export function createOwnerLoginThrottle(options: OwnerLoginThrottleOptions = {}) {
  const store = options.store ?? getDefaultRateLimitStore;
  const sleep = options.sleep ?? realSleep;
  const ipLimiter = options.ipLimiter ?? OWNER_LOGIN_IP_LIMITER;
  const accountLimiter = options.accountLimiter ?? OWNER_LOGIN_ACCOUNT_LIMITER;
  const ipMaxFailures = options.ipMaxFailures ?? OWNER_LOGIN_IP_MAX_FAILURES;
  const windowMs = options.windowMs ?? OWNER_LOGIN_WINDOW_MS;
  const storeTimeoutMs = options.storeTimeoutMs;
  /** What this request has reserved (set by the gate, settled by exactly one outcome). */
  const reservations = new WeakMap<FastifyRequest, Reservation>();

  /** Bookkeeping AFTER a decision: a failure is logged (no identifier, no key) and never changes the outcome. */
  const bookkeeping = async (request: FastifyRequest, event: string, work: () => Promise<unknown>): Promise<void> => {
    try {
      await withStoreTimeout(work(), storeTimeoutMs);
    } catch (error) {
      request.log.error({ event, limiter: ipLimiter, err: error instanceof Error ? error.message : 'unknown error' }, 'owner login throttle bookkeeping failed');
    }
  };

  const giveBack = async (request: FastifyRequest, reservation: Reservation): Promise<void> => {
    await bookkeeping(request, 'owner_login_throttle_release_failed', () => store().release(reservation.ipKey));
    if (reservation.accountKey) {
      const accountKey = reservation.accountKey;
      await bookkeeping(request, 'owner_login_throttle_release_failed', () => store().release(accountKey));
    }
  };

  return {
    /**
     * preHandler of POST /platform/auth/login. Reserves one unit of the client address's allowance; over the limit the request is answered 429 HERE, before
     * the body is read for a password, and the (async) hook returns the reply so Fastify never runs the handler. A store failure is answered 503.
     */
    async gate(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
      const key = counterKey(ipLimiter, ipIdentity(request));
      let state;
      try {
        state = await withStoreTimeout(store().hit(key, windowMs), storeTimeoutMs);
      } catch (error) {
        handleStoreFailure(request, reply, ipLimiter, 'closed', error);
        return reply;
      }
      if (state.count > ipMaxFailures) {
        // Not released: the count is bookkeeping for the fixed window, which these requests cannot extend
        sendTooManyRequests(reply, state.retryAfterSeconds);
        return reply;
      }
      reservations.set(request, { ipKey: key });
    },

    /**
     * Called by the handler once the body is valid and BEFORE the password is verified: reserves one unit on the account and waits the delay its count earns.
     * Returns false when the request has been answered (503: the store could not answer; nothing was verified and the address unit was given back).
     */
    async beginAttempt(request: FastifyRequest, reply: FastifyReply, email: string): Promise<boolean> {
      const reservation = reservations.get(request);
      if (!reservation) throw new Error('Owner login throttle gate did not run'); // a wiring error must never skip the throttle: it surfaces as a 500
      const accountKey = counterKey(accountLimiter, accountIdentity(OWNER_THROTTLE_SCOPE, email));
      let count: number;
      try {
        count = (await withStoreTimeout(store().hit(accountKey, windowMs), storeTimeoutMs)).count;
      } catch (error) {
        reservations.delete(request);
        await giveBack(request, reservation);
        handleStoreFailure(request, reply, accountLimiter, 'closed', error);
        return false;
      }
      reservation.accountKey = accountKey;
      const delay = loginDelayMs(count);
      if (delay > 0) await sleep(delay);
      return true;
    },

    /** The credentials were correct: give the address unit back and clear the account's counter. */
    async recordSuccess(request: FastifyRequest, email: string): Promise<void> {
      const reservation = reservations.get(request);
      reservations.delete(request);
      if (reservation) await bookkeeping(request, 'owner_login_throttle_release_failed', () => store().release(reservation.ipKey));
      await bookkeeping(request, 'owner_login_throttle_clear_failed', () => store().clear(counterKey(accountLimiter, accountIdentity(OWNER_THROTTLE_SCOPE, email))));
    },

    /** The password was checked and is WRONG (or the account is unknown or inactive: indistinguishable). Both units stay used; there is nothing more to write. */
    recordFailure(request: FastifyRequest): void {
      reservations.delete(request);
    },

    /** The request ended without a verdict on the password (invalid body, server error): not an authentication failure, so give both units back. */
    async recordNoVerdict(request: FastifyRequest): Promise<void> {
      const reservation = reservations.get(request);
      reservations.delete(request);
      if (reservation) await giveBack(request, reservation);
    },
  };
}

export type OwnerLoginThrottle = ReturnType<typeof createOwnerLoginThrottle>;
