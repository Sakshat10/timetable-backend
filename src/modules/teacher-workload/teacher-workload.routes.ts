import { type FastifyInstance } from 'fastify';
import { type FastifySchemaCompiler } from 'fastify';
import { teacherWorkloadController } from './teacher-workload.controller.js';
import { authMiddleware } from '../../middleware/auth.middleware.js';
import { HARD_MAX_WEEKLY_PERIODS } from '../../utils/teacher-capacity.js';
import { MAX_LIST_ROWS } from '../../utils/list-bounds.js';
import { type TeacherWorkloadListQuery, type TeacherWorkloadParam, type TeacherWorkloadQuery, type UpdateTeacherWorkloadInput } from './teacher-workload.schema.js';

// Validation is done by zod in the controller (strict integers, one error format); fastify must not coerce "28" into 28 or reshape the error first.
const deferToZodValidator: FastifySchemaCompiler<unknown> = () => (data) => ({ value: data });

const errorSchema = { type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' } } } as const;
const validationErrorSchema = {
  type: 'object',
  properties: { success: { type: 'boolean' }, message: { type: 'string' }, errors: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } } },
} as const;

const workloadProperties = {
  teacherId: { type: 'string', format: 'uuid' },
  name: { type: 'string' },
  isActive: { type: 'boolean' },
  maxWeeklyPeriods: { type: 'integer', description: `The effective weekly maximum: the configured value, or the system default (${HARD_MAX_WEEKLY_PERIODS}) when none is configured.` },
  configuredMaxWeeklyPeriods: { type: 'integer', nullable: true, description: 'The configured value; null = not configured (the system default applies).' },
  isDefault: { type: 'boolean', description: 'true when no maximum is configured.' },
  defaultMaxWeeklyPeriods: { type: 'integer', description: 'The system default, which is also the ceiling.' },
  hardMaxWeeklyPeriods: { type: 'integer', description: 'The system ceiling: a maximum above it is refused.' },
  academicYearId: { type: 'string', format: 'uuid', nullable: true },
  weeklySlots: { type: 'integer', nullable: true, description: 'Weekly slots of the year\'s schedule (days x periods per day); null when the year has no schedule. A teacher can never teach more periods than the week has slots.' },
  assignedPeriods: { type: 'integer', nullable: true, description: 'Periods per week of the teacher\'s EXPLICIT section assignments in the academic year (what feasibility counts as existing load). null when no academic year was given.' },
  scheduledPeriods: { type: 'integer', nullable: true, description: 'Lessons of the teacher in the year\'s PUBLISHED timetable (informational: includes teachers the generator allocated automatically).' },
  availableCapacity: { type: 'integer', nullable: true, description: 'max(0, min(maxWeeklyPeriods, weeklySlots) - assignedPeriods).' },
} as const;
const workloadSchema = { type: 'object', properties: workloadProperties } as const;

