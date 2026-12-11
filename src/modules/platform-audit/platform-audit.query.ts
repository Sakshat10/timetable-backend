import { Prisma, type PrismaClient, type PlatformAuditAction, type AuditActorType } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../config/database.js';
import { FORBIDDEN_METADATA_KEY } from './platform-audit.js';

export const AUDIT_LIST_MAX = 200;
export const AUDIT_LIST_DEFAULT = 50;
const ACTIONS = [
  'SCHOOL_CREATED', 'SCHOOL_ADMIN_CREATED', 'TEMP_CREDENTIALS_ISSUED', 'SUBSCRIPTION_INITIALIZED', 'ADMIN_PASSWORD_CHANGED',
  'SCHOOL_SUSPENDED', 'SCHOOL_REACTIVATED', 'SUBSCRIPTION_UPDATED', 'SUBSCRIPTION_EXTENDED', 'ADMIN_DEACTIVATED', 'ADMIN_REACTIVATED', 'ADMIN_PASSWORD_RESET',
  'OWNER_LOGIN_SUCCEEDED', 'OWNER_LOGIN_FAILED', 'OWNER_LOGOUT', 'OWNER_CREATED', 'OWNER_PASSWORD_CHANGED', 'OWNER_PASSWORD_RECOVERED', 'OWNER_DEACTIVATED', 'OWNER_REACTIVATED', 'OWNER_SESSIONS_REVOKED',
  'REGISTRATION_INVITATION_CREATED', 'REGISTRATION_INVITATION_REVOKED', 'REGISTRATION_INVITATION_REGENERATED', 'SCHOOL_ADMIN_REGISTERED', 'SCHOOL_ADMIN_REGISTRATION_FAILED',
] as const satisfies readonly PlatformAuditAction[];
const ACTOR_TYPES = ['PLATFORM_OWNER', 'SCHOOL_ADMIN', 'SYSTEM'] as const satisfies readonly AuditActorType[];

/** A date (YYYY-MM-DD, the whole UTC day) or a full ISO-8601 instant with a zone (Z or an offset). Anything else, or an impossible date, is refused. */
const when = (field: string) =>
  z
    .string()
    .trim()
    .refine(
      (v) =>
        (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v) ||
        (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v))),
      `${field} must be a date (YYYY-MM-DD) or an ISO-8601 date-time with a time zone`
    );

export const listAuditEventsQuerySchema = z
  .strictObject({
    action: z.enum(ACTIONS).optional(),
    actorType: z.enum(ACTOR_TYPES).optional(),
    actorId: z.string().uuid('actorId must be a UUID').optional(),
    schoolId: z.string().uuid('schoolId must be a UUID').optional(),
    targetType: z.enum(['SCHOOL', 'ADMIN', 'SUBSCRIPTION', 'OWNER', 'OWNER_LOGIN']).optional(),
    /** A UUID (a school, an administrator, an owner) or, for OWNER_LOGIN events, the 32-character keyed hash of the attempted email. */
    targetId: z.string().refine((v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) || /^[0-9a-f]{32}$/.test(v), 'targetId must be a UUID').optional(),
    /** Matches the school's name or code (case-insensitive, contains): the events of the schools that match. */
    search: z.string().trim().min(1).max(100).optional(),
    from: when('from').optional(),
    to: when('to').optional(),
    limit: z.coerce.number({ error: 'limit must be an integer' }).int('limit must be an integer').min(1, `limit must be between 1 and ${AUDIT_LIST_MAX}`).max(AUDIT_LIST_MAX, `limit must be between 1 and ${AUDIT_LIST_MAX}`).optional(),
    offset: z.coerce.number({ error: 'offset must be an integer' }).int('offset must be an integer').min(0, 'offset must not be negative').max(10_000_000, 'offset is too large').optional(),
  })
  .superRefine((q, ctx) => {
    if (q.from !== undefined && q.to !== undefined && lowerBound(q.from) > upperBound(q.to)) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must not be before from' });
  });
export type ListAuditEventsQuery = z.infer<typeof listAuditEventsQuerySchema>;

