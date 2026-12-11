import { Prisma, type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { AppError, isUniqueViolation } from '../../utils/errors.js';
import { resolveSetupTokenTtlHours } from '../../config/security.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { issueInvitationForNewSchool, type InvitationView, type IssuedInvitation } from '../registration-invitation/registration-invitation.service.js';
import { evaluateSchoolAccess, type AccessVerdict } from '../school-access/school-access.js';
import { PLATFORM_LIST_DEFAULT, type CreatePlatformSchoolInput, type ListPlatformSchoolsQuery } from './platform-school.schema.js';

export const day = (d: Date): string => d.toISOString().slice(0, 10);
export const asDate = (ymd: string): Date => new Date(`${ymd}T00:00:00Z`);

export interface SubscriptionView { plan: string; status: string; startDate: string; endDate: string }
export interface SchoolAccessView { allowed: boolean; code: string | null }

export const accessView = (verdict: AccessVerdict): SchoolAccessView => (verdict.allowed ? { allowed: true, code: null } : { allowed: false, code: verdict.code });
export const subscriptionView = (s: { plan: string; status: string; startDate: Date; endDate: Date }): SubscriptionView => ({ plan: s.plan, status: s.status, startDate: day(s.startDate), endDate: day(s.endDate) });

/**
 * What the creation response carries. `registrationInvitation.registrationCode` exists ONLY here (and in the response of a later generation): it is stored only
 * as a SHA-256 hash, never logged, never in the audit trail, and no other API returns it.
 */
export interface CreatedPlatformSchool {
  schoolId: string;
  schoolName: string;
  schoolCode: string;
  schoolType: string;
  subscription: SubscriptionView;
  registrationInvitation: InvitationView & IssuedInvitation;
}

type Reader = Pick<PrismaClient, 'school'>;

/** The school as the lifecycle and subscription routes return it: no administrators, no credentials. Throws 404 when the school does not exist. */
export async function loadSchoolSummary(db: Reader, id: string) {
  const school = await db.school.findUnique({
    where: { id },
    select: { id: true, name: true, code: true, schoolType: true, status: true, createdAt: true, subscription: true },
  });
  if (!school) throw new AppError(404, 'School not found');
  return {
    id: school.id,
    name: school.name,
    code: school.code,
    schoolType: school.schoolType,
    status: school.status,
    createdAt: school.createdAt.toISOString(),
    subscription: school.subscription ? subscriptionView(school.subscription) : null,
    access: accessView(evaluateSchoolAccess({ status: school.status, subscription: school.subscription })),
  };
}

export class PlatformSchoolService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly env: Record<string, string | undefined> = process.env
  ) {}

  /**
   * Create a school, its subscription, its REGISTRATION INVITATION and the audit events in ONE transaction. The school id is generated here (by the database
   * client), never supplied. No administrator is created: the school's first administrator registers on the school app with the school id and the one-time
   * registration code returned here (POST /api/admin/register), choosing their own email and password. The code is 256 random bits, stored only as a SHA-256
   * hash. If ANY step fails (a duplicate code, a failing constraint, an audit write) everything rolls back: there is never a school without its subscription
   * and invitation.
   */
  async createSchool(input: CreatePlatformSchoolInput, ownerId: string): Promise<CreatedPlatformSchool> {
    const ttlHours = resolveSetupTokenTtlHours(this.env);
    try {
      return await this.db.$transaction(
        async (tx) => {
          const school = await tx.school.create({ data: { name: input.schoolName, code: input.shortCode, schoolType: input.schoolType } });
          const subscription = await tx.schoolSubscription.create({
            data: {
              schoolId: school.id,
              plan: input.subscriptionPlan,
              status: input.subscriptionStatus ?? 'ACTIVE',
              startDate: asDate(input.subscriptionStartDate),
              endDate: asDate(input.subscriptionEndDate),
            },
          });
          const issued = await issueInvitationForNewSchool(tx, school.id, ttlHours);

          const actor = { actorType: 'PLATFORM_OWNER' as const, actorId: ownerId, schoolId: school.id };
          await recordAuditEvent(tx, { ...actor, action: 'SCHOOL_CREATED', targetType: 'SCHOOL', targetId: school.id, metadata: { code: school.code, schoolType: school.schoolType } });
          await recordAuditEvent(tx, {
            ...actor,
            action: 'SUBSCRIPTION_INITIALIZED',
            targetType: 'SUBSCRIPTION',
            targetId: subscription.id,
            metadata: { plan: subscription.plan, subscriptionStatus: subscription.status, startDate: day(subscription.startDate), endDate: day(subscription.endDate) },
          });
          // the EVENT of issuing the invitation; the code itself is never recorded
          await recordAuditEvent(tx, { ...actor, action: 'REGISTRATION_INVITATION_CREATED', targetType: 'SCHOOL', targetId: school.id, metadata: { expiresAt: issued.expiresAt } });

          return {
            schoolId: school.id,
            schoolName: school.name,
            schoolCode: school.code,
            schoolType: school.schoolType,
            subscription: subscriptionView(subscription),
            registrationInvitation: issued,
          };
        },
        { maxWait: 10_000, timeout: 20_000 }
      );
    } catch (error) {
      // The only unique values this transaction can collide on are the school code (the subscription and the invitation belong to a brand-new school id; the
      // invitation hash is 256 random bits). The driver adapter does not always name the constraint in error.meta, so a unique violation here IS a duplicate code.
      if (isUniqueViolation(error)) throw new AppError(409, 'School code already exists');
      throw error;
    }
  }

  /**
   * Suspend a school's ACCOUNT. Takes effect on the very next request of every school session (the access rule reads School.status on each one), so already-open
   * sessions are refused at once; nothing is deleted and no session is removed, so reactivation restores access without anyone signing in again. The state change is
   * conditional (only an ACTIVE school is suspended), which makes a repeat or a race a clean 409 NO_CHANGE and never a second audit event.
   */
  suspendSchool(id: string, ownerId: string, reason?: string) {
    return this.changeStatus(id, ownerId, 'SUSPENDED', reason);
  }

  /**
   * Reactivate a school's ACCOUNT. It touches School.status ONLY: a subscription that is expired, cancelled, suspended or not started still refuses access, and the
   * response says so (`access`). The subscription is never changed here.
   */
  reactivateSchool(id: string, ownerId: string) {
    return this.changeStatus(id, ownerId, 'ACTIVE');
  }

  private async changeStatus(id: string, ownerId: string, to: 'SUSPENDED' | 'ACTIVE', reason?: string) {
    const from = to === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED';
    return this.db.$transaction(
      async (tx) => {
        const changed = await tx.school.updateMany({ where: { id, status: from }, data: { status: to } });
        if (changed.count === 0) {
          const exists = await tx.school.findUnique({ where: { id }, select: { id: true } });
          if (!exists) throw new AppError(404, 'School not found');
          throw new AppError(409, to === 'SUSPENDED' ? 'School is already suspended' : 'School is not suspended', undefined, 'NO_CHANGE');
        }
        await recordAuditEvent(tx, {
          actorType: 'PLATFORM_OWNER',
          actorId: ownerId,
          action: to === 'SUSPENDED' ? 'SCHOOL_SUSPENDED' : 'SCHOOL_REACTIVATED',
          targetType: 'SCHOOL',
          targetId: id,
          schoolId: id,
          metadata: { previousStatus: from, status: to, ...(reason ? { reason } : {}) },
        });
        return { ...(await loadSchoolSummary(tx, id)), previousStatus: from };
      },
      { maxWait: 10_000, timeout: 20_000 }
    );
  }

  async listSchools(query: ListPlatformSchoolsQuery): Promise<{ items: unknown[]; total: number; limit: number; offset: number }> {
    const limit = query.limit ?? PLATFORM_LIST_DEFAULT;
    const offset = query.offset ?? 0;
    const where: Prisma.SchoolWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.subscriptionStatus === 'NONE' ? { subscription: { is: null } } : query.subscriptionStatus ? { subscription: { is: { status: query.subscriptionStatus } } } : {}),
      ...(query.search ? { OR: [{ name: { contains: query.search, mode: 'insensitive' } }, { code: { contains: query.search, mode: 'insensitive' } }] } : {}),
    };
    const [total, rows] = await this.db.$transaction([
      this.db.school.count({ where }),
      this.db.school.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: limit,
        skip: offset,
        select: { id: true, name: true, code: true, schoolType: true, status: true, createdAt: true, subscription: true, _count: { select: { admins: true } } },
      }),
    ]);
    return {
      total,
      limit,
      offset,
      items: rows.map((s) => ({
        id: s.id,
        name: s.name,
        code: s.code,
        schoolType: s.schoolType,
        status: s.status,
        createdAt: s.createdAt.toISOString(),
        adminCount: s._count.admins,
        subscription: s.subscription ? subscriptionView(s.subscription) : null,
        access: accessView(evaluateSchoolAccess({ status: s.status, subscription: s.subscription })),
      })),
    };
  }

  async getSchool(id: string): Promise<unknown> {
    const school = await this.db.school.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        code: true,
        schoolType: true,
        status: true,
        createdAt: true,
        subscription: true,
        // never the password hash; temporary credentials are not stored anywhere readable
        admins: { select: { id: true, name: true, email: true, isActive: true, mustChangePassword: true, passwordChangedAt: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!school) throw new AppError(404, 'School not found');
    const events = await this.db.platformAuditEvent.findMany({
      where: { schoolId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 20,
      select: { id: true, action: true, actorType: true, actorId: true, targetType: true, targetId: true, createdAt: true }, // no metadata: facts live in the database, not in this response
    });
    return {
      id: school.id,
      name: school.name,
      code: school.code,
      schoolType: school.schoolType,
      status: school.status,
      createdAt: school.createdAt.toISOString(),
      subscription: school.subscription ? subscriptionView(school.subscription) : null,
      access: accessView(evaluateSchoolAccess({ status: school.status, subscription: school.subscription })),
      admins: school.admins.map((a) => ({ ...a, passwordChangedAt: a.passwordChangedAt ? a.passwordChangedAt.toISOString() : null, createdAt: a.createdAt.toISOString() })),
      recentAuditEvents: events.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
    };
  }
}

export const platformSchoolService = new PlatformSchoolService();
