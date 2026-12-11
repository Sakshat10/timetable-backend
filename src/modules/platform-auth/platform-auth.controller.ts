import { type FastifyReply, type FastifyRequest } from 'fastify';
import { ownerCookieAttributes, ownerCookieName } from '../../config/security.js';
import { ownerLoginThrottle } from '../../middleware/auth-rate-limits.js';
import { type ApiSuccessResponse } from '../../types/api.js';
import { AppError, handleError } from '../../utils/errors.js';
import { ownerChangePasswordSchema, ownerLoginSchema, type OwnerProfile } from './platform-auth.schema.js';
import { auditClient, failedLoginAuditor } from './platform-owner-login-audit.js';
import { OWNER_SESSION_MS, platformOwnerService, type AuditContext } from './platform-owner.service.js';

/** The audit identity of the caller (a keyed hash of its address). Never throws: an audit detail must not be able to fail a login. */
function auditContext(request: FastifyRequest): AuditContext {
  try {
    return { client: auditClient(request) };
  } catch {
    return {};
  }
}

export class PlatformAuthController {
  /** POST /api/platform/auth/login */
  async login(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    // The throttle's gate (a preHandler) already refused a client address past its limit (429, before this handler and before any password check) and
    // reserved one unit of this client's failure allowance; exactly one outcome below settles it (see owner-login-throttle.ts).
    let email: string | undefined;
    try {
      const body = ownerLoginSchema.parse(request.body ?? {});
      email = body.email;

      // Reserve the account's attempt and wait its delay BEFORE the password is verified (a parallel burst cannot all be verified at once).
      // false: the shared counter store could not answer, the 503 has been sent and nothing was verified.
      if (!(await ownerLoginThrottle.beginAttempt(request, reply, email))) return;

      const { owner, sessionToken } = await platformOwnerService.login(body.email, body.password, auditContext(request));

      reply.setCookie(ownerCookieName(process.env.NODE_ENV), sessionToken, { ...ownerCookieAttributes(process.env.NODE_ENV), maxAge: OWNER_SESSION_MS / 1000 });
      await ownerLoginThrottle.recordSuccess(request, email);

      const response: ApiSuccessResponse<OwnerProfile> = { success: true, message: 'Login successful', data: owner }; // unchanged contract: a pending temporary password shows on /me and as 403 PASSWORD_CHANGE_REQUIRED
      reply.status(200).send(response);
    } catch (error) {
      if (email !== undefined && error instanceof AppError && error.statusCode === 401) {
        ownerLoginThrottle.recordFailure(request); // the throttle has already counted this attempt (before verification): nothing below can give one back
        await failedLoginAuditor.record(request, email); // bounded, after the verdict, never throws (see platform-owner-login-audit.ts)
      } else await ownerLoginThrottle.recordNoVerdict(request);
      handleError(error, reply);
    }
  }

  /** POST /api/platform/auth/logout: revokes THIS owner session only. */
  async logout(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      const name = ownerCookieName(process.env.NODE_ENV);
      const token = request.cookies[name];
      if (token && /^[0-9a-f]{64}$/.test(token)) await platformOwnerService.logout(token, auditContext(request));
      reply.clearCookie(name, ownerCookieAttributes(process.env.NODE_ENV));
      const response: ApiSuccessResponse<null> = { success: true, message: 'Logout successful', data: null };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /** GET /api/platform/auth/me */
  async me(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      if (!request.owner) throw new AppError(401, 'Authentication required');
      const response: ApiSuccessResponse<{ id: string; email: string; name: string; mustChangePassword: boolean }> = {
        success: true,
        message: 'Owner retrieved successfully',
        data: { id: request.owner.id, email: request.owner.email, name: request.owner.name, mustChangePassword: request.owner.mustChangePassword },
      };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /**
   * POST /api/platform/auth/change-password. Verifies the current password, applies the owner policy, replaces the hash and revokes EVERY session of the owner
   * (this one included): the cookie is cleared and the owner signs in again with the new password.
   */
  async changePassword(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      if (!request.owner) throw new AppError(401, 'Authentication required');
      const body = ownerChangePasswordSchema.parse(request.body ?? {});
      const { sessionsRevoked } = await platformOwnerService.changePassword(request.owner.id, body.currentPassword, body.newPassword, auditContext(request));
      reply.clearCookie(ownerCookieName(process.env.NODE_ENV), ownerCookieAttributes(process.env.NODE_ENV));
      reply.header('Cache-Control', 'no-store');
      const response: ApiSuccessResponse<{ devicesSignedOut: number }> = { success: true, message: 'Password changed. Every session was signed out: sign in again with the new password', data: { devicesSignedOut: sessionsRevoked } };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }
}

export const platformAuthController = new PlatformAuthController();
