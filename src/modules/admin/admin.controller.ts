import { type FastifyRequest, type FastifyReply } from 'fastify';
import { adminService } from './admin.service.js';
import { registerAdminSchema, loginAdminSchema, createAdminSchema, changePasswordSchema, type RegisterAdminInput, type LoginAdminInput, type CreateAdminInput } from './admin.schema.js';
import { AppError, handleError } from '../../utils/errors.js';
import { loginThrottle } from '../../middleware/auth-rate-limits.js';
import { sendTooManyRequests } from '../../middleware/rate-limit.distributed.js';
import { sessionCookieAttributes } from '../../config/security.js';
import { type ApiSuccessResponse } from '../../types/api.js';
import { type Admin } from '@prisma/client';

export class AdminController {
  /**
   * Register a new admin
   */
  async register(
    request: FastifyRequest<{ Body: RegisterAdminInput }>,
    reply: FastifyReply
  ): Promise<void> {
    try {
      // Validate request body
      const validatedData = registerAdminSchema.parse(request.body);

      // Register admin
      const admin = await adminService.registerAdmin(validatedData);

      const response: ApiSuccessResponse<Omit<Admin, 'passwordHash'>> = {
        success: true,
        message: 'Admin registered successfully',
        data: admin,
      };

      reply.status(201).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /**
   * Create another admin for the CALLER'S school (authenticated). The school comes from the session, never from the request body.
   */
  async createAdmin(
    request: FastifyRequest<{ Body: CreateAdminInput }>,
    reply: FastifyReply
  ): Promise<void> {
    try {
      if (!request.admin) throw new Error('Authentication required');
      const validatedData = createAdminSchema.parse(request.body ?? {});

      const admin = await adminService.createAdminForSchool(request.admin.schoolId, validatedData);

      const response: ApiSuccessResponse<Omit<Admin, 'passwordHash'>> = {
        success: true,
        message: 'Admin created successfully',
        data: admin,
      };

      reply.status(201).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /**
   * Login admin
   */
  async login(
    request: FastifyRequest<{ Body: LoginAdminInput }>,
    reply: FastifyReply
  ): Promise<void> {
    // The throttle's gate (a preHandler) already reserved one unit of this client's failure allowance. Exactly one outcome below settles it:
    //   success -> give it back and clear the account's failure state; wrong password -> keep it used, count it on the account and delay THIS response;
    //   anything else (invalid body, server error) -> not an authentication failure, give it back.
    let identity: { schoolId: string; email: string } | undefined;
    try {
      // Validate request body
      const validatedData = loginAdminSchema.parse(request.body);
      identity = { schoolId: validatedData.schoolId, email: validatedData.email };

      // Login admin
      const { admin, sessionToken } = await adminService.loginAdmin(validatedData);

      // Set session cookie
      reply.setCookie(adminService.getSessionCookieName(), sessionToken, {
        ...sessionCookieAttributes(process.env.NODE_ENV),
        maxAge: adminService.getSessionDuration() / 1000, // Convert to seconds
      });

      await loginThrottle.recordSuccess(request, identity.schoolId, identity.email);

      const response: ApiSuccessResponse<Omit<Admin, 'passwordHash'>> = {
        success: true,
        message: 'Login successful',
        data: admin,
      };

      reply.status(200).send(response);
    } catch (error) {
      if (identity && error instanceof AppError && error.statusCode === 401) {
        await loginThrottle.recordFailure(request, identity.schoolId, identity.email);
        // A wrong password from an address already past its failure limit gets the 429 (the password WAS verified; a correct one never reaches here)
        const retryAfter = loginThrottle.refusalRetryAfter(request);
        if (retryAfter !== undefined) {
          sendTooManyRequests(reply, retryAfter);
          return;
        }
      } else await loginThrottle.recordNoVerdict(request);
      handleError(error, reply);
    }
  }

  /**
   * Change the caller's own password (authenticated; also the ONLY thing a session with a temporary password may do besides reading /me).
   * Every other session of this admin is signed out; this one stays.
   */
  async changePassword(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      if (!request.admin) throw new AppError(401, 'Authentication required');
      const body = changePasswordSchema.parse(request.body ?? {});
      const sessionToken = request.cookies[adminService.getSessionCookieName()];
      if (!sessionToken) throw new AppError(401, 'Authentication required');

      const result = await adminService.changePassword(request.admin.id, sessionToken, body.currentPassword, body.newPassword);

      const response: ApiSuccessResponse<{ mustChangePassword: false; otherSessionsRevoked: number }> = {
        success: true,
        message: 'Password changed successfully',
        data: { mustChangePassword: false, otherSessionsRevoked: result.otherSessionsRevoked },
      };
      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /**
   * Logout admin
   */
  async logout(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      // Get session token from cookie
      const sessionToken = request.cookies[adminService.getSessionCookieName()];

      if (sessionToken) {
        // Delete session from database
        await adminService.logoutAdmin(sessionToken);
      }

      // Clear cookie
      reply.clearCookie(adminService.getSessionCookieName(), sessionCookieAttributes(process.env.NODE_ENV));

      const response: ApiSuccessResponse<null> = {
        success: true,
        message: 'Logout successful',
        data: null,
      };

      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }

  /**
   * Get current admin (me)
   */
  async getMe(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      // Admin is already attached by auth middleware
      if (!request.admin) {
        throw new Error('Admin not found in request');
      }

      const response: ApiSuccessResponse<typeof request.admin> = {
        success: true,
        message: 'Admin retrieved successfully',
        data: request.admin,
      };

      reply.status(200).send(response);
    } catch (error) {
      handleError(error, reply);
    }
  }
}

export const adminController = new AdminController();
