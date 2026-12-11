import { type FastifyReply, type FastifyRequest } from 'fastify';
import { ownerCookieName } from '../config/security.js';
import { platformOwnerService } from '../modules/platform-auth/platform-owner.service.js';
import { type ApiErrorResponse } from '../types/api.js';

/**
 * Everything under /api/platform/ belongs to the platform owner and to nobody else. This is decided from the ROUTE'S OWN URL PATTERN (routeOptions.url), in
 * code, not from a flag a route can set: a route registered under this prefix is owner-protected whether or not its author remembers, and there is no
 * "public" switch for it. The only unauthenticated owner route is the one literal entry in PLATFORM_PUBLIC_ROUTES.
 */
export const PLATFORM_PREFIX = '/api/platform/';
export const isPlatformRoute = (routeUrl: string | undefined): boolean => routeUrl !== undefined && routeUrl.startsWith(PLATFORM_PREFIX);
export const PLATFORM_PUBLIC_ROUTES: ReadonlySet<string> = new Set(['POST /api/platform/auth/login']);

/**
 * While an owner still holds a TEMPORARY password (issued by the operator recovery CLI: mustChangePassword), the session may reach ONLY these routes: read who it is,
 * change the password, and sign out. Every other owner route is refused with 403 PASSWORD_CHANGE_REQUIRED by the backend, whatever the client does.
 */
export const OWNER_PASSWORD_CHANGE_ALLOWED_ROUTES: ReadonlySet<string> = new Set(['GET /api/platform/auth/me', 'POST /api/platform/auth/change-password', 'POST /api/platform/auth/logout']);

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const fail = (reply: FastifyReply, status: number, message: string): FastifyReply => {
  const body: ApiErrorResponse = { success: false, message };
  reply.status(status).send(body);
  return reply; // an async hook that answers must return the reply
};

/** Pre-serialized so that a route's own 403 response schema cannot strip the `code` (the same reason as the school side). */
const fail403Coded = (reply: FastifyReply, code: string, message: string): FastifyReply => {
  const body: ApiErrorResponse = { success: false, message, code };
  reply.status(403).type('application/json; charset=utf-8').send(JSON.stringify(body));
  return reply;
};

/** The temporary-password restriction. Returns the reply when it answered (403 PASSWORD_CHANGE_REQUIRED), otherwise undefined. */
export function enforceOwnerPasswordChange(request: FastifyRequest, reply: FastifyReply): FastifyReply | undefined {
  if (request.owner?.mustChangePassword !== true) return undefined;
  if (OWNER_PASSWORD_CHANGE_ALLOWED_ROUTES.has(`${request.method} ${request.routeOptions.url ?? ''}`)) return undefined;
  return fail403Coded(reply, 'PASSWORD_CHANGE_REQUIRED', 'You must change your temporary password before using the owner console');
}

/**
 * CSRF defence for owner requests that change state: the browser-set Origin header must equal PLATFORM_ADMIN_URL. A missing Origin is refused too (every browser
 * sends it on a cross-origin or POST request; a non-browser client has no ambient cookie to abuse and can send the header). SameSite=Strict on the cookie is the
 * second layer. Returns the reply when it answered (403), otherwise undefined.
 */
export function enforceOwnerOrigin(request: FastifyRequest, reply: FastifyReply, allowedOrigin: string | null): FastifyReply | undefined {
  if (!STATE_CHANGING.has(request.method)) return undefined;
  const origin = request.headers.origin;
  if (allowedOrigin === null || typeof origin !== 'string' || origin !== allowedOrigin) return fail(reply, 403, 'Request origin is not allowed');
  return undefined;
}

/**
 * Authenticate the platform owner from the OWNER cookie only. It never reads the school cookie, never touches the school tables and never sets request.admin;
 * a school session therefore cannot pass here, and (because the school middleware reads only the school cookie) an owner session cannot pass there.
 */
export async function ownerAuthMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  if (request.owner) return enforceOwnerPasswordChange(request, reply); // already authenticated earlier in this request (the global guard in app.ts)

  const token = request.cookies[ownerCookieName(process.env.NODE_ENV)];
  if (!token) return fail(reply, 401, 'Authentication required');
  // a token is always 64 lowercase hex characters: anything else cannot be a session, so answer without a query
  if (!/^[0-9a-f]{64}$/.test(token)) return fail(reply, 401, 'Invalid or expired session');

  const owner = await platformOwnerService.validateSession(token);
  if (!owner) return fail(reply, 401, 'Invalid or expired session');
  request.owner = { id: owner.id, email: owner.email, name: owner.name, mustChangePassword: owner.mustChangePassword };
  return enforceOwnerPasswordChange(request, reply);
}
