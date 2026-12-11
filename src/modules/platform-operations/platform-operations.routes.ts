import { type FastifyInstance } from 'fastify';
import { ownerAuthMiddleware } from '../../middleware/platform-owner-auth.middleware.js';
import { ownerAdminResetLimiter, ownerAdminStateLimiter, ownerInvitationLimiter, ownerReadLimiter, ownerSubscriptionChangeLimiter } from '../../middleware/owner-rate-limits.js';
import { platformOperationsController as c } from './platform-operations.controller.js';
import { SUBSCRIPTION_STATUSES, accessJson, adminJson, deferToZodValidator, envelope, errorBody, invitationJson, issuedInvitationJson, ownerSecurity, subscriptionJson } from './platform-http.js';

// Owner-only operations (Phase 3), registered under /api: /api/platform/schools/:id/subscription, .../admins, /api/platform/analytics, /audit-events, /health.
// The global guard in app.ts authenticates every /api/platform/* route as the platform OWNER and checks the console Origin on state-changing methods; the
// per-route ownerAuthMiddleware is a no-op once the owner is attached.

const security = ownerSecurity;
const uuid = { type: 'string', format: 'uuid' };
const idParams = { type: 'object', properties: { id: uuid } };
const adminParams = { type: 'object', properties: { id: uuid, adminId: uuid } };
// Every route: owner authentication first, THEN its operation's own rate limit (shared PostgreSQL counters, fail closed; see middleware/owner-rate-limits.ts).
const limited = (limiter: typeof ownerReadLimiter) => ({ validatorCompiler: deferToZodValidator, preHandler: [ownerAuthMiddleware, limiter] });
const NO_CHANGE = 'Nothing would change (code NO_CHANGE)';
const ORIGIN = 'Origin not allowed';

const subscriptionData = {
  type: 'object',
  properties: {
    schoolId: uuid,
    schoolStatus: { type: 'string', enum: ['ACTIVE', 'SUSPENDED'], description: 'The school ACCOUNT state: separate from the subscription and never changed by subscription calls' },
    subscription: subscriptionJson,
    access: accessJson,
    changedFields: { type: 'array', items: { type: 'string' }, description: 'Only on update: which of plan, status, startDate, endDate changed' },
  },
};
const adminActionData = {
  type: 'object',
  properties: {
    admin: adminJson,
    schoolAccess: { ...accessJson, description: 'Whether the SCHOOL currently admits its administrators (reactivating an administrator never overrides a suspension or a subscription limit)' },
    devicesSignedOut: { type: 'integer', description: 'Sessions removed by a deactivation' },
  },
};
const dateField = { type: 'string', format: 'date', description: 'YYYY-MM-DD (UTC)' };
const planField = { type: 'string', maxLength: 50, description: 'A plan identifier (letters, numbers, . _ -). No prices are defined' };

