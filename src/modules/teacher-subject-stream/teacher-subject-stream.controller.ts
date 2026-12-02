import { type FastifyRequest, type FastifyReply } from 'fastify';
import { teacherSubjectStreamService, type CombinedEligibility, type TeacherSubjectStreamWithStream } from './teacher-subject-stream.service.js';
import {
  createTeacherSubjectStreamSchema,
  replaceTeacherSubjectStreamsSchema,
  teacherSubjectIdParamSchema,
  teacherSubjectStreamParamSchema,
  type CreateTeacherSubjectStreamInput,
  type ReplaceTeacherSubjectStreamsInput,
  type TeacherSubjectIdParam,
  type TeacherSubjectStreamParam,
} from './teacher-subject-stream.schema.js';
import { handleError } from '../../utils/errors.js';
import { type ApiSuccessResponse } from '../../types/api.js';

export class TeacherSubjectStreamController {
  /** GET /api/teacher-subjects/:teacherSubjectId/eligibility */
  async getCombinedEligibility(request: FastifyRequest<{ Params: TeacherSubjectIdParam }>, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const params = teacherSubjectIdParamSchema.parse(request.params);
      const data = await teacherSubjectStreamService.getCombinedEligibility(request.admin.schoolId, params.teacherSubjectId);
      const response: ApiSuccessResponse<CombinedEligibility> = { success: true, message: 'Eligibility retrieved successfully', data };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** POST /api/teacher-subjects/:teacherSubjectId/streams */
  async createEligibility(request: FastifyRequest<{ Params: TeacherSubjectIdParam; Body: CreateTeacherSubjectStreamInput }>, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const params = teacherSubjectIdParamSchema.parse(request.params);
      const body = createTeacherSubjectStreamSchema.parse(request.body);
      const eligibility = await teacherSubjectStreamService.createEligibility(request.admin.schoolId, params.teacherSubjectId, body);
      const response: ApiSuccessResponse<TeacherSubjectStreamWithStream> = { success: true, message: 'Stream eligibility added successfully', data: eligibility };
      reply.status(201).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** GET /api/teacher-subjects/:teacherSubjectId/streams */
  async getEligibility(request: FastifyRequest<{ Params: TeacherSubjectIdParam }>, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const params = teacherSubjectIdParamSchema.parse(request.params);
      const eligibility = await teacherSubjectStreamService.getEligibility(request.admin.schoolId, params.teacherSubjectId);
      const response: ApiSuccessResponse<TeacherSubjectStreamWithStream[]> = { success: true, message: 'Stream eligibility retrieved successfully', data: eligibility };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** PUT /api/teacher-subjects/:teacherSubjectId/streams */
  async replaceEligibility(request: FastifyRequest<{ Params: TeacherSubjectIdParam; Body: ReplaceTeacherSubjectStreamsInput }>, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const params = teacherSubjectIdParamSchema.parse(request.params);
      const body = replaceTeacherSubjectStreamsSchema.parse(request.body);
      const eligibility = await teacherSubjectStreamService.replaceEligibility(request.admin.schoolId, params.teacherSubjectId, body);
      const response: ApiSuccessResponse<TeacherSubjectStreamWithStream[]> = { success: true, message: 'Stream eligibility replaced successfully', data: eligibility };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** DELETE /api/teacher-subjects/:teacherSubjectId/streams/:streamId */
  async deleteEligibility(request: FastifyRequest<{ Params: TeacherSubjectStreamParam }>, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const params = teacherSubjectStreamParamSchema.parse(request.params);
      await teacherSubjectStreamService.deleteEligibility(request.admin.schoolId, params.teacherSubjectId, params.streamId);
      const response: ApiSuccessResponse<null> = { success: true, message: 'Stream eligibility removed successfully', data: null };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }
}

export const teacherSubjectStreamController = new TeacherSubjectStreamController();
