import { type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { AppError } from '../../utils/errors.js';
import { hashPassword } from '../../utils/password.js';
import { generateTemporaryPassword } from '../../utils/temp-password.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { accessView } from '../platform-school/platform-school.service.js';
import { evaluateSchoolAccess } from '../school-access/school-access.js';

const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

/** The ONLY columns of an administrator the owner ever sees. Never the password hash; sessions and temporary passwords are not stored in a readable form. */
const SAFE_ADMIN = { id: true, schoolId: true, name: true, email: true, isActive: true, mustChangePassword: true, passwordChangedAt: true, createdAt: true } as const;
type SafeAdminRow = { id: string; schoolId: string; name: string | null; email: string; isActive: boolean; mustChangePassword: boolean; passwordChangedAt: Date | null; createdAt: Date };
const adminView = (a: SafeAdminRow) => ({
  id: a.id,
  schoolId: a.schoolId,
  name: a.name,
  email: a.email,
  isActive: a.isActive,
  mustChangePassword: a.mustChangePassword,
  passwordChangedAt: a.passwordChangedAt ? a.passwordChangedAt.toISOString() : null,
  createdAt: a.createdAt.toISOString(),
});

/**
 * Owner operations on the administrators of ONE school. Every lookup is by (adminId AND schoolId): an administrator of another school is "not found" here, so a
 * mismatched URL can never act on the wrong tenant. Every state change and its audit event share one transaction.
 */
export class PlatformSchoolAdminService {
  constructor(private readonly db: PrismaClient = prisma) {}

  private async schoolAccess(schoolId: string, db: Pick<PrismaClient, 'school'> = this.db) {
    const school = await db.school.findUnique({ where: { id: schoolId }, select: { status: true, subscription: true } });
    if (!school) throw new AppError(404, 'School not found');
    return accessView(evaluateSchoolAccess({ status: school.status, subscription: school.subscription }));
  }

  async list(schoolId: string) {
    const school = await this.db.school.findUnique({ where: { id: schoolId }, select: { id: true } });
    if (!school) throw new AppError(404, 'School not found');
    const admins = await this.db.admin.findMany({ where: { schoolId }, select: SAFE_ADMIN, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return admins.map(adminView);
  }

  async get(schoolId: string, adminId: string) {
    const admin = await this.db.admin.findFirst({ where: { id: adminId, schoolId }, select: SAFE_ADMIN });
    if (!admin) {
      await this.schoolAccess(schoolId); // 404 "School not found" when the school itself is unknown
      throw new AppError(404, 'Administrator not found');
    }
    return adminView(admin);
  }

  /**
   * Deactivate or reactivate an administrator. Deactivation takes effect on the very next request of every session of that administrator (the session check refuses an
   * inactive admin) AND deletes those sessions, so a stolen token is dead too; reactivation therefore needs a fresh sign-in. Reactivation only sets isActive: school
   * suspension and subscription limits are still enforced by the access rule (the response shows `schoolAccess`). A repeat is a 409 NO_CHANGE with no audit event.
   */
  setActive(schoolId: string, adminId: string, active: boolean, ownerId: string) {
    return this.db.$transaction(async (tx) => {
      const changed = await tx.admin.updateMany({ where: { id: adminId, schoolId, isActive: !active }, data: { isActive: active } });
      if (changed.count === 0) {
        const exists = await tx.admin.findFirst({ where: { id: adminId, schoolId }, select: { id: true } });
        if (!exists) {
          await this.schoolAccess(schoolId, tx);
          throw new AppError(404, 'Administrator not found');
        }
        throw new AppError(409, active ? 'Administrator is already active' : 'Administrator is already deactivated', undefined, 'NO_CHANGE');
      }
      const signedOut = active ? 0 : (await tx.adminSession.deleteMany({ where: { adminId } })).count;
      const admin = await tx.admin.findUniqueOrThrow({ where: { id: adminId }, select: SAFE_ADMIN });
      await recordAuditEvent(tx, {
        actorType: 'PLATFORM_OWNER',
        actorId: ownerId,
        action: active ? 'ADMIN_REACTIVATED' : 'ADMIN_DEACTIVATED',
        targetType: 'ADMIN',
        targetId: adminId,
        schoolId,
        metadata: { adminEmail: admin.email, ...(active ? {} : { devicesSignedOut: signedOut }) },
      });
      return { admin: adminView(admin), schoolAccess: await this.schoolAccess(schoolId, tx), devicesSignedOut: signedOut };
    }, TX_OPTIONS);
  }

  /**
   * Issue a NEW temporary password for an administrator (the old password is never read or shown: only replaced). The new one is generated with the same generator as at
   * school creation, hashed with the school PBKDF2 helper, flagged mustChangePassword, and ALL the administrator's sessions are deleted. The plaintext is returned
   * here exactly once; it is not stored, logged or put in the audit trail (which records only that credentials were reset and issued).
   */
  async resetPassword(schoolId: string, adminId: string, ownerId: string) {
    const exists = await this.db.admin.findFirst({ where: { id: adminId, schoolId }, select: { id: true } });
    if (!exists) {
      await this.schoolAccess(schoolId);
      throw new AppError(404, 'Administrator not found');
    }
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword); // outside the transaction: slow, must not hold locks

    return this.db.$transaction(async (tx) => {
      const updated = await tx.admin.updateMany({ where: { id: adminId, schoolId }, data: { passwordHash, mustChangePassword: true } });
      if (updated.count === 0) throw new AppError(404, 'Administrator not found'); // deleted since the check above
      const signedOut = (await tx.adminSession.deleteMany({ where: { adminId } })).count;
      const admin = await tx.admin.findUniqueOrThrow({ where: { id: adminId }, select: SAFE_ADMIN });
      const base = { actorType: 'PLATFORM_OWNER' as const, actorId: ownerId, targetType: 'ADMIN', targetId: adminId, schoolId };
      await recordAuditEvent(tx, { ...base, action: 'ADMIN_PASSWORD_RESET', metadata: { adminEmail: admin.email, devicesSignedOut: signedOut } });
      await recordAuditEvent(tx, { ...base, action: 'TEMP_CREDENTIALS_ISSUED', metadata: { firstSignInChangeRequired: true } });
      return {
        schoolId,
        adminId,
        adminName: admin.name,
        adminEmail: admin.email,
        isActive: admin.isActive,
        temporaryPassword,
        mustChangePassword: true as const,
        devicesSignedOut: signedOut,
      };
    }, TX_OPTIONS);
  }
}

export const platformSchoolAdminService = new PlatformSchoolAdminService();
