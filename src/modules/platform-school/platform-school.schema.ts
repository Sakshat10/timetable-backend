import { z } from 'zod';
import { schoolTypeEnum } from '../school/school.schema.js';
import { utcDay } from '../school-access/school-access.js';

/** A calendar date as YYYY-MM-DD (UTC). A date that does not exist (2026-02-30) is refused. */
export const calendarDate = (field: string) =>
  z
    .string({ error: `${field} is required` })
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${field} must be a date as YYYY-MM-DD`)
    .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, `${field} is not a real calendar date`);

export const PLAN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,49}$/;

/**
 * POST /api/platform/schools. STRICT: an unknown field is a 400, so a caller-supplied school UUID (`id`, `schoolId`) can never be accepted, ignored or trusted: the
 * backend generates the id. The initial administrator's EMAIL IS REQUIRED: school login is by school id + email, and Admin.email is mandatory, so a school without
 * one could not sign in (no other login mechanism exists, and none is invented here).
 */
export const createPlatformSchoolSchema = z
  .strictObject({
    schoolName: z.string({ error: 'schoolName is required' }).trim().min(1, 'School name is required').max(200, 'School name must not exceed 200 characters'),
    shortCode: z
      .string({ error: 'shortCode is required' })
      .trim()
      .toUpperCase()
      .min(1, 'School code is required')
      .max(50, 'School code must not exceed 50 characters')
      .regex(/^[A-Z0-9_-]+$/, 'School code must contain only letters, numbers, hyphens, and underscores'),
    schoolType: schoolTypeEnum,
    adminName: z.string({ error: 'adminName is required' }).trim().min(1, 'Administrator name is required').max(200, 'Administrator name must not exceed 200 characters'),
    adminEmail: z.string({ error: 'adminEmail is required' }).trim().max(254, 'Email is too long').email('Invalid email format').toLowerCase(),
    subscriptionPlan: z.string({ error: 'subscriptionPlan is required' }).trim().regex(PLAN, 'subscriptionPlan must be a short identifier (letters, numbers, . _ -; at most 50 characters)'),
    /** Optional: TRIAL or ACTIVE (default ACTIVE). The other statuses are reached later (expiry, cancellation, suspension), never at creation. */
    subscriptionStatus: z.enum(['TRIAL', 'ACTIVE']).optional(),
    subscriptionStartDate: calendarDate('subscriptionStartDate'),
    subscriptionEndDate: calendarDate('subscriptionEndDate'),
  })
  .superRefine((v, ctx) => {
    if (v.subscriptionEndDate < v.subscriptionStartDate) ctx.addIssue({ code: 'custom', path: ['subscriptionEndDate'], message: 'subscriptionEndDate must not be before subscriptionStartDate' });
    else if (Date.parse(`${v.subscriptionEndDate}T00:00:00Z`) < utcDay(new Date())) ctx.addIssue({ code: 'custom', path: ['subscriptionEndDate'], message: 'subscriptionEndDate is already in the past' });
  });

export const platformSchoolParamSchema = z.strictObject({ id: z.string().uuid('Invalid school ID format') });

export const SUBSCRIPTION_FILTERS = ['TRIAL', 'ACTIVE', 'EXPIRED', 'CANCELLED', 'SUSPENDED', 'NONE'] as const;
export const PLATFORM_LIST_MAX = 200;
export const PLATFORM_LIST_DEFAULT = 50;

export const listPlatformSchoolsQuerySchema = z.strictObject({
  search: z.string().trim().min(1).max(100).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  /** A subscription status, or NONE for schools without a subscription. */
  subscriptionStatus: z.enum(SUBSCRIPTION_FILTERS).optional(),
  limit: z.coerce.number({ error: 'limit must be an integer' }).int('limit must be an integer').min(1, `limit must be between 1 and ${PLATFORM_LIST_MAX}`).max(PLATFORM_LIST_MAX, `limit must be between 1 and ${PLATFORM_LIST_MAX}`).optional(),
  offset: z.coerce.number({ error: 'offset must be an integer' }).int('offset must be an integer').min(0, 'offset must not be negative').max(10_000_000, 'offset is too large').optional(),
});

export type CreatePlatformSchoolInput = z.infer<typeof createPlatformSchoolSchema>;
export type ListPlatformSchoolsQuery = z.infer<typeof listPlatformSchoolsQuerySchema>;

/** PATCH /api/platform/schools/:id/suspend. The reason is optional free text kept ONLY in the audit event (never returned to the school). */
export const suspendSchoolSchema = z.strictObject({
  reason: z.string().trim().min(1, 'reason must not be blank').max(500, 'reason must not exceed 500 characters').optional(),
});
/** PATCH /api/platform/schools/:id/reactivate takes no body (an empty object is accepted; anything else is a 400). */
export const reactivateSchoolSchema = z.strictObject({});
