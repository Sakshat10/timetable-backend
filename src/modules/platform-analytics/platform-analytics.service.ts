import { Prisma, type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { getSubscriptionGraceDays } from '../school-access/school-access.js';

export const ANALYTICS_MONTHS_DEFAULT = 12;
export const ANALYTICS_MONTHS_MAX = 60;

interface CountsRow {
  total: number;
  active_schools: number;
  suspended_schools: number;
  without_subscription: number;
  sub_active: number;
  sub_trial: number;
  sub_expired: number;
  sub_not_started: number;
  sub_cancelled: number;
  sub_suspended: number;
  today: string;
}

/**
 * Platform analytics: counts derived from the database, nothing else. No revenue, no payments, no usage estimates (none of that exists).
 *
 * DEFINITIONS
 *  - Time zone: everything is UTC. "Today" is the UTC calendar date; subscription dates are calendar dates (UTC); `schools.createdAt` is stored as UTC, so a school
 *    belongs to the UTC calendar month in which it was created. Months are calendar months, from the first day 00:00 UTC.
 *  - School counts come from School.status (the account state): active + suspended = total.
 *  - Subscription counts are EFFECTIVE as of today (UTC), with the same SUBSCRIPTION_GRACE_DAYS as the access rule, and are mutually exclusive: every school falls in exactly
 *    one of active / trial / expired / notStarted / cancelled / suspended / none, so they add up to `total`.
 *      active      status ACTIVE, started, and not past endDate + grace
 *      trial       status TRIAL, started, and not past endDate + grace
 *      expired     status EXPIRED, or status ACTIVE/TRIAL and past endDate + grace (expiry by date counts even though no job has changed the stored status)
 *      notStarted  status ACTIVE/TRIAL and startDate is after today
 *      cancelled / suspended   the stored status
 *      none        no subscription row (unmetered legacy schools; see the platform-school README)
 *    These count the SUBSCRIPTION, not whether the school can sign in (a suspended school with an active subscription is in both `suspendedSchools` and `active`).
 *
 * Two aggregate queries in total, whatever the number of schools: no per-school queries.
 */
export class PlatformAnalyticsService {
  constructor(private readonly db: PrismaClient = prisma) {}

  async overview(months: number = ANALYTICS_MONTHS_DEFAULT) {
    const grace = getSubscriptionGraceDays();
    const [counts, monthly] = await Promise.all([
      this.db.$queryRaw<CountsRow[]>(Prisma.sql`
        WITH t AS (SELECT (now() AT TIME ZONE 'UTC')::date AS today)
        SELECT
          count(*)::int                                                                                   AS total,
          (count(*) FILTER (WHERE s."status" = 'ACTIVE'))::int                                            AS active_schools,
          (count(*) FILTER (WHERE s."status" = 'SUSPENDED'))::int                                         AS suspended_schools,
          (count(*) FILTER (WHERE sub."id" IS NULL))::int                                                 AS without_subscription,
          (count(*) FILTER (WHERE sub."status" = 'ACTIVE' AND sub."startDate" <= t.today AND sub."endDate" + ${grace}::int >= t.today))::int AS sub_active,
          (count(*) FILTER (WHERE sub."status" = 'TRIAL'  AND sub."startDate" <= t.today AND sub."endDate" + ${grace}::int >= t.today))::int AS sub_trial,
          (count(*) FILTER (WHERE sub."status" = 'EXPIRED' OR (sub."status" IN ('ACTIVE','TRIAL') AND sub."endDate" + ${grace}::int < t.today)))::int AS sub_expired,
          (count(*) FILTER (WHERE sub."status" IN ('ACTIVE','TRIAL') AND sub."startDate" > t.today))::int AS sub_not_started,
          (count(*) FILTER (WHERE sub."status" = 'CANCELLED'))::int                                       AS sub_cancelled,
          (count(*) FILTER (WHERE sub."status" = 'SUSPENDED'))::int                                       AS sub_suspended,
          to_char(max(t.today), 'YYYY-MM-DD')                                                             AS today
        FROM "schools" s
        LEFT JOIN "school_subscriptions" sub ON sub."schoolId" = s."id"
        CROSS JOIN t
      `),
      this.db.$queryRaw<Array<{ month: string; count: number }>>(Prisma.sql`
        SELECT to_char(m.month, 'YYYY-MM') AS month, count(s."id")::int AS count
        FROM generate_series(
               date_trunc('month', now() AT TIME ZONE 'UTC') - ((${months}::int - 1) * interval '1 month'),
               date_trunc('month', now() AT TIME ZONE 'UTC'),
               interval '1 month') AS m(month)
        LEFT JOIN "schools" s ON date_trunc('month', s."createdAt") = m.month
        GROUP BY m.month
        ORDER BY m.month
      `),
    ]);
    const c = counts[0]!;
    return {
      generatedAt: new Date().toISOString(),
      timeZone: 'UTC',
      asOfDate: c.today,
      subscriptionGraceDays: grace,
      schools: { total: c.total, active: c.active_schools, suspended: c.suspended_schools },
      subscriptions: {
        active: c.sub_active,
        trial: c.sub_trial,
        expired: c.sub_expired,
        notStarted: c.sub_not_started,
        cancelled: c.sub_cancelled,
        suspended: c.sub_suspended,
        none: c.without_subscription,
      },
      schoolsCreatedByMonth: monthly.map((m) => ({ month: m.month, count: m.count })),
    };
  }
}

export const platformAnalyticsService = new PlatformAnalyticsService();