export async function platformOperationsRoutes(app: FastifyInstance): Promise<void> {
  // ---------------------------------------------------------------- subscriptions
  app.get('/platform/schools/:id/subscription', {
    schema: {
      tags: ['Platform Subscriptions'],
      summary: "A school's subscription (platform owner only)",
      description: 'The school\'s subscription (`null` when it has none: such a school is unmetered) and whether access is currently allowed. Expiry is judged from the dates on every request; it is not a stored flag.',
      security,
      params: idParams,
      response: { 200: { description: 'Subscription and access', ...envelope(subscriptionData) }, 400: errorBody('Invalid school id'), 401: errorBody('Owner authentication required'), 404: errorBody('School not found') },
    },
    ...limited(ownerReadLimiter),
    handler: c.getSubscription,
  });

  app.post('/platform/schools/:id/subscription', {
    schema: {
      tags: ['Platform Subscriptions'],
      summary: 'Create the subscription of a school that has none (platform owner only)',
      description: 'A school has at most one subscription: a second creation is a 409 `SUBSCRIPTION_EXISTS` (use PATCH). Status is TRIAL or ACTIVE (default ACTIVE); `endDate` may not be before `startDate` or already in the past. Does not touch the school account. Writes a `SUBSCRIPTION_INITIALIZED` audit event.',
      security,
      params: idParams,
      body: {
        type: 'object',
        required: ['plan', 'startDate', 'endDate'],
        properties: { plan: planField, status: { type: 'string', enum: ['TRIAL', 'ACTIVE'] }, startDate: dateField, endDate: dateField },
      },
      response: {
        201: { description: 'Created', ...envelope(subscriptionData) },
        400: errorBody('Validation failed'), 401: errorBody('Owner authentication required'), 403: errorBody(ORIGIN), 404: errorBody('School not found'),
        409: errorBody('The school already has a subscription (code SUBSCRIPTION_EXISTS)'),
      },
    },
    ...limited(ownerSubscriptionChangeLimiter),
    handler: c.createSubscription,
  });

  app.patch('/platform/schools/:id/subscription', {
    schema: {
      tags: ['Platform Subscriptions'],
      summary: "Change a school's subscription plan, status or dates (platform owner only)",
      description:
        'At least one of `plan`, `status` (TRIAL, ACTIVE, EXPIRED, CANCELLED, SUSPENDED), `startDate`, `endDate`. The merged dates must keep `endDate` on or after `startDate`. A change that alters nothing is a 409 `NO_CHANGE`. ' +
        'Never changes the school ACCOUNT: setting a suspended school\'s subscription to ACTIVE does not reactivate the school (`data.access` shows the combined result). Writes a `SUBSCRIPTION_UPDATED` audit event with the before and after values.',
      security,
      params: idParams,
      body: { type: 'object', properties: { plan: planField, status: { type: 'string', enum: [...SUBSCRIPTION_STATUSES] }, startDate: dateField, endDate: dateField } },
      response: {
        200: { description: 'Updated', ...envelope(subscriptionData) },
        400: errorBody('Validation failed'), 401: errorBody('Owner authentication required'), 403: errorBody(ORIGIN),
        404: errorBody('School not found, or it has no subscription (code SUBSCRIPTION_NOT_FOUND)'), 409: errorBody(NO_CHANGE),
      },
    },
    ...limited(ownerSubscriptionChangeLimiter),
    handler: c.updateSubscription,
  });

  app.post('/platform/schools/:id/subscription/extend', {
    schema: {
      tags: ['Platform Subscriptions'],
      summary: "Extend a subscription's end date (platform owner only)",
      description:
        'Exactly one of `endDate` (the new end date) or `days` (1-3660, added to the CURRENT end date). The new end date must be later than the current one. The status is not changed: an EXPIRED, CANCELLED or SUSPENDED subscription stays refused until its status is changed with PATCH ' +
        '(an ACTIVE or TRIAL subscription that lapsed by date is admitted again by the extension). Never changes the school account. Writes a `SUBSCRIPTION_EXTENDED` audit event.',
      security,
      params: idParams,
      body: { type: 'object', properties: { endDate: dateField, days: { type: 'integer', minimum: 1, maximum: 3660 } } },
      response: {
        200: { description: 'Extended', ...envelope(subscriptionData) },
        400: errorBody('Validation failed (including a new end date that is not later)'), 401: errorBody('Owner authentication required'), 403: errorBody(ORIGIN),
        404: errorBody('School not found, or it has no subscription (code SUBSCRIPTION_NOT_FOUND)'),
      },
    },
    ...limited(ownerSubscriptionChangeLimiter),
    handler: c.extendSubscription,
  });

  // ---------------------------------------------------------------- school administrators
  app.get('/platform/schools/:id/admins', {
    schema: {
      tags: ['Platform School Admins'],
      summary: "A school's administrators (platform owner only)",
      description: 'Safe fields only: id, name, email, isActive, mustChangePassword, passwordChangedAt, createdAt. Never password hashes, session tokens or temporary passwords.',
      security,
      params: idParams,
      response: { 200: { description: 'Administrators', ...envelope({ type: 'array', items: adminJson }) }, 400: errorBody('Invalid school id'), 401: errorBody('Owner authentication required'), 404: errorBody('School not found') },
    },
    ...limited(ownerReadLimiter),
    handler: c.listAdmins,
  });

  app.get('/platform/schools/:id/admins/:adminId', {
    schema: {
      tags: ['Platform School Admins'],
      summary: 'One school administrator (platform owner only)',
      description: 'Safe fields only. An administrator of ANOTHER school is a 404 (the lookup is by administrator and school together).',
      security,
      params: adminParams,
      response: { 200: { description: 'The administrator', ...envelope(adminJson) }, 400: errorBody('Invalid id'), 401: errorBody('Owner authentication required'), 404: errorBody('School or administrator not found') },
    },
    ...limited(ownerReadLimiter),
    handler: c.getAdmin,
  });

  app.patch('/platform/schools/:id/admins/:adminId/deactivate', {
    schema: {
      tags: ['Platform School Admins'],
      summary: 'Deactivate a school administrator (platform owner only)',
      description: 'The administrator is refused on its next request and cannot sign in (same answer as a wrong password); its sessions are also deleted. Nothing else is deleted. Deactivating an inactive administrator is a 409 `NO_CHANGE`. Writes an `ADMIN_DEACTIVATED` audit event.',
      security,
      params: adminParams,
      response: {
        200: { description: 'Deactivated', ...envelope(adminActionData) },
        400: errorBody('Invalid id'), 401: errorBody('Owner authentication required'), 403: errorBody(ORIGIN), 404: errorBody('School or administrator not found'), 409: errorBody('Already deactivated (code NO_CHANGE)'),
      },
    },
    ...limited(ownerAdminStateLimiter),
    handler: c.deactivateAdmin,
  });

  app.patch('/platform/schools/:id/admins/:adminId/reactivate', {
    schema: {
      tags: ['Platform School Admins'],
      summary: 'Reactivate a school administrator (platform owner only)',
      description: 'Sets the administrator active again; it must sign in afresh (its sessions were deleted on deactivation). It does NOT override a school suspension or a subscription limit: `data.schoolAccess` says whether the school admits its administrators. Reactivating an active administrator is a 409 `NO_CHANGE`. Writes an `ADMIN_REACTIVATED` audit event.',
      security,
      params: adminParams,
      response: {
        200: { description: 'Reactivated', ...envelope(adminActionData) },
        400: errorBody('Invalid id'), 401: errorBody('Owner authentication required'), 403: errorBody(ORIGIN), 404: errorBody('School or administrator not found'), 409: errorBody('Already active (code NO_CHANGE)'),
      },
    },
    ...limited(ownerAdminStateLimiter),
    handler: c.reactivateAdmin,
  });

  app.post('/platform/schools/:id/admins/:adminId/reset-password', {
    schema: {
      tags: ['Platform School Admins'],
      summary: "Issue a new temporary password for a school administrator (platform owner only)",
      description:
        'Generates a NEW temporary password (at least 128 bits), stores only its PBKDF2 hash, sets `mustChangePassword`, and deletes ALL the administrator\'s sessions. The old password is never read or shown. ' +
        'The new password is in this response EXACTLY ONCE (`Cache-Control: no-store`); it is not stored, logged or audited. Writes `ADMIN_PASSWORD_RESET` and `TEMP_CREDENTIALS_ISSUED` audit events (no password). ' +
        'It does not reactivate an inactive administrator or lift a school suspension.',
      security,
      params: adminParams,
      response: {
        200: {
          description: 'New temporary password (shown once)',
          ...envelope({
            type: 'object',
            properties: {
              schoolId: uuid, adminId: uuid, adminName: { type: 'string', nullable: true }, adminEmail: { type: 'string', format: 'email' }, isActive: { type: 'boolean' },
              temporaryPassword: { type: 'string', description: 'Shown ONLY in this response' }, mustChangePassword: { type: 'boolean' }, devicesSignedOut: { type: 'integer' },
            },
          }),
        },
        400: errorBody('Invalid id'), 401: errorBody('Owner authentication required'), 403: errorBody(ORIGIN), 404: errorBody('School or administrator not found'),
      },
    },
    ...limited(ownerAdminResetLimiter),
    handler: c.resetAdminPassword,
  });

  // ---------------------------------------------------------------- registration invitations
  app.get('/platform/schools/:id/registration-invitation', {
    schema: {
      tags: ['Platform Schools'],
      summary: "A school's registration invitation status (platform owner only)",
      description:
        "Status of the school's one-time administrator registration code: NONE (never issued), PENDING (usable), CONSUMED (an administrator registered with it), " +
        'REVOKED or EXPIRED, with its dates, the number of administrators and whether a new code can be generated now. Never the code and never its hash.',
      security,
      params: idParams,
      response: { 200: { description: 'Invitation status', ...envelope(invitationJson) }, 400: errorBody('Invalid id'), 401: errorBody('Owner authentication required'), 404: errorBody('School not found') },
    },
    ...limited(ownerReadLimiter),
    handler: c.getInvitation,
  });

  app.post('/platform/schools/:id/registration-invitation', {
    schema: {
      tags: ['Platform Schools'],
      summary: 'Generate a new one-time registration code for a school (platform owner only)',
      description:
        "Issues a NEW one-time registration code (256 random bits; only its SHA-256 hash is stored) for a school that has no administrator yet. The code is in this response " +
        'EXACTLY ONCE (`Cache-Control: no-store`): it is never stored in plain text, logged, audited or returned again. A school never has two usable codes: while the ' +
        'current code is PENDING this is 409 INVITATION_PENDING (revoke it first); a revoked, expired or consumed code is replaced. A school that already has an ' +
        'administrator is 409 SCHOOL_HAS_ADMIN (an invitation only registers the first one). Audit: REGISTRATION_INVITATION_CREATED, or REGISTRATION_INVITATION_REGENERATED ' +
        'when it replaces an earlier code. Takes no body. Rate-limited per owner.',
      security,
      params: idParams,
      response: {
        201: { description: 'New registration code (shown once)', ...envelope(issuedInvitationJson) },
        400: errorBody('Invalid id, or a body was sent'), 401: errorBody('Owner authentication required'), 403: errorBody(ORIGIN), 404: errorBody('School not found'),
        409: errorBody('A code is still pending (code INVITATION_PENDING) or the school already has an administrator (code SCHOOL_HAS_ADMIN)'),
      },
    },
    ...limited(ownerInvitationLimiter),
    handler: c.generateInvitation,
  });

  app.post('/platform/schools/:id/registration-invitation/revoke', {
    schema: {
      tags: ['Platform Schools'],
      summary: "Revoke a school's pending registration code (platform owner only)",
      description:
        'Revokes the PENDING code at once: a registration with it is refused from now on (the same 401 as any invalid code). Only an unused, unexpired code can be revoked ' +
        '(409 NO_PENDING_INVITATION otherwise). A new code can then be generated. Audit: REGISTRATION_INVITATION_REVOKED. Takes no body. Rate-limited per owner.',
      security,
      params: idParams,
      response: {
        200: { description: 'Revoked', ...envelope(invitationJson) },
        400: errorBody('Invalid id, or a body was sent'), 401: errorBody('Owner authentication required'), 403: errorBody(ORIGIN), 404: errorBody('School not found'),
        409: errorBody('No pending code (code NO_PENDING_INVITATION)'),
      },
    },
    ...limited(ownerInvitationLimiter),
    handler: c.revokeInvitation,
  });

  // ---------------------------------------------------------------- analytics, audit log, health
  app.get('/platform/analytics', {
    schema: {
      tags: ['Platform Analytics'],
      summary: 'Platform analytics (platform owner only)',
      description:
        'Counts derived from the database with two aggregate queries (no per-school queries). **Time zone: UTC.** "Today" is the UTC calendar date; a school belongs to the UTC calendar month in which it was created. ' +
        '`schools`: by account status (active + suspended = total). `subscriptions`: effective as of today with the same SUBSCRIPTION_GRACE_DAYS as the access rule, mutually exclusive, adding up to `schools.total`: ' +
        '`active`/`trial` (started and not past the end date + grace), `expired` (status EXPIRED, or ACTIVE/TRIAL past its end date + grace), `notStarted`, `cancelled`, `suspended`, `none` (no subscription row). ' +
        '`schoolsCreatedByMonth`: the last `months` calendar months including the current one, zero-filled. There is no revenue or payment data because none exists.',
      security,
      querystring: { type: 'object', properties: { months: { type: 'integer', minimum: 1, maximum: 60, description: 'Default 12' } } },
      response: {
        200: {
          description: 'Analytics',
          ...envelope({
            type: 'object',
            properties: {
              generatedAt: { type: 'string', format: 'date-time' }, timeZone: { type: 'string' }, asOfDate: { type: 'string', format: 'date' }, subscriptionGraceDays: { type: 'integer' },
              schools: { type: 'object', properties: { total: { type: 'integer' }, active: { type: 'integer' }, suspended: { type: 'integer' } } },
              subscriptions: {
                type: 'object',
                properties: {
                  active: { type: 'integer' }, trial: { type: 'integer' }, expired: { type: 'integer' }, notStarted: { type: 'integer' },
                  cancelled: { type: 'integer' }, suspended: { type: 'integer' }, none: { type: 'integer' },
                },
              },
              schoolsCreatedByMonth: { type: 'array', items: { type: 'object', properties: { month: { type: 'string', description: 'YYYY-MM (UTC)' }, count: { type: 'integer' } } } },
            },
          }),
        },
        400: errorBody('Validation failed'), 401: errorBody('Owner authentication required'),
      },
    },
    ...limited(ownerReadLimiter),
    handler: c.analytics,
  });

  app.get('/platform/audit-events', {
    schema: {
      tags: ['Platform Audit'],
      summary: 'Platform audit log (platform owner only)',
      description:
        'Newest first, paged (`limit` default 50, max 200; `meta.total` is the count before paging). Filters (all optional, combined with AND): `action`, `actorType`, `actorId`, `schoolId`, `targetType`, `targetId`, ' +
        '`search` (the events of schools whose name or code contains the text), `from` and `to` (inclusive; a bare YYYY-MM-DD is the whole UTC day, or an ISO-8601 date-time with a zone). ' +
        'Read-only. `metadata` holds facts only (plan, dates, previous and new status, a suspension reason); credentials, hashes and tokens are never stored there and are filtered again on read.',
      security,
      querystring: {
        type: 'object',
        properties: {
          action: { type: 'string' }, actorType: { type: 'string', enum: ['PLATFORM_OWNER', 'SCHOOL_ADMIN', 'SYSTEM'] }, actorId: uuid, schoolId: uuid,
          targetType: { type: 'string', enum: ['SCHOOL', 'ADMIN', 'SUBSCRIPTION', 'OWNER', 'OWNER_LOGIN'] }, targetId: { type: 'string', description: 'A UUID, or for OWNER_LOGIN events the 32-character keyed hash of the attempted email' }, search: { type: 'string', maxLength: 100 },
          from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 }, offset: { type: 'integer', minimum: 0 },
        },
      },
      response: {
        200: {
          description: 'Audit events',
          ...envelope(
            {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: uuid, action: { type: 'string' }, actorType: { type: 'string' }, actorId: { type: 'string', nullable: true }, actorName: { type: 'string', nullable: true },
                  targetType: { type: 'string' }, targetId: { type: 'string' }, schoolId: { type: 'string', nullable: true }, schoolName: { type: 'string', nullable: true }, schoolCode: { type: 'string', nullable: true },
                  metadata: { type: 'object', nullable: true, additionalProperties: true }, createdAt: { type: 'string', format: 'date-time' },
                },
              },
            },
            { meta: { type: 'object', properties: { total: { type: 'integer' }, limit: { type: 'integer' }, offset: { type: 'integer' } } } }
          ),
        },
        400: errorBody('Validation failed'), 401: errorBody('Owner authentication required'),
      },
    },
    ...limited(ownerReadLimiter),
    handler: c.auditEvents,
  });

  const componentJson = { type: 'object', properties: { status: { type: 'string', enum: ['healthy', 'degraded', 'unavailable'] }, latencyMs: { type: 'integer' }, detail: { type: 'string' } } };
  app.get('/platform/health', {
    schema: {
      tags: ['Platform Health'],
      summary: 'Platform health (platform owner only)',
      description:
        'Component status: `backend` (the process), `database` (one `SELECT 1` with a timeout: healthy, degraded when slow, unavailable on error), `solver` (the Python interpreter and entrypoint exist; no job is run). ' +
        'Overall `status`: unavailable when the database is, degraded when anything else is not healthy. Every `detail` is a fixed sentence: no database URL, environment variable, file path, error text or stack trace is ever returned. ' +
        'The public `GET /health` liveness probe is unchanged.',
      security,
      response: {
        200: {
          description: 'Health',
          ...envelope({
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['healthy', 'degraded', 'unavailable'] },
              checkedAt: { type: 'string', format: 'date-time' },
              components: { type: 'object', properties: { backend: { type: 'object', properties: { ...componentJson.properties, uptimeSeconds: { type: 'integer' } } }, database: componentJson, solver: componentJson } },
            },
          }),
        },
        401: errorBody('Owner authentication required'),
      },
    },
    ...limited(ownerReadLimiter),
    handler: c.health,
  });
}
