import { type FastifyReply, type FastifyRequest } from 'fastify';
import { type ApiSuccessResponse } from '../../types/api.js';
import { AppError, handleError } from '../../utils/errors.js';
import { createPlatformSchoolSchema, listPlatformSchoolsQuerySchema, platformSchoolParamSchema, reactivateSchoolSchema, suspendSchoolSchema } from './platform-school.schema.js';
import { platformSchoolService, type CreatedPlatformSchool } from './platform-school.service.js';

export class PlatformSchoolController {
  /** POST /api/platform/schools: the ONLY place a school is created in the target architecture. The owner session is guaranteed by the global guard. */
  async create(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      if (!request.owner) throw new AppError(401, 'Authentication required'); // defence in depth: the guard has already authenticated the owner
      const input = createPlatformSchoolSchema.parse(request.body ?? {});
      const created = await platformSchoolService.createSchool(input, request.owner.id);
      const response: ApiSuccessResponse<CreatedPlatformSchool> = { success: true, message: 'School created. The registration code is shown only once', data: created };
      reply.header('Cache-Control', 'no-store').status(201).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  async list(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const query = listPlatformSchoolsQuerySchema.parse(request.query ?? {});
      const { items, total, limit, offset } = await platformSchoolService.listSchools(query);
      reply.status(200).send({ success: true, message: 'Schools retrieved successfully', data: items, meta: { total, limit, offset } });
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** PATCH /api/platform/schools/:id/suspend */
  async suspend(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      if (!request.owner) throw new AppError(401, 'Authentication required');
      const { id } = platformSchoolParamSchema.parse(request.params);
      const body = suspendSchoolSchema.parse(request.body ?? {});
      const data = await platformSchoolService.suspendSchool(id, request.owner.id, body.reason);
      reply.status(200).send({ success: true, message: 'School suspended. Its administrators are refused at once; no data was deleted', data });
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** PATCH /api/platform/schools/:id/reactivate */
  async reactivate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      if (!request.owner) throw new AppError(401, 'Authentication required');
      const { id } = platformSchoolParamSchema.parse(request.params);
      reactivateSchoolSchema.parse(request.body ?? {});
      const data = await platformSchoolService.reactivateSchool(id, request.owner.id);
      const message = data.access.allowed ? 'School reactivated' : 'School account reactivated, but access is still refused (see access.code)';
      reply.status(200).send({ success: true, message, data });
    } catch (error) {
      handleError(error, reply);
    }
  }

  async get(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const { id } = platformSchoolParamSchema.parse(request.params);
      const school = await platformSchoolService.getSchool(id);
      const response: ApiSuccessResponse<unknown> = { success: true, message: 'School retrieved successfully', data: school };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }
}

export const platformSchoolController = new PlatformSchoolController();
