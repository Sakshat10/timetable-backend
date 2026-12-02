import { type FastifyRequest, type FastifyReply } from 'fastify';
import { adminService } from '../modules/admin/admin.service.js';
import { type ApiErrorResponse } from '../types/api.js';

/**
 * Authentication middleware
 * Validates session and attaches admin to request
 */
export async function authMiddleware(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  // Already authenticated earlier in this request (the global preValidation guard in app.ts): do not look the session up twice
  if (request.admin) return;

  // Get session token from cookie
  const sessionToken = request.cookies[adminService.getSessionCookieName()];

  if (!sessionToken) {
    const response: ApiErrorResponse = {
      success: false,
      message: 'Authentication required',
    };
    reply.status(401).send(response);
    return reply; // an async hook that answers must return the reply, or Fastify goes on to run the handler
  }

  // A session token is always 64 lowercase hex characters (crypto.randomBytes(32)). Anything else cannot be a session: answer without touching the database,
  // so garbage cookies (probing, oversized values) cost no query.
  if (!/^[0-9a-f]{64}$/.test(sessionToken)) {
    const response: ApiErrorResponse = { success: false, message: 'Invalid or expired session' };
    reply.status(401).send(response);
    return reply; // an async hook that answers must return the reply, or Fastify goes on to run the handler
  }

  // Validate session
  const admin = await adminService.validateSession(sessionToken);

  if (!admin) {
    const response: ApiErrorResponse = {
      success: false,
      message: 'Invalid or expired session',
    };
    reply.status(401).send(response);
    return reply; // an async hook that answers must return the reply, or Fastify goes on to run the handler
  }

  // Attach admin to request
  request.admin = {
    id: admin.id,
    schoolId: admin.schoolId,
    email: admin.email,
    name: admin.name,
  };
}
