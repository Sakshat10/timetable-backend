import { type FastifyRequest, type FastifyReply } from 'fastify';
import { adminService } from '../modules/admin/admin.service.js';
import { AppError } from '../utils/errors.js';
import { type ApiErrorResponse } from '../types/api.js';

/**
 * While an admin still has a TEMPORARY password (mustChangePassword), the session may reach ONLY these routes: read who it is (so a client can show the change screen)
 * and change the password. Logout is public. Everything else (every school API) is refused with 403 PASSWORD_CHANGE_REQUIRED, by the backend, whatever the client does.
 */
export const PASSWORD_CHANGE_ALLOWED_ROUTES: ReadonlySet<string> = new Set(['POST /api/admin/change-password', 'GET /api/admin/me']);

/**
 * Answers a coded refusal (a 403 with a reason `code`). It is sent PRE-SERIALIZED on purpose: a route that declares its own 403 response schema (grades, schools,
 * substitutions ...) would otherwise strip the `code` field, and a client could not tell "change your password" from "this record belongs to another school".
 * An async hook that answers must return the reply, or Fastify goes on to run the handler.
 */
function sendRefusal(reply: FastifyReply, statusCode: number, body: ApiErrorResponse): FastifyReply {
  return reply.status(statusCode).type('application/json; charset=utf-8').send(JSON.stringify(body));
}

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

  // Validate session. A session whose SCHOOL is refused (suspended, subscription not permitting access) throws a 403 with a reason code: answered here, in the same
  // envelope. Anything else that throws (a database outage) is not caught: it reaches the application error handler (generic 5xx).
  let admin;
  try {
    admin = await adminService.validateSession(sessionToken);
  } catch (error) {
    if (error instanceof AppError && error.code !== undefined) {
      const refusal: ApiErrorResponse = { success: false, message: error.message, code: error.code };
      return sendRefusal(reply, error.statusCode, refusal);
    }
    throw error;
  }

  if (!admin) {
    const response: ApiErrorResponse = {
      success: false,
      message: 'Invalid or expired session',
    };
    reply.status(401).send(response);
    return reply; // an async hook that answers must return the reply, or Fastify goes on to run the handler
  }

  // A temporary password must be replaced first: restrict the session to the password-change flow (backend enforcement; a client redirect alone proves nothing).
  const mustChangePassword = admin.mustChangePassword === true;
  if (mustChangePassword && !PASSWORD_CHANGE_ALLOWED_ROUTES.has(`${request.method} ${request.routeOptions.url ?? ''}`)) {
    const refusal: ApiErrorResponse = { success: false, message: 'You must change your temporary password before using the application', code: 'PASSWORD_CHANGE_REQUIRED' };
    return sendRefusal(reply, 403, refusal);
  }

  // Attach admin to request
  request.admin = {
    id: admin.id,
    schoolId: admin.schoolId,
    email: admin.email,
    name: admin.name,
    mustChangePassword,
  };
}
