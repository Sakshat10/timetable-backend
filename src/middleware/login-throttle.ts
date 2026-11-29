import { type FastifyReply, type FastifyRequest } from 'fastify';
import { counterKey, getDefaultRateLimitStore, handleStoreFailure, ipIdentity, sendTooManyRequests } from './rate-limit.distributed.js';
import { type RateLimitStore } from './rate-limit.store.js';

// ---------------------------------------------------------------------------
// Login throttling (shared PostgreSQL counters, so it holds across API instances). Two independent protections:
//
// 1. PER CLIENT ADDRESS: at most 20 FAILED logins per 15 minutes. Only failures count: the attempt RESERVES one unit before the password is checked
//    (atomic, so a burst of parallel guesses cannot all slip through before any failure is recorded), and a SUCCESSFUL login gives it back. A client at the
//    limit gets 429 + Retry-After and its password is not even checked. Many users behind one NAT who log in successfully never use the allowance.
//
// 2. PER ACCOUNT: a progressive DELAY after wrong passwords. The key is a purpose-separated HMAC of the normalized (schoolId, email); it is a throttling
//    key only, never an authorization decision, and no raw identifier is stored or logged. The rules are chosen so that this can never be turned into
//    a lock-out of someone else's account, and never reveals whether an account exists:
//      * the delay is applied only AFTER a password was checked and found WRONG, to THAT response only;
//      * a CORRECT password is never delayed, refused or counted against, whatever the account's history (so an attacker spamming wrong passwords at an
//        admin's email cannot stop that admin from signing in, nor slow them down);
//      * the delay is bounded (8 s at most) and expires with its 15-minute window: nothing is ever locked permanently;
//      * the key does not depend on whether the account exists: an unknown email earns the same counter and the same delays as a real one, and every wrong
//        password gets the same 401 body;
//      * a successful login clears that account's failure state.
// A store failure FAILS CLOSED at the gate (503). Bookkeeping that fails AFTER a decision was made is logged and never changes a correct login's outcome.
// ---------------------------------------------------------------------------

export const LOGIN_IP_LIMITER = 'login-ip';
export const LOGIN_ACCOUNT_LIMITER = 'login-account';
export const LOGIN_IP_MAX_FAILURES = 20;
export const LOGIN_IP_WINDOW_MS = 15 * 60_000;
export const LOGIN_ACCOUNT_WINDOW_MS = 15 * 60_000;
export const LOGIN_DELAY_FREE_FAILURES = 3;
export const LOGIN_DELAY_MAX_MS = 8_000;

/** The delay applied to the response of the Nth wrong password within the window: 0 for the first 3, then 1 s, 2 s, 4 s, and 8 s at most. */
export function loginDelayMs(failures: number): number {
  if (!Number.isFinite(failures) || failures <= LOGIN_DELAY_FREE_FAILURES) return 0;
  return Math.min(LOGIN_DELAY_MAX_MS, 1_000 * 2 ** Math.min(failures - LOGIN_DELAY_FREE_FAILURES - 1, 10));
}

/** The account identity: school id and email normalized (case and surrounding space never create a second counter), joined by a character neither can contain. */
export function accountIdentity(schoolId: string, email: string): string {
  return `${schoolId.trim().toLowerCase()}\n${email.trim().toLowerCase()}`;
}

export interface LoginThrottleOptions {
  store?: () => RateLimitStore;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

export function createLoginThrottle(options: LoginThrottleOptions = {}) {
  const store = options.store ?? getDefaultRateLimitStore;
  const sleep = options.sleep ?? realSleep;
  /** The address counter this request reserved a unit on (set by the gate, consumed by exactly one outcome). */
  const reserved = new WeakMap<FastifyRequest, string>();

  const bookkeeping = async (request: FastifyRequest, event: string, work: () => Promise<unknown>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      // no identifier, no key
      request.log.error({ event, limiter: LOGIN_IP_LIMITER, err: error instanceof Error ? error.message : 'unknown error' }, 'login throttle bookkeeping failed');
    }
  };

  return {
    /** preHandler of POST /admin/login: reserve one unit of the client's failure allowance, or refuse. */
    async gate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
      const key = counterKey(LOGIN_IP_LIMITER, ipIdentity(request));
      let state;
      try {
        state = await store().hit(key, LOGIN_IP_WINDOW_MS);
      } catch (error) {
        handleStoreFailure(request, reply, LOGIN_IP_LIMITER, 'closed', error);
        return;
      }
      if (state.count > LOGIN_IP_MAX_FAILURES) {
        sendTooManyRequests(reply, state.retryAfterSeconds);
        return;
      }
      reserved.set(request, key);
    },

    /** The login succeeded: give the unit back and clear the account's failure state. */
    async recordSuccess(request: FastifyRequest, schoolId: string, email: string): Promise<void> {
      const ipKey = reserved.get(request);
      reserved.delete(request);
      if (ipKey) await bookkeeping(request, 'login_throttle_release_failed', () => store().release(ipKey));
      await bookkeeping(request, 'login_throttle_clear_failed', () => store().clear(counterKey(LOGIN_ACCOUNT_LIMITER, accountIdentity(schoolId, email))));
    },

    /** The request ended without a verdict on the password (invalid body, server error): it is not an authentication failure, so give the unit back. */
    async recordNoVerdict(request: FastifyRequest): Promise<void> {
      const ipKey = reserved.get(request);
      reserved.delete(request);
      if (ipKey) await bookkeeping(request, 'login_throttle_release_failed', () => store().release(ipKey));
    },

    /** The password was checked and is WRONG (or the account is unknown: indistinguishable). The address unit stays used; count it on the account and delay this response. */
    async recordFailure(request: FastifyRequest, schoolId: string, email: string): Promise<number> {
      reserved.delete(request); // the reservation stays consumed
      let delay = LOGIN_DELAY_MAX_MS; // if the account counter cannot be read, assume the worst: the delay is the only cost of this
      try {
        const state = await store().hit(counterKey(LOGIN_ACCOUNT_LIMITER, accountIdentity(schoolId, email)), LOGIN_ACCOUNT_WINDOW_MS);
        delay = loginDelayMs(state.count);
      } catch (error) {
        request.log.error({ event: 'login_throttle_account_unavailable', limiter: LOGIN_ACCOUNT_LIMITER, err: error instanceof Error ? error.message : 'unknown error' }, 'login throttle account counter unavailable');
      }
      if (delay > 0) await sleep(delay);
      return delay;
    },
  };
}

export type LoginThrottle = ReturnType<typeof createLoginThrottle>;
