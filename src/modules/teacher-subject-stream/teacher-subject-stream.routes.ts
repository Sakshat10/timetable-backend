import { type FastifyInstance } from 'fastify';
import { teacherSubjectStreamController } from './teacher-subject-stream.controller.js';
import { authMiddleware } from '../../middleware/auth.middleware.js';
import {
  type CreateTeacherSubjectStreamInput,
  type ReplaceTeacherSubjectStreamsInput,
  type TeacherSubjectIdParam,
  type TeacherSubjectStreamParam,
} from './teacher-subject-stream.schema.js';

const eligibilityDataSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    teacherSubjectId: { type: 'string', format: 'uuid' },
    streamId: { type: 'string', format: 'uuid' },
    stream: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
        code: { type: 'string' },
        gradeId: { type: 'string', format: 'uuid' },
        grade: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            displayOrder: { type: 'integer' },
            academicYearId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    createdAt: { type: 'string', format: 'date-time' },
  },
} as const;

const errorSchema = { type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' } } } as const;
const validationErrorSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    message: { type: 'string' },
    errors: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
  },
} as const;
const paramsSchema = {
  type: 'object',
  required: ['teacherSubjectId'],
  properties: { teacherSubjectId: { type: 'string', format: 'uuid', description: 'TeacherSubject UUID' } },
} as const;

const MODEL =
  'Stream eligibility lets a teacher-subject teach the subject in ONE stream of a grade (that stream\'s sections only). It is separate from grade eligibility ' +
  '(/grades), which covers the WHOLE grade, every stream included. A stream eligibility is redundant, and refused with 409, where the grade is already ' +
  'covered by a grade eligibility or by gradeScope ALL_GRADES. The stream\'s academic year must be DRAFT. ';

