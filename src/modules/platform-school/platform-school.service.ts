import { Prisma, type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { AppError, isUniqueViolation } from '../../utils/errors.js';
import { hashPassword } from '../../utils/password.js';
import { generateTemporaryPassword } from '../../utils/temp-password.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { evaluateSchoolAccess, type AccessVerdict } from '../school-access/school-access.js';
import { PLATFORM_LIST_DEFAULT, type CreatePlatformSchoolInput, type ListPlatformSchoolsQuery } from './platform-school.schema.js';

export const day = (d: Date): string => d.toISOString().slice(0, 10);
export const asDate = (ymd: string): Date => new Date(`${ymd}T00:00:00Z`);

export interface SubscriptionView { plan: string; status: string; startDate: string; endDate: string }
export interface SchoolAccessView { allowed: boolean; code: string | null }

export const accessView = (verdict: AccessVerdict): SchoolAccessView => (verdict.allowed ? { allowed: true, code: null } : { allowed: false, code: verdict.code });
export const subscriptionView = (s: { plan: string; status: string; startDate: Date; endDate: Date }): SubscriptionView => ({ plan: s.plan, status: s.status, startDate: day(s.startDate), endDate: day(s.endDate) });

/** What the creation response carries. `temporaryPassword` exists ONLY here: it is not stored, not logged, not in the audit trail and no other API returns it. */
export interface CreatedPlatformSchool {
  schoolId: string;
  schoolName: string;
  schoolCode: string;
  schoolType: string;
  adminId: string;
  adminName: string;
  adminEmail: string;
  temporaryPassword: string;
  mustChangePassword: true;
  subscription: SubscriptionView;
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
  constructor(private readonly db: PrismaClient = prisma) {}

  /**
   * Create a school, its initial administrator, its subscription and the audit events in ONE transaction. The school id is generated here (by the database client),
   * never supplied. The administrator gets a generated temporary password (>= 128 bits) stored only as a PBKDF2 hash, with mustChangePassword = true. No setup token is
   * created, so the public first-admin registration cannot add a second administrator to this school. If ANY step fails (a duplicate code, a failing constraint, an audit
   * write) everything rolls back: there is never a school without its administrator or subscription.
   */
  async createSchool(input: CreatePlatformSchoolInput, ownerId: string): Promise<CreatedPlatformSchool> {
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword); // outside the transaction: it is slow and must not hold locks

    try {
      return await this.db.$transaction(
        async (tx) => {
          const school = await tx.school.create({ data: { name: input.schoolName, code: input.shortCode, schoolType: input.schoolType } });
          const admin = await tx.admin.create({
            data: { schoolId: school.id, name: input.adminName, email: input.adminEmail, passwordHash, mustChangePassword: true },
          });
          const subscription = await tx.schoolSubscription.create({
            data: {
              schoolId: school.id,
              plan: input.subscriptionPlan,
              status: input.subscriptionStatus ?? 'ACTIVE',
              startDate: asDate(input.subscriptionStartDate),
              endDate: asDate(input.subscriptionEndDate),
            },
          });

          const actor = { actorType: 'PLATFORM_OWNER' as const, actorId: ownerId, schoolId: school.id };
          await recordAuditEvent(tx, { ...actor, action: 'SCHOOL_CREATED', targetType: 'SCHOOL', targetId: school.id, metadata: { code: school.code, schoolType: school.schoolType } });
          await recordAuditEvent(tx, { ...actor, action: 'SCHOOL_ADMIN_CREATED', targetType: 'ADMIN', targetId: admin.id, metadata: { adminEmail: admin.email } });
          // the EVENT of issuing temporary credentials; the password itself is never recorded
          await recordAuditEvent(tx, { ...actor, action: 'TEMP_CREDENTIALS_ISSUED', targetType: 'ADMIN', targetId: admin.id, metadata: { firstSignInChangeRequired: true } });
          await recordAuditEvent(tx, {
            ...actor,
            action: 'SUBSCRIPTION_INITIALIZED',
            targetType: 'SUBSCRIPTION',
            targetId: subscription.id,
            metadata: { plan: subscription.plan, subscriptionStatus: subscription.status, startDate: day(subscription.startDate), endDate: day(subscription.endDate) },
          });

          return {
            schoolId: school.id,
            schoolName: school.name,
            schoolCode: school.code,
            schoolType: school.schoolType,
            adminId: admin.id,
            adminName: admin.name,
            adminEmail: admin.email,
            temporaryPassword,
            mustChangePassword: true as const,
            subscription: subscriptionView(subscription),
          };
        },
        { maxWait: 10_000, timeout: 20_000 }
      );
    } catch (error) {
      // The only unique values this transaction can collide on are the school code (the administrator and the subscription belong to a brand-new school id).
      // The driver adapter does not always name the constraint in error.meta, so a unique violation here IS a duplicate code.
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
