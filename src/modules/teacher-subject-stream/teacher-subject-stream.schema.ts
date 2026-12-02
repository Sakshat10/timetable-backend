import { z } from 'zod';

// Add ONE stream (like POST .../grades)
export const createTeacherSubjectStreamSchema = z.object({
  streamId: z.string().uuid('Invalid stream ID format'),
});

// Replace the set of stream eligibilities of the link within ONE academic year (an empty list removes them all). A stream may appear once.
export const replaceTeacherSubjectStreamsSchema = z.object({
  /** The (DRAFT) academic year whose stream eligibilities are replaced; every streamId must belong to it. Other years are never touched. */
  academicYearId: z.string().uuid('Invalid academic year ID format'),
  streamIds: z.array(z.string().uuid('Invalid stream ID format')).max(200, 'At most 200 streams can be set at once'),
});

export const teacherSubjectIdParamSchema = z.object({
  teacherSubjectId: z.string().uuid('Invalid teacher-subject ID format'),
});

export const teacherSubjectStreamParamSchema = z.object({
  teacherSubjectId: z.string().uuid('Invalid teacher-subject ID format'),
  streamId: z.string().uuid('Invalid stream ID format'),
});

export type CreateTeacherSubjectStreamInput = z.infer<typeof createTeacherSubjectStreamSchema>;
export type ReplaceTeacherSubjectStreamsInput = z.infer<typeof replaceTeacherSubjectStreamsSchema>;
export type TeacherSubjectIdParam = z.infer<typeof teacherSubjectIdParamSchema>;
export type TeacherSubjectStreamParam = z.infer<typeof teacherSubjectStreamParamSchema>;