export async function teacherSubjectStreamRoutes(app: FastifyInstance): Promise<void> {
  // GET — everything at once
  app.get<{ Params: TeacherSubjectIdParam }>('/teacher-subjects/:teacherSubjectId/eligibility', {
    schema: {
      tags: ['Teacher Subject Stream'],
      summary: 'Combined grade and stream eligibility',
      description:
        'Everything a teacher-subject may teach, in one answer, so the three cases can be told apart: `gradeScope` ALL_GRADES (every grade and stream), `wholeGrades` ' +
        '(a grade eligibility: the whole grade, every stream included) and `streams` (single streams of a grade). Nothing listed under any of them means no eligibility. ' +
        'Allowed in any academic-year status.',
      security: [{ cookieAuth: [] }],
      params: paramsSchema,
      response: {
        200: {
          description: 'Eligibility retrieved successfully',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            data: {
              type: 'object',
              properties: {
                teacherSubjectId: { type: 'string', format: 'uuid' },
                gradeScope: { type: 'string', enum: ['SELECTED_GRADES', 'ALL_GRADES'] },
                wholeGrades: { type: 'array', items: { type: 'object', properties: { eligibilityId: { type: 'string', format: 'uuid' }, gradeId: { type: 'string', format: 'uuid' }, gradeName: { type: 'string' }, displayOrder: { type: 'integer' }, academicYearId: { type: 'string', format: 'uuid' } } } },
                streams: { type: 'array', items: { type: 'object', properties: { eligibilityId: { type: 'string', format: 'uuid' }, streamId: { type: 'string', format: 'uuid' }, streamName: { type: 'string' }, streamCode: { type: 'string' }, gradeId: { type: 'string', format: 'uuid' }, gradeName: { type: 'string' }, displayOrder: { type: 'integer' }, academicYearId: { type: 'string', format: 'uuid' } } } },
              },
            },
          },
        },
        401: { description: 'Authentication required', ...errorSchema },
        403: { description: 'Resource belongs to another school', ...errorSchema },
        404: { description: 'Teacher-subject relationship not found', ...errorSchema },
      },
    },
    preHandler: authMiddleware,
    handler: teacherSubjectStreamController.getCombinedEligibility.bind(teacherSubjectStreamController),
  });

  // POST — add one stream
  app.post<{ Params: TeacherSubjectIdParam; Body: CreateTeacherSubjectStreamInput }>('/teacher-subjects/:teacherSubjectId/streams', {
    schema: {
      tags: ['Teacher Subject Stream'],
      summary: 'Add stream eligibility',
      description: MODEL + 'The teacher, subject and stream must belong to the authenticated admin\'s school. The same stream cannot be added twice.',
      security: [{ cookieAuth: [] }],
      params: paramsSchema,
      body: { type: 'object', required: ['streamId'], properties: { streamId: { type: 'string', format: 'uuid', description: 'Stream UUID' } } },
      response: {
        201: { description: 'Stream eligibility added successfully', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: eligibilityDataSchema } },
        400: { description: 'Validation error, or the academic year is not in DRAFT status', ...validationErrorSchema },
        401: { description: 'Authentication required', ...errorSchema },
        403: { description: 'Resource belongs to another school', ...errorSchema },
        404: { description: 'Teacher-subject relationship or stream not found', ...errorSchema },
        409: { description: 'Already eligible for this stream, or the grade is already covered (grade eligibility / ALL_GRADES)', ...errorSchema },
      },
    },
    preHandler: authMiddleware,
    handler: teacherSubjectStreamController.createEligibility.bind(teacherSubjectStreamController),
  });

  // GET — list
  app.get<{ Params: TeacherSubjectIdParam }>('/teacher-subjects/:teacherSubjectId/streams', {
    schema: {
      tags: ['Teacher Subject Stream'],
      summary: 'List stream eligibility',
      description: 'The streams a teacher-subject is eligible for, with their grade. Whole-grade eligibility is listed by GET /teacher-subjects/{id}/grades; a grade there covers all its streams. Allowed in any academic-year status.',
      security: [{ cookieAuth: [] }],
      params: paramsSchema,
      response: {
        200: { description: 'Stream eligibility retrieved successfully', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: { type: 'array', items: eligibilityDataSchema } } },
        401: { description: 'Authentication required', ...errorSchema },
        403: { description: 'Resource belongs to another school', ...errorSchema },
        404: { description: 'Teacher-subject relationship not found', ...errorSchema },
      },
    },
    preHandler: authMiddleware,
    handler: teacherSubjectStreamController.getEligibility.bind(teacherSubjectStreamController),
  });

  // PUT — replace within one academic year
  app.put<{ Params: TeacherSubjectIdParam; Body: ReplaceTeacherSubjectStreamsInput }>('/teacher-subjects/:teacherSubjectId/streams', {
    schema: {
      tags: ['Teacher Subject Stream'],
      summary: 'Replace stream eligibility of an academic year',
      description:
        MODEL + 'Makes the stream eligibility of this teacher-subject in ONE academic year exactly `streamIds` (an empty list removes them all): missing streams are ' +
        'added, unlisted ones removed, listed ones kept. Eligibility in other academic years is never touched. One transaction: nothing changes if any stream is ' +
        'refused. Removing a stream is refused (409) while teacher assignments in that stream depend on it.',
      security: [{ cookieAuth: [] }],
      params: paramsSchema,
      body: {
        type: 'object',
        required: ['academicYearId', 'streamIds'],
        properties: {
          academicYearId: { type: 'string', format: 'uuid', description: 'The DRAFT academic year whose stream eligibility is replaced' },
          streamIds: { type: 'array', maxItems: 200, items: { type: 'string', format: 'uuid' }, description: 'Every stream (of that year) the teacher-subject should be eligible for' },
        },
      },
      response: {
        200: { description: 'Stream eligibility of the academic year after the replacement', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: { type: 'array', items: eligibilityDataSchema } } },
        400: { description: 'Validation error, duplicate stream, stream of another year, or the academic year is not in DRAFT status', ...validationErrorSchema },
        401: { description: 'Authentication required', ...errorSchema },
        403: { description: 'Resource belongs to another school', ...errorSchema },
        404: { description: 'Teacher-subject relationship, academic year or stream not found', ...errorSchema },
        409: { description: 'A stream is already covered by a grade eligibility / ALL_GRADES, or a removal would strand teacher assignments', ...errorSchema },
      },
    },
    preHandler: authMiddleware,
    handler: teacherSubjectStreamController.replaceEligibility.bind(teacherSubjectStreamController),
  });

  // DELETE — remove one
  app.delete<{ Params: TeacherSubjectStreamParam }>('/teacher-subjects/:teacherSubjectId/streams/:streamId', {
    schema: {
      tags: ['Teacher Subject Stream'],
      summary: 'Remove stream eligibility',
      description: 'Removes one stream eligibility (only the relationship row). The stream\'s academic year must be DRAFT. Refused with 409 while teacher assignments in that stream depend on it.',
      security: [{ cookieAuth: [] }],
      params: {
        type: 'object',
        required: ['teacherSubjectId', 'streamId'],
        properties: {
          teacherSubjectId: { type: 'string', format: 'uuid', description: 'TeacherSubject UUID' },
          streamId: { type: 'string', format: 'uuid', description: 'Stream UUID' },
        },
      },
      response: {
        200: { description: 'Stream eligibility removed successfully', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: { type: 'null', nullable: true } } },
        400: { description: 'Invalid ID, or the academic year is not in DRAFT status', ...validationErrorSchema },
        401: { description: 'Authentication required', ...errorSchema },
        403: { description: 'Resource belongs to another school', ...errorSchema },
        404: { description: 'Teacher-subject relationship, stream or eligibility not found', ...errorSchema },
        409: { description: 'Teacher assignments depend on this eligibility', ...errorSchema },
      },
    },
    preHandler: authMiddleware,
    handler: teacherSubjectStreamController.deleteEligibility.bind(teacherSubjectStreamController),
  });
}
