import { AppError } from '../../utils/errors.js';

// ---------------------------------------------------------------------------
// WHO MAY USE A SCHOOL. One pure rule, evaluated on EVERY authenticated school request (and at login), so a change made by the platform owner takes effect at once
// for sessions that are already open. Nothing here deletes data: a refused school keeps everything and is let back in when the cause is removed.
//
//   0. the school record is MISSING (no status at all)                  -> 403 SCHOOL_NOT_FOUND          (fail closed: only a real ACTIVE row can pass)
//   1. the school is SUSPENDED (School.status)                          -> 403 SCHOOL_SUSPENDED          (manual, independent of the subscription)
//   2. the school has a subscription and it does not permit access:
//        status CANCELLED / SUSPENDED / EXPIRED                          -> 403 SUBSCRIPTION_CANCELLED / _SUSPENDED / _EXPIRED
//        status TRIAL or ACTIVE but today (UTC) is before startDate      -> 403 SUBSCRIPTION_NOT_STARTED
//        status TRIAL or ACTIVE but today (UTC) is after endDate + grace -> 403 SUBSCRIPTION_EXPIRED   (judged by date at each request: no scheduled job is needed)
//   3. the school has NO subscription row                                 -> allowed. Every school that existed before subscriptions (and any school created by the
//        deprecated public route) is unmetered and keeps access. The owner-controlled creation flow always creates a subscription.
//
// The access policy is SUBSCRIPTION_GRACE_DAYS: how many days after endDate a TRIAL/ACTIVE subscription still permits access (default 0, maximum 90).
// ---------------------------------------------------------------------------

export type SubscriptionStatusValue = 'TRIAL' | 'ACTIVE' | 'EXPIRED' | 'CANCELLED' | 'SUSPENDED';

export interface SchoolAccessInput {
  /** The school's status, or undefined/null when the school record is missing. ONLY 'ACTIVE' passes: a missing or unknown status is refused. */
  status?: 'ACTIVE' | 'SUSPENDED' | undefined | null;
  subscription?: { status: SubscriptionStatusValue; startDate: Date; endDate: Date } | null | undefined;
}

export type AccessCode = 'SCHOOL_NOT_FOUND' | 'SCHOOL_SUSPENDED' | 'SUBSCRIPTION_NOT_STARTED' | 'SUBSCRIPTION_EXPIRED' | 'SUBSCRIPTION_CANCELLED' | 'SUBSCRIPTION_SUSPENDED';
export type AccessVerdict = { allowed: true } | { allowed: false; code: AccessCode; message: string };

export const MAX_SUBSCRIPTION_GRACE_DAYS = 90;
const DAY_MS = 86_400_000;

export function resolveSubscriptionGraceDays(env: Record<string, string | undefined>): number {
  const raw = env.SUBSCRIPTION_GRACE_DAYS?.trim() ?? '';
  if (raw === '') return 0;
  if (!/^\d+$/.test(raw)) throw new Error('SUBSCRIPTION_GRACE_DAYS must be a whole number of days');
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days > MAX_SUBSCRIPTION_GRACE_DAYS) throw new Error(`SUBSCRIPTION_GRACE_DAYS must be between 0 and ${MAX_SUBSCRIPTION_GRACE_DAYS}`);
  return days;
}

let graceDays = 0;
/** Called once at startup (buildApp) with the validated setting. */
export function setSubscriptionGraceDays(days: number): void { graceDays = days; }
export const getSubscriptionGraceDays = (): number => graceDays;

const MESSAGES: Record<AccessCode, string> = {
  SCHOOL_NOT_FOUND: 'This school is not available. Contact the platform administrator.',
  SCHOOL_SUSPENDED: 'This school account is suspended. Contact the platform administrator.',
  SUBSCRIPTION_NOT_STARTED: 'This school\'s subscription has not started yet. Contact the platform administrator.',
  SUBSCRIPTION_EXPIRED: 'This school\'s subscription has expired. Contact the platform administrator.',
  SUBSCRIPTION_CANCELLED: 'This school\'s subscription was cancelled. Contact the platform administrator.',
  SUBSCRIPTION_SUSPENDED: 'This school\'s subscription is suspended. Contact the platform administrator.',
};
const deny = (code: AccessCode): AccessVerdict => ({ allowed: false, code, message: MESSAGES[code] });

/** The calendar date (UTC) of an instant, as the instant of its midnight: what a DATE column holds. */
export const utcDay = (now: Date): number => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

export function evaluateSchoolAccess(input: SchoolAccessInput, now: Date = new Date(), grace: number = graceDays): AccessVerdict {
  if (input.status === 'SUSPENDED') return deny('SCHOOL_SUSPENDED');
  if (input.status !== 'ACTIVE') return deny('SCHOOL_NOT_FOUND'); // a missing school record (undefined/null) or any unknown value: never allowed
  const sub = input.subscription;
  if (!sub) return { allowed: true };
  if (sub.status === 'CANCELLED') return deny('SUBSCRIPTION_CANCELLED');
  if (sub.status === 'SUSPENDED') return deny('SUBSCRIPTION_SUSPENDED');
  if (sub.status === 'EXPIRED') return deny('SUBSCRIPTION_EXPIRED');
  const today = utcDay(now);
  if (today < sub.startDate.getTime()) return deny('SUBSCRIPTION_NOT_STARTED');
  if (today > sub.endDate.getTime() + grace * DAY_MS) return deny('SUBSCRIPTION_EXPIRED');
  return { allowed: true };
}

/** Throws the 403 for a refused school (the same answer at login and on every later request). */
export function assertSchoolAccess(input: SchoolAccessInput, now?: Date): void {
  const verdict = evaluateSchoolAccess(input, now);
  if (!verdict.allowed) throw new AppError(403, verdict.message, undefined, verdict.code);
}
