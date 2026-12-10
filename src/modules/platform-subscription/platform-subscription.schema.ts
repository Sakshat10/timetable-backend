import { z } from 'zod';
import { PLAN, calendarDate } from '../platform-school/platform-school.schema.js';
import { utcDay } from '../school-access/school-access.js';
import { SUBSCRIPTION_STATUSES } from '../platform-operations/platform-http.js';

// The same field rules as school creation (plan identifier, calendar dates, strict objects), applied to ONE school's subscription. No prices, no payment fields.
const plan = z.string({ error: 'plan must be a string' }).trim().regex(PLAN, 'plan must be a short identifier (letters, numbers, . _ -; at most 50 characters)');
const orderMessage = 'endDate must not be before startDate';

/** POST /api/platform/schools/:id/subscription: create the school's subscription (only when it has none). */
export const createSubscriptionSchema = z
  .strictObject({
    plan: z.string({ error: 'plan is required' }).trim().regex(PLAN, 'plan must be a short identifier (letters, numbers, . _ -; at most 50 characters)'),
    /** TRIAL or ACTIVE (default ACTIVE); the other states are reached later by an update. */
    status: z.enum(['TRIAL', 'ACTIVE']).optional(),
    startDate: calendarDate('startDate'),
    endDate: calendarDate('endDate'),
  })
  .superRefine((v, ctx) => {
    if (v.endDate < v.startDate) ctx.addIssue({ code: 'custom', path: ['endDate'], message: orderMessage });
    else if (Date.parse(`${v.endDate}T00:00:00Z`) < utcDay(new Date())) ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'endDate is already in the past' });
  });

/** PATCH /api/platform/schools/:id/subscription: change the plan, the status and/or the dates. At least one field. */
export const updateSubscriptionSchema = z
  .strictObject({
    plan: plan.optional(),
    status: z.enum(SUBSCRIPTION_STATUSES).optional(),
    startDate: calendarDate('startDate').optional(),
    endDate: calendarDate('endDate').optional(),
  })
  .superRefine((v, ctx) => {
    if (Object.values(v).every((x) => x === undefined)) ctx.addIssue({ code: 'custom', path: [], message: 'Provide at least one of plan, status, startDate, endDate' });
    if (v.startDate !== undefined && v.endDate !== undefined && v.endDate < v.startDate) ctx.addIssue({ code: 'custom', path: ['endDate'], message: orderMessage });
  });

export const MAX_EXTENSION_DAYS = 3660;

/** POST /api/platform/schools/:id/subscription/extend: move the end date later. Exactly one of endDate (the new end date) or days (added to the current one). */
export const extendSubscriptionSchema = z
  .strictObject({
    endDate: calendarDate('endDate').optional(),
    days: z.number({ error: 'days must be an integer' }).int('days must be an integer').min(1, 'days must be at least 1').max(MAX_EXTENSION_DAYS, `days must not exceed ${MAX_EXTENSION_DAYS}`).optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.endDate === undefined) === (v.days === undefined)) ctx.addIssue({ code: 'custom', path: [], message: 'Provide exactly one of endDate or days' });
  });

export type CreateSubscriptionInput = z.infer<typeof createSubscriptionSchema>;
export type UpdateSubscriptionInput = z.infer<typeof updateSubscriptionSchema>;
export type ExtendSubscriptionInput = z.infer<typeof extendSubscriptionSchema>;
