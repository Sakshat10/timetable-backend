import { MAX_TEACHER_PERIODS_PER_WEEK } from '../modules/timetable-feasibility/timetable-feasibility.schema.js';

/**
 * THE rule for how many periods per week a teacher can teach. One implementation, used by feasibility, the generation normalizer (which hands each teacher's value to the
 * solver as `weeklyCapacity`), the generation locks, and the workload API.
 *
 *   configured  teacher.maxWeeklyPeriods: an integer 1..MAX_TEACHER_PERIODS_PER_WEEK, or null/undefined = not configured
 *   default     MAX_TEACHER_PERIODS_PER_WEEK (32), the system's weekly workload limit: what every teacher had before the limit became configurable
 *   effective   configured ?? default
 *   capacity    min(effective, the school's weekly slots): nobody can teach more periods than the week has
 */
export const HARD_MAX_WEEKLY_PERIODS = MAX_TEACHER_PERIODS_PER_WEEK;
export const DEFAULT_MAX_WEEKLY_PERIODS = MAX_TEACHER_PERIODS_PER_WEEK;

export function isValidWeeklyLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= HARD_MAX_WEEKLY_PERIODS;
}

/** The teacher's configured maximum, or the system default when none is configured (or a stored value is somehow out of range: never trusted beyond the ceiling). */
export function effectiveMaxWeeklyPeriods(configured: number | null | undefined): number {
  return isValidWeeklyLimit(configured) ? configured : DEFAULT_MAX_WEEKLY_PERIODS;
}

/** The weekly capacity of a teacher in a school whose week has `weeklySlots` slots (null: no usable schedule, only the limit applies). */
export function weeklyCapacityOf(configured: number | null | undefined, weeklySlots: number | null): number {
  const max = effectiveMaxWeeklyPeriods(configured);
  return weeklySlots === null ? max : Math.min(max, weeklySlots);
}
