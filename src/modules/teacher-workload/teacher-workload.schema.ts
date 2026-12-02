import { z } from 'zod';
import { HARD_MAX_WEEKLY_PERIODS } from '../../utils/teacher-capacity.js';
import { pageQueryShape } from '../../utils/list-bounds.js';

const limitMessage = `maxWeeklyPeriods must be a whole number between 1 and ${HARD_MAX_WEEKLY_PERIODS}, or null to use the system default`;

/** PATCH body. A whole number 1..32, or null to remove the configured maximum (the system default applies again). Anything else is a 400. */
export const updateTeacherWorkloadSchema = z.strictObject({
  maxWeeklyPeriods: z
    .union([
      z.number({ error: limitMessage }).int(limitMessage).min(1, limitMessage).max(HARD_MAX_WEEKLY_PERIODS, limitMessage),
      z.null(),
    ], { error: limitMessage }),
});

export const teacherWorkloadParamSchema = z.object({ teacherId: z.string().uuid('Invalid teacher ID format') });

/** GET one teacher: the academic year whose workload is read. */
export const teacherWorkloadQuerySchema = z.object({ academicYearId: z.string().uuid('Invalid academic year ID format') });

/** GET all teachers of the school. */
export const teacherWorkloadListQuerySchema = z.object({
  academicYearId: z.string().uuid('Invalid academic year ID format'),
  isActive: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional(),
  ...pageQueryShape,
});

export type UpdateTeacherWorkloadInput = z.infer<typeof updateTeacherWorkloadSchema>;
export type TeacherWorkloadParam = z.infer<typeof teacherWorkloadParamSchema>;
export type TeacherWorkloadQuery = z.infer<typeof teacherWorkloadQuerySchema>;
export type TeacherWorkloadListQuery = z.infer<typeof teacherWorkloadListQuerySchema>;
