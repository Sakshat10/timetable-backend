import { type FastifyError, type FastifyReply, type FastifyRequest } from 'fastify';
import { type ApiErrorResponse } from '../types/api.js';

/**
 * The application-wide error handler (audit finding B-4), the safety net for anything the per-controller handleError did not catch
 * (for example an exception in a hook or in the auth middleware, such as a database outage).
 *
 *   5xx  -> the standard generic envelope; the real error (message, stack, Prisma details) is logged server-side only.
 *   4xx  -> handed straight back to Fastify's default handler, so every existing 4xx response (malformed JSON, 413, 415, validation, ...) keeps its shape.
 *
 * It does not touch 404s: there is deliberately no setNotFoundHandler.
 */
export function globalErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  const statusCode = typeof error.statusCode === 'number' && error.statusCode >= 400 ? error.statusCode : 500;

  if (statusCode < 500) {
    void reply.send(error);
    return;
  }

  request.log.error({ err: error }, 'Unhandled error');
  const response: ApiErrorResponse = { success: false, message: 'An unexpected error occurred' };
  void reply.status(statusCode).send(response);
}
