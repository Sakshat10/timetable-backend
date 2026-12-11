import { type FastifyReply, type FastifyRequest, type FastifySchemaCompiler } from 'fastify';
import { AppError, handleError } from '../../utils/errors.js';

// Shared by every /api/platform/* route module (route schemas only; no behaviour).

/** Bodies, queries and params are validated by Zod in the controllers (strict, standard error envelope); Ajv would silently strip or coerce. */
export const deferToZodValidator: FastifySchemaCompiler<unknown> = () => (data) => ({ value: data });

export const errorBody = (description: string) => ({
  description,
  type: 'object',
  properties: { success: { type: 'boolean' }, message: { type: 'string' }, code: { type: 'string' }, errors: { type: 'object', additionalProperties: true } },
});

/** Every platform route is owner-authenticated by the global guard (app.ts); this is the OpenAPI declaration of it. */
export const ownerSecurity = [{ ownerCookieAuth: [] }];

export const SUBSCRIPTION_STATUSES = ['TRIAL', 'ACTIVE', 'EXPIRED', 'CANCELLED', 'SUSPENDED'] as const;

export const subscriptionJson = {
  type: 'object',
  nullable: true,
  properties: {
    plan: { type: 'string' },
    status: { type: 'string', enum: [...SUBSCRIPTION_STATUSES] },
    startDate: { type: 'string', format: 'date' },
    endDate: { type: 'string', format: 'date' },
  },
};

export const accessJson = {
  type: 'object',
  properties: {
    allowed: { type: 'boolean' },
    code: {
      type: 'string',
      nullable: true,
      description: 'Why access is refused: SCHOOL_NOT_FOUND, SCHOOL_SUSPENDED, SUBSCRIPTION_EXPIRED, SUBSCRIPTION_NOT_STARTED, SUBSCRIPTION_CANCELLED or SUBSCRIPTION_SUSPENDED',
    },
  },
};

/** The school as the lifecycle and subscription routes return it. */
export const schoolSummaryJson = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    code: { type: 'string' },
    schoolType: { type: 'string' },
    status: { type: 'string', enum: ['ACTIVE', 'SUSPENDED'] },
    createdAt: { type: 'string', format: 'date-time' },
    subscription: subscriptionJson,
    access: accessJson,
  },
};

export const envelope = (data: object, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: { success: { type: 'boolean' }, message: { type: 'string' }, data, ...extra },
});

export const adminJson = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    schoolId: { type: 'string', format: 'uuid' },
    name: { type: 'string', nullable: true, description: 'null when the administrator registered without a name' },
    email: { type: 'string', format: 'email' },
    isActive: { type: 'boolean' },
    mustChangePassword: { type: 'boolean' },
    passwordChangedAt: { type: 'string', format: 'date-time', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
  },
};

/** A school's registration invitation as the owner sees it: status and dates only, never the code or its hash. */
export const invitationJson = {
  type: 'object',
  properties: {
    schoolId: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: ['NONE', 'PENDING', 'CONSUMED', 'REVOKED', 'EXPIRED'], description: 'NONE: no code was ever issued' },
    createdAt: { type: 'string', format: 'date-time', nullable: true },
    expiresAt: { type: 'string', format: 'date-time', nullable: true },
    consumedAt: { type: 'string', format: 'date-time', nullable: true },
    revokedAt: { type: 'string', format: 'date-time', nullable: true },
    adminCount: { type: 'integer', description: 'An invitation only registers the FIRST administrator' },
    canGenerate: { type: 'boolean', description: 'Whether a new code can be generated now (no pending code and no administrator)' },
  },
};

/** The same plus the plaintext code: ONLY in the response that issues it. */
export const issuedInvitationJson = {
  type: 'object',
  properties: {
    ...invitationJson.properties,
    registrationCode: { type: 'string', description: 'The one-time registration code. Shown ONLY in this response; stored only as a SHA-256 hash' },
  },
};

export interface OwnerResult {
  status?: number;
  message: string;
  data: unknown;
  meta?: Record<string, unknown>;
  /** The response carries something shown only once (a temporary password): it must never be cached. */
  noStore?: boolean;
}

/**
 * Wraps a platform handler: the owner session is guaranteed by the global guard (checked again here as defence in depth), every error goes through the standard
 * error envelope, and every success is the standard `{ success, message, data, meta? }` envelope.
 */
export const ownerHandler =
  (fn: (request: FastifyRequest, owner: { id: string; email: string; name: string }) => Promise<OwnerResult>) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      if (!request.owner) throw new AppError(401, 'Authentication required');
      const result = await fn(request, request.owner);
      if (result.noStore) reply.header('Cache-Control', 'no-store');
      reply.status(result.status ?? 200).send({ success: true, message: result.message, data: result.data, ...(result.meta ? { meta: result.meta } : {}) });
    } catch (error) {
      handleError(error, reply);
    }
  };
