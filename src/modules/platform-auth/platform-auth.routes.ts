import { type FastifyInstance, type FastifySchemaCompiler } from 'fastify';
import { ownerLoginThrottle } from '../../middleware/auth-rate-limits.js';
import { ownerPasswordChangeLimiter } from '../../middleware/owner-rate-limits.js';
import { ownerAuthMiddleware } from '../../middleware/platform-owner-auth.middleware.js';
import { errorBody } from '../platform-operations/platform-http.js'; // success, message, code and per-field errors: a narrower schema would strip the field errors of a 400
import { platformAuthController } from './platform-auth.controller.js';

// The body is validated by Zod in the controller (strict, standard error envelope), not by Ajv, which would silently strip unknown fields.
const deferToZodValidator: FastifySchemaCompiler<unknown> = () => (data) => ({ value: data });

const profile = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    email: { type: 'string', format: 'email' },
    name: { type: 'string' },
    lastLoginAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

// Registered under the /api prefix: the full paths are /api/platform/auth/*. The global guard in app.ts authenticates every /api/platform/* route as the
// OWNER (never as a school admin) before these handlers run; the per-route ownerAuthMiddleware is a no-op once the owner is attached.
export async function platformAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post('/platform/auth/login', {
    schema: {
      tags: ['Platform Auth'],
      summary: 'Platform owner login',
      description:
        'Signs in the platform owner and sets the owner session cookie (`__Host-owner_session` in production, `owner_session` in development; HttpOnly, Secure and SameSite=Strict in production, 8 hours). ' +
        'Needs an `Origin` header equal to PLATFORM_ADMIN_URL (403 otherwise). An unknown email, a wrong password and an inactive owner all give the same 401. ' +
        'Rate-limited separately from school logins: a client address with 10 FAILED attempts in 15 minutes is refused with 429 (Retry-After) BEFORE its password is checked, even if the password is correct; and a progressive delay (at most 8 seconds, never a lock-out) applies per email before the password is verified.',
      body: {
        type: 'object',
        required: ['email', 'password'],
        properties: { email: { type: 'string', format: 'email', maxLength: 254 }, password: { type: 'string', maxLength: 100 } },
      },
      response: {
        200: { description: 'Login successful (owner session cookie set)', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: profile } },
        400: errorBody('Invalid request body'),
        401: errorBody('Invalid email or password'),
        403: errorBody('Origin not allowed'),
        429: errorBody('Too many failed attempts from this client address'),
        503: errorBody('The rate-limit store is unavailable (nothing was verified)'),
      },
    },
    validatorCompiler: deferToZodValidator,
    preHandler: (request, reply) => ownerLoginThrottle.gate(request, reply),
    handler: platformAuthController.login.bind(platformAuthController),
  });

  app.post('/platform/auth/logout', {
    schema: {
      tags: ['Platform Auth'],
      summary: 'Platform owner logout',
      description: 'Revokes the current owner session and clears the owner cookie. School sessions are not affected. Needs an `Origin` header equal to PLATFORM_ADMIN_URL.',
      security: [{ ownerCookieAuth: [] }],
      response: {
        200: { description: 'Logged out', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: { type: 'null' } } },
        401: errorBody('Authentication required'),
        403: errorBody('Origin not allowed'),
      },
    },
    preHandler: ownerAuthMiddleware,
    handler: platformAuthController.logout.bind(platformAuthController),
  });

  app.get('/platform/auth/me', {
    schema: {
      tags: ['Platform Auth'],
      summary: 'Current platform owner',
      description: 'The authenticated owner (id, email, name). 401 for a missing, invalid, expired or revoked session, or an inactive owner.',
      security: [{ ownerCookieAuth: [] }],
      response: {
        200: { description: 'The owner', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, email: { type: 'string', format: 'email' }, name: { type: 'string' }, mustChangePassword: { type: 'boolean', description: 'true while the owner holds a TEMPORARY password (set by the operator recovery CLI): only change-password, /me and logout are allowed; every other owner route answers 403 PASSWORD_CHANGE_REQUIRED' } } } } },
        401: errorBody('Authentication required'),
      },
    },
    preHandler: ownerAuthMiddleware,
    handler: platformAuthController.me.bind(platformAuthController),
  });

  app.post('/platform/auth/change-password', {
    schema: {
      tags: ['Platform Auth'],
      summary: 'Change the platform owner password',
      description:
        'Verifies `currentPassword`, then sets `newPassword` (12-100 characters with an uppercase letter, a lowercase letter and a digit; it must differ from the current one). ' +
        'EVERY session of the owner is revoked, INCLUDING the current one, and the cookie is cleared: sign in again with the new password. ' +
        'The only route (besides /me and logout) usable while the owner holds a temporary password issued by the operator recovery CLI. Needs an `Origin` header equal to PLATFORM_ADMIN_URL. ' +
        'Rate-limited to 5 requests per owner per 15 minutes (every request counts, shared across API instances, fail closed): 429 with Retry-After beyond that, 503 if the counter store is unavailable. ' +
        'There is NO public password-reset endpoint: a forgotten or compromised owner password is recovered by an operator with the CLI (docs/owner-security-operations.md).',
      security: [{ ownerCookieAuth: [] }],
      body: {
        type: 'object',
        required: ['currentPassword', 'newPassword'],
        properties: { currentPassword: { type: 'string', maxLength: 100 }, newPassword: { type: 'string', minLength: 12, maxLength: 100 } },
      },
      response: {
        200: { description: 'Password changed; all sessions revoked and the cookie cleared', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: { type: 'object', properties: { devicesSignedOut: { type: 'integer' } } } } },
        400: errorBody('Validation failed (policy, or the current password is incorrect)'),
        401: errorBody('Authentication required'),
        403: errorBody('Origin not allowed'),
        409: errorBody('The password was changed by another request'),
        429: errorBody('Too many password-change requests'),
        503: errorBody('The rate-limit store is unavailable'),
      },
    },
    validatorCompiler: deferToZodValidator,
    preHandler: [ownerAuthMiddleware, ownerPasswordChangeLimiter],
    handler: platformAuthController.changePassword.bind(platformAuthController),
  });
}
