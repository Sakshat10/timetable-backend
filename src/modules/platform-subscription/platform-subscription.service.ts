import { type Prisma, type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { AppError, isUniqueViolation } from '../../utils/errors.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { accessView, asDate, day, subscriptionView } from '../platform-school/platform-school.service.js';
import { evaluateSchoolAccess } from '../school-access/school-access.js';
import { type CreateSubscriptionInput, type ExtendSubscriptionInput, type UpdateSubscriptionInput } from './platform-subscription.schema.js';

type Tx = Prisma.TransactionClient;
const DAY_MS = 86_400_000;
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

/**
 * One subscription per school (UNIQUE schoolId). It is SEPARATE from the school account: nothing here reads or writes School.status, so changing a subscription can
 * never reactivate (or suspend) a school; the response carries both so the owner sees the combined effect. Expiry is not applied here: it is judged by the access rule
 * (school-access.ts) from the dates on every request. Every change is written, with its audit event, in ONE transaction.
 */
export class PlatformSubscriptionService {
  constructor(private readonly db: PrismaClient = prisma) {}

  private async view(db: Pick<Tx, 'school'>, schoolId: string, extra: Record<string, unknown> = {}) {
    const school = await db.school.findUnique({ where: { id: schoolId }, select: { id: true, status: true, subscription: true } });
    if (!school) throw new AppError(404, 'School not found');
    return {
      schoolId: school.id,
      schoolStatus: school.status,
      subscription: school.subscription ? subscriptionView(school.subscription) : null,
      access: accessView(evaluateSchoolAccess({ status: school.status, subscription: school.subscription })),
      ...extra,
    };
  }

  /** The school's subscription (null when it has none, which means the school is unmetered) and the access verdict. */
  get(schoolId: string) {
    return this.view(this.db, schoolId);
  }

  /** Create the subscription of a school that has none. A second one is a 409 (the unique index also catches a race). */
  async create(schoolId: string, input: CreateSubscriptionInput, ownerId: string) {
    try {
      return await this.db.$transaction(async (tx) => {
        const school = await tx.school.findUnique({ where: { id: schoolId }, select: { id: true } });
        if (!school) throw new AppError(404, 'School not found');
        const subscription = await tx.schoolSubscription.create({
          data: { schoolId, plan: input.plan, status: input.status ?? 'ACTIVE', startDate: asDate(input.startDate), endDate: asDate(input.endDate) },
        });
        await recordAuditEvent(tx, {
          actorType: 'PLATFORM_OWNER',
          actorId: ownerId,
          action: 'SUBSCRIPTION_INITIALIZED',
          targetType: 'SUBSCRIPTION',
          targetId: subscription.id,
          schoolId,
          metadata: { plan: subscription.plan, subscriptionStatus: subscription.status, startDate: day(subscription.startDate), endDate: day(subscription.endDate) },
        });
        return this.view(tx, schoolId);
      }, TX_OPTIONS);
    } catch (error) {
      if (isUniqueViolation(error)) throw new AppError(409, 'This school already has a subscription. Update it instead', undefined, 'SUBSCRIPTION_EXISTS');
      throw error;
    }
  }

  /** Lock the school's subscription row for the rest of the transaction (two concurrent changes cannot both start from the same old values). */
  private async lockedSubscription(tx: Tx, schoolId: string) {
    const school = await tx.school.findUnique({ where: { id: schoolId }, select: { id: true } });
    if (!school) throw new AppError(404, 'School not found');
    await tx.$queryRaw`SELECT "id" FROM "school_subscriptions" WHERE "schoolId" = ${schoolId} FOR UPDATE`;
    const current = await tx.schoolSubscription.findUnique({ where: { schoolId } });
    if (!current) throw new AppError(404, 'This school has no subscription. Create one first', undefined, 'SUBSCRIPTION_NOT_FOUND');
    return current;
  }

  /** Change plan, status and/or dates. Dates are validated against the stored values (the merged result must keep endDate >= startDate). A request that changes nothing is a 409. */
  update(schoolId: string, input: UpdateSubscriptionInput, ownerId: string) {
    return this.db.$transaction(async (tx) => {
      const current = await this.lockedSubscription(tx, schoolId);
      const next = {
        plan: input.plan ?? current.plan,
        status: input.status ?? current.status,
        startDate: input.startDate !== undefined ? asDate(input.startDate) : current.startDate,
        endDate: input.endDate !== undefined ? asDate(input.endDate) : current.endDate,
      };
      if (next.endDate.getTime() < next.startDate.getTime()) {
        throw new AppError(400, 'Validation failed', { endDate: ['endDate must not be before startDate'] });
      }
      const changedFields = (['plan', 'status', 'startDate', 'endDate'] as const).filter((k) =>
        k === 'startDate' || k === 'endDate' ? next[k].getTime() !== current[k].getTime() : next[k] !== current[k]
      );
      if (changedFields.length === 0) throw new AppError(409, 'The subscription already has these values', undefined, 'NO_CHANGE');
      await tx.schoolSubscription.update({ where: { schoolId }, data: next });
      await recordAuditEvent(tx, {
        actorType: 'PLATFORM_OWNER',
        actorId: ownerId,
        action: 'SUBSCRIPTION_UPDATED',
        targetType: 'SUBSCRIPTION',
        targetId: current.id,
        schoolId,
        metadata: {
          changedFields: changedFields.join(','),
          previousPlan: current.plan,
          plan: next.plan,
          previousStatus: current.status,
          status: next.status,
          previousStartDate: day(current.startDate),
          startDate: day(next.startDate),
          previousEndDate: day(current.endDate),
          endDate: day(next.endDate),
        },
      });
      return this.view(tx, schoolId, { changedFields });
    }, TX_OPTIONS);
  }

  /**
   * Move the end date LATER, either to a given date or by a number of days from the CURRENT end date. It never changes the status: an EXPIRED, CANCELLED or SUSPENDED
   * subscription stays refused until its status is changed (the response shows `access`), and it never touches the school account.
   */
  extend(schoolId: string, input: ExtendSubscriptionInput, ownerId: string) {
    return this.db.$transaction(async (tx) => {
      const current = await this.lockedSubscription(tx, schoolId);
      const newEnd = input.endDate !== undefined ? asDate(input.endDate) : new Date(current.endDate.getTime() + (input.days as number) * DAY_MS);
      if (newEnd.getTime() <= current.endDate.getTime()) {
        throw new AppError(400, 'Validation failed', { endDate: [`The new end date must be later than the current end date (${day(current.endDate)})`] });
      }
      await tx.schoolSubscription.update({ where: { schoolId }, data: { endDate: newEnd } });
      await recordAuditEvent(tx, {
        actorType: 'PLATFORM_OWNER',
        actorId: ownerId,
        action: 'SUBSCRIPTION_EXTENDED',
        targetType: 'SUBSCRIPTION',
        targetId: current.id,
        schoolId,
        metadata: { previousEndDate: day(current.endDate), endDate: day(newEnd), status: current.status, plan: current.plan },
      });
      return this.view(tx, schoolId);
    }, TX_OPTIONS);
  }
}

export const platformSubscriptionService = new PlatformSubscriptionService();
