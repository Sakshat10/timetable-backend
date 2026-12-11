import { timingSafeEqual } from 'node:crypto';
import { type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { counterKey, getDefaultRateLimitStore } from '../../middleware/rate-limit.distributed.js';
import { withStoreTimeout, type RateLimitStore } from '../../middleware/rate-limit.store.js';
import { AppError } from '../../utils/errors.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { invitationStatus } from '../registration-invitation/registration-invitation.service.js';

// ---------------------------------------------------------------------------
// Audit of REFUSED school-administrator registrations (SCHOOL_ADMIN_REGISTRATION_FAILED), designed so it can neither fill the append-only audit table nor
// change, slow down or reveal anything in the registration's answer (security review L-1, L-3).
//
//  * It runs AFTER the answer is decided and is NOT awaited by the request: its extra work (only for schools that exist) cannot show up in the response time, so
//    timing does not tell an existing school id from an unknown one. Every error is caught and logged as an event name only; it never throws.
//  * Only a school that EXISTS is audited: random ids write nothing (and create no counter).
//  * It is BOUNDED by shared PostgreSQL counters (correct across instances): at most AUDIT_PER_SCHOOL_MAX events per school and AUDIT_GLOBAL_MAX in total per
//    AUDIT_WINDOW_MS. The first event past a school's cap is written once more with `suppressedFurther: true`, then nothing until the window ends. If the
//    counter store is unavailable, nothing is written (fail closed for the WRITE; the registration answer is unaffected).
//  * Metadata is a reason category (and the access code for a refused school) only: never the code, its hash, the email or the password.
// ---------------------------------------------------------------------------

export const AUDIT_PER_SCHOOL_MAX = 20;
export const AUDIT_GLOBAL_MAX = 200;
export const AUDIT_WINDOW_MS = 60 * 60_000;
export const AUDIT_SCHOOL_LIMITER = 'registration-audit-school';
export const AUDIT_GLOBAL_LIMITER = 'registration-audit-global';
/** The whole audit step (lookup, counters, insert) is abandoned after this long. */
export const AUDIT_TIMEOUT_MS = 2_000;

type AuditDb = Pick<PrismaClient, 'school' | 'platformAuditEvent'>;
type Logger = { error: (obj: object, msg: string) => void };

export interface RegistrationFailureAuditorOptions {
  db?: AuditDb;
  store?: () => RateLimitStore;
  timeoutMs?: number;
  log?: Logger;
}

/** The reason category of a refusal, from the error and the school's invitation row (compared by hash, in constant time). */
export function failureReason(
  error: AppError,
  row: { tokenHash: string; createdAt: Date; expiresAt: Date; consumedAt: Date | null; revokedAt: Date | null } | null,
  tokenHash: string
): string {
  if (error.statusCode === 403) return 'SCHOOL_ACCESS_REFUSED';
  if (error.statusCode === 409) return 'SCHOOL_HAS_ADMIN';
  const sameCode = row !== null && row.tokenHash.length === tokenHash.length && timingSafeEqual(Buffer.from(row.tokenHash), Buffer.from(tokenHash));
  const status = sameCode ? invitationStatus(row) : 'INVALID';
  return status === 'CONSUMED' ? 'CODE_CONSUMED' : status === 'REVOKED' ? 'CODE_REVOKED' : status === 'EXPIRED' ? 'CODE_EXPIRED' : 'INVALID_CODE';
}

export function createRegistrationFailureAuditor(options: RegistrationFailureAuditorOptions = {}) {
  const db = options.db ?? prisma;
  const store = options.store ?? getDefaultRateLimitStore;
  const timeoutMs = options.timeoutMs ?? AUDIT_TIMEOUT_MS;
  const log: Logger = options.log ?? { error: (obj, msg) => console.error(JSON.stringify({ ...obj, msg })) };
  const inFlight = new Set<Promise<void>>();

  async function write(schoolId: string, tokenHash: string, error: AppError): Promise<void> {
    const school = await db.school.findUnique({
      where: { id: schoolId },
      select: { id: true, setupToken: { select: { tokenHash: true, createdAt: true, expiresAt: true, consumedAt: true, revokedAt: true } } },
    });
    if (!school) return;
    const perSchool = await store().hit(counterKey(AUDIT_SCHOOL_LIMITER, `school:${schoolId}`), AUDIT_WINDOW_MS);
    const global = await store().hit(counterKey(AUDIT_GLOBAL_LIMITER, 'all'), AUDIT_WINDOW_MS);
    if (global.count > AUDIT_GLOBAL_MAX || perSchool.count > AUDIT_PER_SCHOOL_MAX + 1) return;
    const suppressed = perSchool.count === AUDIT_PER_SCHOOL_MAX + 1;
    await recordAuditEvent(db, {
      actorType: 'SYSTEM',
      actorId: null,
      action: 'SCHOOL_ADMIN_REGISTRATION_FAILED',
      targetType: 'SCHOOL',
      targetId: schoolId,
      schoolId,
      metadata: { reason: failureReason(error, school.setupToken, tokenHash), ...(error.code ? { accessCode: error.code } : {}), ...(suppressed ? { suppressedFurther: true } : {}) },
    });
  }

  return {
    /**
     * Schedule the audit of one refused registration and return at once. Only 401/403/409 refusals are audited (a validation error never reaches the service;
     * an unexpected error is not a refusal).
     */
    record(schoolId: string, tokenHash: string, error: unknown): void {
      if (!(error instanceof AppError) || ![401, 403, 409].includes(error.statusCode)) return;
      const job = withStoreTimeout(write(schoolId, tokenHash, error), timeoutMs).catch((e: unknown) => {
        log.error({ event: 'registration_failure_audit_failed', err: e instanceof Error ? e.message : 'unknown error' }, 'failed-registration audit was not written');
      });
      inFlight.add(job);
      void job.finally(() => inFlight.delete(job));
    },
    /** Wait for every scheduled audit (tests and graceful shutdown). */
    async settle(): Promise<void> {
      await Promise.all([...inFlight]);
    },
  };
}

export type RegistrationFailureAuditor = ReturnType<typeof createRegistrationFailureAuditor>;
export const registrationFailureAuditor = createRegistrationFailureAuditor();
