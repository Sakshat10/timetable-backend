import { type FastifyInstance, type FastifySchemaCompiler } from 'fastify';
import { adminController } from './admin.controller.js';
import { authMiddleware } from '../../middleware/auth.middleware.js';
import { loginThrottle, passwordChangeRateLimiter } from '../../middleware/auth-rate-limits.js';
import { registrationRateLimiter } from '../../middleware/registration-rate-limit.js';
import { type CreateAdminInput, type LoginAdminInput, type RegisterAdminInput } from './admin.schema.js';

// POST /admins validates with Zod in the controller (strict: unknown fields such as schoolId are a 400 in the standard envelope), not with
// Ajv, which would silently strip them.
const deferToZodValidator: FastifySchemaCompiler<unknown> = () => (data) => ({ value: data });

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  // POST /admin/register - Register new admin
  app.post<{ Body: RegisterAdminInput }>('/admin/register', {
    schema: {
      tags: ['Admin'],
      summary: "Register a school's first administrator with the school's one-time registration code",
      description:
        'Creates the FIRST administrator of a school from the school ID and the one-time REGISTRATION CODE that the platform owner issued for it (shown once in ' +
        'the owner console when the school was created or when a new code was generated; also issued by the deprecated public school creation and by the operator ' +
        'recovery command). The code is single-use, bound to this school, revocable by the owner and expires (SETUP_TOKEN_TTL_HOURS, 24 hours by default). ' +
        'It is consumed only if the administrator is actually created: a validation error, a refused school or any failure leaves it usable. ' +
        'Every reason a code is refused (unknown school, wrong code, a code of another school, expired, revoked, already used) gives the same 401, so the response ' +
        'says nothing about which schools or codes exist. Only with a valid code: a suspended school or a subscription that does not permit access is 403 with ' +
        'its code, and a school that already has an administrator is 409 SCHOOL_HAS_ADMIN (further administrators are added by an authenticated administrator ' +
        'with POST /api/admins). No name is needed. The new administrator chose this password, so `mustChangePassword` is false; they then sign in with ' +
        'POST /api/admin/login (school ID, email, password). Send `registrationCode`; `setupToken` is its deprecated alias (exactly one of the two). ' +
        'Rate-limited without relying on the client address: at most 10 attempts per school per hour, and a platform-wide ceiling of 60 per minute ' +
        '(see src/middleware/registration-rate-limit.ts). A limited request is answered 429 before the code is looked at.',
      body: {
        type: 'object',
        required: ['schoolId', 'email', 'password'],
        properties: {
          schoolId: {
            type: 'string',
            format: 'uuid',
            description: 'School UUID (not a secret)',
          },
          registrationCode: {
            type: 'string',
            pattern: '^\\s*stk_[A-Za-z0-9_-]{43}\\s*$',
            description: "The school's one-time registration code (shown once to the platform owner)",
          },
          setupToken: {
            type: 'string',
            pattern: '^\\s*stk_[A-Za-z0-9_-]{43}\\s*$',
            description: 'DEPRECATED alias of registrationCode (send exactly one of the two)',
          },
          name: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            description: 'Optional administrator name',
          },
          email: {
            type: 'string',
            format: 'email',
            maxLength: 254,
            description: 'Admin email (the sign-in email for this school)',
          },
          password: {
            type: 'string',
            minLength: 8,
            maxLength: 100,
            description: 'Password (min 8 chars, must contain uppercase, lowercase, and number)',
          },
        },
      },
      response: {
        201: {
          description: 'Admin registered successfully',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            data: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                schoolId: { type: 'string', format: 'uuid' },
                name: { type: 'string', nullable: true, description: 'null when the administrator registered without a name' },
                email: { type: 'string', format: 'email' },
                isActive: { type: 'boolean' },
                mustChangePassword: { type: 'boolean', description: 'false: the administrator chose this password' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
            },
          },
        },
        400: {
          description: 'Validation error',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            errors: { type: 'object' },
          },
        },
        401: {
          description: 'Invalid or expired registration code (the same answer for an unknown school, a wrong code, a code of another school, an expired, revoked or already used code)',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
          },
        },
        409: {
          description: 'The school already has an administrator (code SCHOOL_HAS_ADMIN)',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            code: { type: 'string' },
          },
        },
        403: {
          description: 'The code is valid but the school does not admit administrators: code SCHOOL_SUSPENDED, SUBSCRIPTION_EXPIRED, SUBSCRIPTION_NOT_STARTED, SUBSCRIPTION_CANCELLED or SUBSCRIPTION_SUSPENDED',
          type: 'object',
          properties: { success: { type: 'boolean' }, message: { type: 'string' }, code: { type: 'string' } },
        },
        429: {
          description: 'Rate limit exceeded',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
          },
        },
      },
    },
    preHandler: registrationRateLimiter,
    handler: adminController.register.bind(adminController),
  });

  // POST /admins - Create another admin in the caller's own school (PROTECTED)
  app.post<{ Body: CreateAdminInput }>('/admins', {
    schema: {
      tags: ['Admin'],
      summary: 'Create another admin in your school',
      description:
        'An authenticated admin adds another admin to THEIR OWN school. The school always comes from the session: the body has no schoolId, and a ' +
        'schoolId (or any other unknown field) is rejected with 400. Same email and password rules as registration. The new admin can then log in with ' +
        'the school UUID, their email and password.',
      security: [{ cookieAuth: [] }],
      body: {
        type: 'object',
        required: ['name', 'email', 'password'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 200, description: 'Admin name' },
          email: { type: 'string', format: 'email', description: 'Admin email (unique within the school)' },
          password: { type: 'string', minLength: 8, maxLength: 100, description: 'Password (min 8 chars, must contain uppercase, lowercase, and number)' },
        },
      },
      response: {
        201: {
          description: 'Admin created',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            data: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                schoolId: { type: 'string', format: 'uuid' },
                name: { type: 'string', nullable: true },
                email: { type: 'string', format: 'email' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
            },
          },
        },
        400: { description: 'Validation error (including an unknown field such as schoolId)', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, errors: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } } } },
        401: { description: 'Authentication required', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' } } },
        409: { description: 'An admin with this email already exists for this school', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' } } },
      },
    },
    validatorCompiler: deferToZodValidator,
    preHandler: authMiddleware,
    handler: adminController.createAdmin.bind(adminController),
  });

  // POST /admin/login - Admin login
  app.post<{ Body: LoginAdminInput }>('/admin/login', {
    schema: {
      tags: ['Admin'],
      summary: 'Admin login',
      description: 'Login as admin and receive session cookie. Rate-limited per client address to 20 FAILED attempts per 15 minutes (successful logins do not count; 429 with Retry-After), and wrong passwords for one account are answered with a bounded progressive delay (at most 8 seconds). A correct password is never delayed or refused because of earlier failures.',
      body: {
        type: 'object',
        required: ['schoolId', 'email', 'password'],
        properties: {
          schoolId: {
            type: 'string',
            format: 'uuid',
            description: 'School UUID',
          },
          email: {
            type: 'string',
            format: 'email',
            maxLength: 254,
            description: 'Admin email',
          },
          password: {
            type: 'string',
            maxLength: 100,
            description: 'Admin password',
          },
        },
      },
      response: {
        200: {
          description: 'Login successful (session cookie set)',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            data: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                schoolId: { type: 'string', format: 'uuid' },
                mustChangePassword: { type: 'boolean', description: 'true while the admin still has a temporary password: the session can only change the password (every other school API answers 403 PASSWORD_CHANGE_REQUIRED)' },
                name: { type: 'string', nullable: true },
                email: { type: 'string', format: 'email' },
                createdAt: { type: 'string', format: 'date-time' },
                updatedAt: { type: 'string', format: 'date-time' },
              },
            },
          },
        },
        401: {
          description: 'Invalid credentials',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
          },
        },
        429: {
          description: 'Rate limit exceeded',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
          },
        },
      },
    },
    preHandler: (request, reply) => loginThrottle.gate(request, reply),
    handler: adminController.login.bind(adminController),
  });

  // POST /admin/logout - Admin logout
  app.post('/admin/logout', {
    schema: {
      tags: ['Admin'],
      summary: 'Admin logout',
      description: 'Logout and clear session cookie',
      response: {
        200: {
          description: 'Logout successful',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            data: { type: 'null' },
          },
        },
      },
    },
    handler: adminController.logout.bind(adminController),
  });

  // POST /admin/change-password - the caller's own password (also the forced change of a temporary password)
  app.post('/admin/change-password', {
    schema: {
      tags: ['Admin'],
      summary: 'Change the signed-in admin\'s password',
      description:
        'Changes the CALLER\'S OWN password; needs the current one. This is also the only action (besides GET /api/admin/me) a session may take while it has a temporary password ' +
        '(`mustChangePassword: true`, issued when the platform owner created the school): every other school API answers 403 with code PASSWORD_CHANGE_REQUIRED until this succeeds. ' +
        'On success the new password replaces the old one, `mustChangePassword` is cleared and every OTHER session of this admin is signed out (this one stays). ' +
        'The new password follows the usual rules (8-100 characters, upper case, lower case, number), must differ from the current one and be confirmed. Rate-limited to 10 per admin per 15 minutes.',
      security: [{ cookieAuth: [] }],
      body: {
        type: 'object',
        required: ['currentPassword', 'newPassword', 'confirmPassword'],
        properties: {
          currentPassword: { type: 'string', maxLength: 100 },
          newPassword: { type: 'string', minLength: 8, maxLength: 100 },
          confirmPassword: { type: 'string', maxLength: 100 },
        },
      },
      response: {
        200: {
          description: 'Password changed',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            data: { type: 'object', properties: { mustChangePassword: { type: 'boolean' }, otherSessionsRevoked: { type: 'integer' } } },
          },
        },
        400: { description: 'Validation failed (wrong current password, weak or unconfirmed new password)', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, errors: { type: 'object', additionalProperties: true } } },
        401: { description: 'Authentication required', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' } } },
        429: { description: 'Too many attempts', type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' } } },
      },
    },
    validatorCompiler: deferToZodValidator,
    preHandler: [authMiddleware, passwordChangeRateLimiter],
    handler: adminController.changePassword.bind(adminController),
  });

  // GET /admin/me - Get current admin
  app.get('/admin/me', {
    schema: {
      tags: ['Admin'],
      summary: 'Get current admin',
      description: 'Get authenticated admin information (requires authentication)',
      security: [{ cookieAuth: [] }],
      response: {
        200: {
          description: 'Admin retrieved successfully',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
            data: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                schoolId: { type: 'string', format: 'uuid' },
                mustChangePassword: { type: 'boolean', description: 'true while the admin still has a temporary password: the session can only change the password (every other school API answers 403 PASSWORD_CHANGE_REQUIRED)' },
                name: { type: 'string', nullable: true },
                email: { type: 'string', format: 'email' },
              },
            },
          },
        },
        401: {
          description: 'Authentication required',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
          },
        },
      },
    },
    preHandler: authMiddleware,
    handler: adminController.getMe.bind(adminController),
  });
}
