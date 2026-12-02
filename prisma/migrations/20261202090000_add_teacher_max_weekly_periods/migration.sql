-- Teacher workload capacity: the most periods per week a teacher may teach. ADDITIVE ONLY: one nullable column; no existing row is changed (NULL = not configured,
-- so the system default, the 32-period ceiling, keeps applying to every existing teacher exactly as before).
-- The ceiling (32) is the system's weekly workload limit (MAX_TEACHER_PERIODS_PER_WEEK, mirrored by the solver contract); the CHECK keeps the column inside it.

-- AlterTable
ALTER TABLE "teachers" ADD COLUMN "maxWeeklyPeriods" INTEGER;

-- AddCheck
ALTER TABLE "teachers" ADD CONSTRAINT "teachers_maxWeeklyPeriods_check" CHECK ("maxWeeklyPeriods" IS NULL OR ("maxWeeklyPeriods" >= 1 AND "maxWeeklyPeriods" <= 32));