const isDateOnly = (v: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(v);
/** `from` is inclusive: a bare date means the start of that UTC day. */
const lowerBound = (v: string): number => Date.parse(isDateOnly(v) ? `${v}T00:00:00Z` : v);
/** `to` is inclusive: a bare date means through the END of that UTC day (the next midnight, exclusive); an instant is used as is. */
const upperBound = (v: string): number => (isDateOnly(v) ? Date.parse(`${v}T00:00:00Z`) + 86_400_000 - 1 : Date.parse(v));

/** Defence in depth on READ: the writer already refuses these keys, but an old or hand-made row must never leak one either. */
export function scrubMetadata(metadata: unknown): Record<string, string | number | boolean | null> | null {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(metadata as Record<string, unknown>)) {
    if (FORBIDDEN_METADATA_KEY.test(k)) continue;
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v as string | number | boolean | null;
  }
  return out;
}

/**
 * The platform audit trail, read-only. Newest first (createdAt DESC, id ASC as a stable tie-break), paged. School names and owner names are attached with ONE extra
 * query each for the whole page (no per-row lookups). There is no write, update or delete here: the trail is append-only.
 */
export class PlatformAuditQueryService {
  constructor(private readonly db: PrismaClient = prisma) {}

  async list(query: ListAuditEventsQuery) {
    const limit = query.limit ?? AUDIT_LIST_DEFAULT;
    const offset = query.offset ?? 0;

    let schoolFilter: Prisma.PlatformAuditEventWhereInput = {};
    if (query.search) {
      const schools = await this.db.school.findMany({
        where: { OR: [{ name: { contains: query.search, mode: 'insensitive' } }, { code: { contains: query.search, mode: 'insensitive' } }] },
        select: { id: true },
        take: 1000,
      });
      schoolFilter = { schoolId: { in: schools.map((s) => s.id) } };
    }
    const createdAt: Prisma.DateTimeFilter = {
      ...(query.from !== undefined ? { gte: new Date(lowerBound(query.from)) } : {}),
      ...(query.to !== undefined ? { lte: new Date(upperBound(query.to)) } : {}),
    };
    const where: Prisma.PlatformAuditEventWhereInput = {
      AND: [
        schoolFilter,
        {
          ...(query.action ? { action: query.action } : {}),
          ...(query.actorType ? { actorType: query.actorType } : {}),
          ...(query.actorId ? { actorId: query.actorId } : {}),
          ...(query.schoolId ? { schoolId: query.schoolId } : {}),
          ...(query.targetType ? { targetType: query.targetType } : {}),
          ...(query.targetId ? { targetId: query.targetId } : {}),
          ...(Object.keys(createdAt).length > 0 ? { createdAt } : {}),
        },
      ],
    };

    const [total, rows] = await this.db.$transaction([
      this.db.platformAuditEvent.count({ where }),
      this.db.platformAuditEvent.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: limit, skip: offset }),
    ]);

    const schoolIds = [...new Set(rows.map((r) => r.schoolId).filter((x): x is string => x !== null))];
    const ownerIds = [...new Set(rows.filter((r) => r.actorType === 'PLATFORM_OWNER' && r.actorId !== null).map((r) => r.actorId as string))];
    const [schools, owners] = await Promise.all([
      schoolIds.length ? this.db.school.findMany({ where: { id: { in: schoolIds } }, select: { id: true, name: true, code: true } }) : [],
      ownerIds.length ? this.db.platformOwner.findMany({ where: { id: { in: ownerIds } }, select: { id: true, name: true, email: true } }) : [],
    ]);
    const schoolById = new Map(schools.map((s) => [s.id, s]));
    const ownerById = new Map(owners.map((o) => [o.id, o]));

    return {
      total,
      limit,
      offset,
      items: rows.map((r) => ({
        id: r.id,
        action: r.action,
        actorType: r.actorType,
        actorId: r.actorId,
        actorName: r.actorId ? ownerById.get(r.actorId)?.name ?? null : null,
        targetType: r.targetType,
        targetId: r.targetId,
        schoolId: r.schoolId,
        schoolName: r.schoolId ? schoolById.get(r.schoolId)?.name ?? null : null,
        schoolCode: r.schoolId ? schoolById.get(r.schoolId)?.code ?? null : null,
        metadata: scrubMetadata(r.metadata),
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }
}

export const platformAuditQueryService = new PlatformAuditQueryService();