export async function teacherWorkloadRoutes(app: FastifyInstance): Promise<void> {
  // GET one teacher
  app.get<{ Params: TeacherWorkloadParam; Querystring: TeacherWorkloadQuery }>('/teachers/:teacherId/workload', {
    schema: {
      tags: ['Teacher Workload'],
      summary: 'Read a teacher\'s workload capacity',
      description:
        'The teacher\'s weekly maximum (configured, or the system default of 32), the periods currently assigned in the academic year, and the remaining available capacity. ' +
        'assignedPeriods counts explicit section assignments; scheduledPeriods counts the lessons of the published timetable.',
      security: [{ cookieAuth: [] }],
      params: { type: 'object', required: ['teacherId'], properties: { teacherId: { type: 'string', format: 'uuid' } } },
      querystring: { type: 'object', required: ['academicYearId'], properties: { academicYearId: { type: 'string', format: 'uuid' } } },
      response: {
        200: { description: 'Workload retrieved successfully', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: workloadSchema } },
        400: { description: 'Invalid or missing id', ...validationErrorSchema },
        401: { description: 'Authentication required', ...errorSchema },
        403: { description: 'Teacher or academic year belongs to another school', ...errorSchema },
        404: { description: 'Teacher or academic year not found', ...errorSchema },
      },
    },
    validatorCompiler: deferToZodValidator,
    preHandler: authMiddleware,
    handler: teacherWorkloadController.getWorkload.bind(teacherWorkloadController),
  });

  // GET all teachers
  app.get<{ Querystring: TeacherWorkloadListQuery }>('/teacher-workloads', {
    schema: {
      tags: ['Teacher Workload'],
      summary: 'Workload summary of the school\'s teachers',
      description:
        `One row per teacher (name order; at most ${MAX_LIST_ROWS} rows, pageable with limit/offset) with the same fields as the single-teacher read, plus totals in which every ` +
        'teacher is counted once. isActive filters active or inactive teachers. For the shared capacity of teachers across subjects, grades and streams see GET /timetable-feasibility ' +
        '(breakdown.subjectCapacity and the capacity errors).',
      security: [{ cookieAuth: [] }],
      querystring: {
        type: 'object',
        required: ['academicYearId'],
        properties: {
          academicYearId: { type: 'string', format: 'uuid' },
          isActive: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_ROWS },
          offset: { type: 'integer', minimum: 0 },
        },
      },
      response: {
        200: {
          description: 'Workloads retrieved successfully',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            data: {
              type: 'object',
              properties: {
                academicYearId: { type: 'string', format: 'uuid' },
                weeklySlots: { type: 'integer', nullable: true },
                defaultMaxWeeklyPeriods: { type: 'integer' },
                hardMaxWeeklyPeriods: { type: 'integer' },
                totals: {
                  type: 'object',
                  description: 'Sums over the teachers in this response. maxWeeklyPeriods is each teacher\'s capacity (limited by the weekly slots).',
                  properties: { teachers: { type: 'integer' }, maxWeeklyPeriods: { type: 'integer' }, assignedPeriods: { type: 'integer' }, scheduledPeriods: { type: 'integer' }, availableCapacity: { type: 'integer' } },
                },
                teachers: { type: 'array', items: workloadSchema },
              },
            },
          },
        },
        400: { description: 'Invalid or missing parameter', ...validationErrorSchema },
        401: { description: 'Authentication required', ...errorSchema },
        403: { description: 'Academic year belongs to another school', ...errorSchema },
        404: { description: 'Academic year not found', ...errorSchema },
      },
    },
    validatorCompiler: deferToZodValidator,
    preHandler: authMiddleware,
    handler: teacherWorkloadController.listWorkloads.bind(teacherWorkloadController),
  });

  // PATCH one teacher
  app.patch<{ Params: TeacherWorkloadParam; Body: UpdateTeacherWorkloadInput; Querystring: { academicYearId?: string } }>('/teachers/:teacherId/workload', {
    schema: {
      tags: ['Teacher Workload'],
      summary: 'Set a teacher\'s maximum weekly periods',
      description:
        `Body: { "maxWeeklyPeriods": 1..${HARD_MAX_WEEKLY_PERIODS} } sets the maximum, { "maxWeeklyPeriods": null } removes it (the system default of ${HARD_MAX_WEEKLY_PERIODS} applies). ` +
        'Zero, negative, fractional, non-numeric and above-ceiling values are 400. Lowering below the workload the teacher already carries in a DRAFT or ACTIVE academic year ' +
        '(explicit assignments, or lessons of the published timetable) is 409. Raising it only PERMITS more future assignments: nothing is assigned or changed, and published ' +
        'timetables are untouched. Existing drafts become stale (their configuration changed). Optional query academicYearId makes the answer include that year\'s assigned and available periods.',
      security: [{ cookieAuth: [] }],
      params: { type: 'object', required: ['teacherId'], properties: { teacherId: { type: 'string', format: 'uuid' } } },
      querystring: { type: 'object', properties: { academicYearId: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['maxWeeklyPeriods'], properties: { maxWeeklyPeriods: { type: 'integer', nullable: true, minimum: 1, maximum: HARD_MAX_WEEKLY_PERIODS } } },
      response: {
        200: { description: 'Workload updated successfully', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: workloadSchema } },
        400: { description: 'Invalid limit (zero, negative, fractional, non-numeric, above the ceiling) or invalid id', ...validationErrorSchema },
        401: { description: 'Authentication required', ...errorSchema },
        403: { description: 'Teacher or academic year belongs to another school', ...errorSchema },
        404: { description: 'Teacher or academic year not found', ...errorSchema },
        409: { description: 'The new maximum is below workload the teacher already carries', ...errorSchema },
      },
    },
    validatorCompiler: deferToZodValidator,
    preHandler: authMiddleware,
    handler: teacherWorkloadController.updateWorkload.bind(teacherWorkloadController),
  });
}
