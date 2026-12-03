import { type FastifyRequest, type FastifyReply } from 'fastify';
import { teacherWorkloadService, type TeacherWorkload, type TeacherWorkloadList } from './teacher-workload.service.js';
import {
  teacherWorkloadParamSchema,
  teacherWorkloadQuerySchema,
  teacherWorkloadListQuerySchema,
  updateTeacherWorkloadSchema,
  type TeacherWorkloadParam,
  type TeacherWorkloadQuery,
  type TeacherWorkloadListQuery,
  type UpdateTeacherWorkloadInput,
} from './teacher-workload.schema.js';
import { handleError } from '../../utils/errors.js';
import { type ApiSuccessResponse } from '../../types/api.js';
import { z } from 'zod';

const optionalYearQuery = z.object({ academicYearId: z.string().uuid('Invalid academic year ID format').optional() });

export class TeacherWorkloadController {
  /** GET /api/teachers/:teacherId/workload?academicYearId= */
  async getWorkload(request: FastifyRequest<{ Params: TeacherWorkloadParam; Querystring: TeacherWorkloadQuery }>, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const params = teacherWorkloadParamSchema.parse(request.params);
      const query = teacherWorkloadQuerySchema.parse(request.query);
      const data = await teacherWorkloadService.getWorkload(request.admin.schoolId, params.teacherId, query.academicYearId);
      const response: ApiSuccessResponse<TeacherWorkload> = { success: true, message: 'Teacher workload retrieved successfully', data };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** GET /api/teacher-workloads?academicYearId= */
  async listWorkloads(request: FastifyRequest<{ Querystring: TeacherWorkloadListQuery }>, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const query = teacherWorkloadListQuerySchema.parse(request.query);
      const data = await teacherWorkloadService.listWorkloads(request.admin.schoolId, query.academicYearId, { isActive: query.isActive, limit: query.limit, offset: query.offset });
      const response: ApiSuccessResponse<TeacherWorkloadList> = { success: true, message: 'Teacher workloads retrieved successfully', data };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** PATCH /api/teachers/:teacherId/workload */
  async updateWorkload(request: FastifyRequest<{ Params: TeacherWorkloadParam; Body: UpdateTeacherWorkloadInput; Querystring: { academicYearId?: string } }>, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const params = teacherWorkloadParamSchema.parse(request.params);
      const body = updateTeacherWorkloadSchema.parse(request.body);
      const query = optionalYearQuery.parse(request.query);
      const data = await teacherWorkloadService.updateWorkload(request.admin.schoolId, params.teacherId, body.maxWeeklyPeriods, query.academicYearId);
      const response: ApiSuccessResponse<TeacherWorkload> = { success: true, message: 'Teacher workload updated successfully', data };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }
}

export const teacherWorkloadController = new TeacherWorkloadController();
