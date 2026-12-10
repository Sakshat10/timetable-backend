import { type FastifyRequest } from 'fastify';
import { type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { counterKey, getDefaultRateLimitStore, hashIdentifier, ipIdentity } from '../../middleware/rate-limit.distributed.js';
import { accountIdentity } from '../../middleware/login-throttle.js';
import { OWNER_THROTTLE_SCOPE } from '../../middleware/owner-login-throttle.js';
import { withStoreTimeout, type RateLimitStore } from '../../middleware/rate-limit.store.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';

// ---------------------------------------------------------------------------
// Audit of FAILED owner logins, designed so that the audit can neither become a denial-of-service vector nor weaken the login throttle.
//
//  * It runs only AFTER the verdict, and AFTER the throttle has already counted the attempt (the address unit and the account unit are reserved BEFORE the password is
//    verified, see owner-login-throttle.ts). A slow, failing or unavailable audit store therefore cannot let one more guess through, and the request's outcome (401)
//    never depends on it: every error here is caught, logged (event name and message only) and swallowed.
//  * It is BOUNDED. A request over the address limit (429) or refused for a store outage (503) writes nothing. Of the failures that did reach verification, at most
//    FAILED_LOGIN_AUDIT_PER_ACCOUNT events per account and FAILED_LOGIN_AUDIT_GLOBAL_MAX events in total are written per window; the first one beyond a per-account cap
//    writes a single "suppressedFurther" marker, then nothing. A botnet spraying thousands of addresses can add at most the global cap of rows per window.
//    The caps use the same shared PostgreSQL counters as the throttle, so they hold across instances.
//  * It stores NO personal data: the target is a KEYED HASH of the attempted email (the same email always maps to the same id, so repeated attempts can be
//    correlated, but the email cannot be read back), the client address is a keyed hash too, and the event says nothing about WHY it failed (an unknown email, a
//    wrong password and an inactive owner are indistinguishable, as in the response).
// ---------------------------------------------------------------------------

export const FAILED_LOGIN_AUDIT_PER_ACCOUNT = 5;
export const FAILED_LOGIN_AUDIT_GLOBAL_MAX = 200;
export const FAILED_LOGIN_AUDIT_WINDOW_MS = 15 * 60_000;
export const FAILED_LOGIN_AUDIT_ACCOUNT_LIMITER = 'owner-audit-failed-account';
export const FAILED_LOGIN_AUDIT_GLOBAL_LIMITER = 'owner-audit-failed-global';
/** The whole audit step (counters and insert) may take this long, then it is abandoned (the login's answer does not wait longer). */
export const FAILED_LOGIN_AUDIT_TIMEOUT_MS = 2_000;

export interface FailedLoginAuditorOptions {
  db?: Pick<PrismaClient, 'platformAuditEvent'>;
  store?: () => RateLimitStore;
  timeoutMs?: number;
}

/** The keyed-hash audit identity of the client address of a request (never the address itself). */
export const auditClient = (request: FastifyRequest): string => hashIdentifier(ipIdentity(request), 'owner-audit-client');

export function createFailedLoginAuditor(options: FailedLoginAuditorOptions = {}) {
  const db = options.db ?? prisma;
  const store = options.store ?? getDefaultRateLimitStore;
  const timeoutMs = options.timeoutMs ?? FAILED_LOGIN_AUDIT_TIMEOUT_MS;

  return {
    /** Record one failed login (after its verdict). Never throws and never changes the response. */
    async record(request: FastifyRequest, email: string): Promise<void> {
      try {
        await withStoreTimeout(
          (async () => {
            const account = await store().hit(counterKey(FAILED_LOGIN_AUDIT_ACCOUNT_LIMITER, accountIdentity(OWNER_THROTTLE_SCOPE, email)), FAILED_LOGIN_AUDIT_WINDOW_MS);
            const global = await store().hit(counterKey(FAILED_LOGIN_AUDIT_GLOBAL_LIMITER, 'all'), FAILED_LOGIN_AUDIT_WINDOW_MS);
            if (global.count > FAILED_LOGIN_AUDIT_GLOBAL_MAX || account.count > FAILED_LOGIN_AUDIT_PER_ACCOUNT + 1) return;
            const suppressed = account.count === FAILED_LOGIN_AUDIT_PER_ACCOUNT + 1;
            await recordAuditEvent(db, {
              actorType: 'SYSTEM',
              actorId: null,
              action: 'OWNER_LOGIN_FAILED',
              targetType: 'OWNER_LOGIN',
              targetId: hashIdentifier(email, 'owner-audit-target'),
              metadata: { client: auditClient(request), ...(suppressed ? { suppressedFurther: true } : {}) },
            });
          })(),
          timeoutMs
        );
      } catch (error) {
        request.log.error({ event: 'owner_login_audit_failed', err: error instanceof Error ? error.message : 'unknown error' }, 'owner failed-login audit was not written');
      }
    },
  };
}

export const failedLoginAuditor = createFailedLoginAuditor();
