import { type Admin, type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { type RegisterAdminData, type LoginAdminInput, type CreateAdminInput } from './admin.schema.js';
import { registrationFailureAuditor, type RegistrationFailureAuditor } from './registration-failure-audit.js';
import { hashSetupToken } from '../school/setup-token.js';
import { assertSchoolAccess } from '../school-access/school-access.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { AppError, isUniqueViolation } from '../../utils/errors.js';
import { hashPassword, verifyAgainstDummyHash, verifyPassword } from '../../utils/password.js';
import { generateSessionToken, hashSessionToken } from '../../utils/crypto.js';

const SESSION_DURATION_DAYS = 7;
const SESSION_COOKIE_NAME = 'session_token';

/** The same answer for every reason a registration code is refused (unknown school, wrong code, a code of another school, expired, revoked, already used): nothing is revealed about which. */
const invalidRegistrationCode = (): AppError => new AppError(401, 'Invalid or expired registration code');

/** A session's lastUsedAt is written at most this often. */
export const LAST_USED_WRITE_INTERVAL_MS = 60_000;

export class AdminService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly failureAudit: RegistrationFailureAuditor = registrationFailureAuditor
  ) {}

  /**
   * First-admin registration with the school's one-time registration code (the invitation).
   *
   * Everything that can fail on its own (input validation, password hashing) happens BEFORE the code is touched. Then, in ONE transaction:
   *   1. CLAIM the code with a single atomic UPDATE bound to this school (unconsumed, unrevoked, unexpired). Concurrent attempts with the same code queue on
   *      that row: exactly one wins, the others find it consumed and get 401. Nothing else decides, so there is no check-then-act window.
   *   2. The school must admit its administrators (not suspended, subscription permitting access): otherwise 403 with the access code. This is checked only
   *      AFTER the code is proven, so the answer reveals nothing about a school to someone without its code.
   *   3. The school must have no admin yet (a code only ever authorizes the first one).
   *   4. Create the admin (no name required; mustChangePassword false: they chose this password), record who consumed the code, audit SCHOOL_ADMIN_REGISTERED.
   * Any failure rolls the whole transaction back, INCLUDING the claim, so a valid code is never burned by an error of ours (or by a suspension that is later
   * lifted). A refused attempt against an existing school is audited (SCHOOL_ADMIN_REGISTRATION_FAILED: a reason category only, capped, not awaited) after the rollback.
   */
  async registerAdmin(data: RegisterAdminData): Promise<Omit<Admin, 'passwordHash'>> {
    const passwordHash = await hashPassword(data.password);
    const tokenHash = hashSetupToken(data.registrationCode);

    try {
      return await this.db.$transaction(
        async (tx) => {
          const claimed = await tx.$queryRaw<Array<{ id: string }>>`
            UPDATE "school_setup_tokens" SET "consumedAt" = now()
            WHERE "schoolId" = ${data.schoolId} AND "tokenHash" = ${tokenHash} AND "consumedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > now()
            RETURNING "id"`;
          if (claimed.length !== 1) throw invalidRegistrationCode();

          const school = await tx.school.findUnique({ where: { id: data.schoolId }, select: { status: true, subscription: { select: { status: true, startDate: true, endDate: true } } } });
          assertSchoolAccess({ status: school?.status ?? null, subscription: school?.subscription ?? null });

          if ((await tx.admin.count({ where: { schoolId: data.schoolId } })) > 0) {
            throw new AppError(409, 'This school already has an administrator. Ask an existing administrator to add you', undefined, 'SCHOOL_HAS_ADMIN');
          }

          const admin = await tx.admin.create({
            data: { schoolId: data.schoolId, name: data.name ?? null, email: data.email, passwordHash, mustChangePassword: false },
          });
          await tx.schoolSetupToken.update({ where: { id: claimed[0]!.id }, data: { consumedByAdminId: admin.id } });
          await recordAuditEvent(tx, {
            actorType: 'SCHOOL_ADMIN',
            actorId: admin.id,
            action: 'SCHOOL_ADMIN_REGISTERED',
            targetType: 'ADMIN',
            targetId: admin.id,
            schoolId: data.schoolId,
            metadata: { adminEmail: admin.email },
          });

          const { passwordHash: _, ...adminWithoutPassword } = admin;
          return adminWithoutPassword;
        },
        { maxWait: 10_000, timeout: 20_000 }
      );
    } catch (error) {
      // bounded, not awaited (no timing signal), never changes this answer: registration-failure-audit.ts
      this.failureAudit.record(data.schoolId, tokenHash, error);
      if (isUniqueViolation(error)) throw new AppError(409, 'This school already has an administrator. Ask an existing administrator to add you', undefined, 'SCHOOL_HAS_ADMIN');
      throw error;
    }
  }

  /**
   * An authenticated admin adds another admin to THEIR OWN school. The school is the session's (the caller passes it from request.admin);
   * there is no way to name another one. Same validation and password hashing as registration.
   */
  async createAdminForSchool(schoolId: string, data: CreateAdminInput): Promise<Omit<Admin, 'passwordHash'>> {
    const existing = await this.db.admin.findUnique({ where: { schoolId_email: { schoolId, email: data.email } } });
    if (existing) throw new AppError(409, 'An admin with this email already exists for this school');

    const passwordHash = await hashPassword(data.password);
    const admin = await this.db.admin.create({ data: { schoolId, name: data.name, email: data.email, passwordHash } });

    const { passwordHash: _, ...adminWithoutPassword } = admin;
    return adminWithoutPassword;
  }

  /**
   * Login admin and create session
   */
  async loginAdmin(data: LoginAdminInput): Promise<{ admin: Omit<Admin, 'passwordHash'>; sessionToken: string }> {
    // Find admin by schoolId + email
    const admin = await this.db.admin.findUnique({
      where: {
        schoolId_email: {
          schoolId: data.schoolId,
          email: data.email,
        },
      },
      include: {
        school: { include: { subscription: true } },
      },
    });

    // Generic error message for security
    if (!admin) {
      // Same PBKDF2 cost as a real check, so the response time does not reveal that the email is unknown (B-2).
      await verifyAgainstDummyHash(data.password);
      throw new AppError(401, 'Invalid email or password');
    }

    // Verify password
    const isValidPassword = await verifyPassword(data.password, admin.passwordHash);

    if (!isValidPassword) {
      throw new AppError(401, 'Invalid email or password');
    }

    // The password is right. A DISABLED account is answered exactly like a wrong password (nothing says the account exists). A refused SCHOOL (suspended, or its
    // subscription does not permit access) is a 403 with a reason code, but only now, after the credentials were proven: nobody learns which schools exist or
    // are suspended without a correct password. No session is created for any of them.
    if (admin.isActive === false) throw new AppError(401, 'Invalid email or password');
    assertSchoolAccess({ status: admin.school?.status, subscription: admin.school?.subscription }); // a missing school row is refused (fail closed)

    // Generate session token
    const sessionToken = generateSessionToken();
    const hashedToken = hashSessionToken(sessionToken);

    // Calculate expiration
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + SESSION_DURATION_DAYS);

    // Create session
    await this.db.adminSession.create({
      data: {
        adminId: admin.id,
        sessionToken: hashedToken,
        expiresAt,
      },
    });

    // Return admin without passwordHash (and without the school row: the response carries the admin only) and the session token.
    // mustChangePassword tells the client the session is restricted to the password-change flow.
    const { passwordHash: _, school: __, ...adminWithoutPassword } = admin;
    return {
      admin: adminWithoutPassword,
      sessionToken,
    };
  }

  /**
   * Validate session and return admin
   */
  async validateSession(sessionToken: string): Promise<Omit<Admin, 'passwordHash'> | null> {
    const hashedToken = hashSessionToken(sessionToken);

    const session = await this.db.adminSession.findUnique({
      where: { sessionToken: hashedToken },
      include: {
        admin: {
          include: {
            school: { include: { subscription: true } },
          },
        },
      },
    });

    if (!session) {
      return null;
    }

    // Check if session is expired
    if (session.expiresAt < new Date()) {
      // deleteMany: a concurrent logout may already have removed the row, which is not an error (delete would throw P2025 -> 500)
      await this.db.adminSession.deleteMany({
        where: { id: session.id },
      });
      return null;
    }

    // The session is real. Is the ACCOUNT and its SCHOOL still allowed in? Checked on EVERY request, so an owner's suspension, a cancelled or expired
    // subscription, or a disabled admin takes effect for sessions that are already open. A disabled admin is simply not authenticated (null); a refused school
    // throws the 403 with its reason code (nothing is deleted: the session works again when the cause is removed). This runs BEFORE the lastUsedAt write.
    // (`=== false` / optional chaining: only a real database row decides. A MISSING school row is refused by the access rule itself: SCHOOL_NOT_FOUND.)
    if (session.admin.isActive === false) return null;
    assertSchoolAccess({ status: session.admin.school?.status, subscription: session.admin.school?.subscription });

    // Update last used timestamp, at most once per LAST_USED_WRITE_INTERVAL_MS per session: without this every authenticated request (a page load makes
    // dozens) was also a database WRITE, multiplying load for no benefit (lastUsedAt is informational; nothing reads it for expiry).
    // updateMany: if the session was deleted since the lookup (logout in another request), nothing is updated and the session is treated as invalid
    // instead of failing with P2025. Inside the interval the lookup alone is the verdict (the same window a logout racing the lookup always had).
    if (Date.now() - session.lastUsedAt.getTime() >= LAST_USED_WRITE_INTERVAL_MS) {
      const touched = await this.db.adminSession.updateMany({
        where: { id: session.id },
        data: { lastUsedAt: new Date() },
      });
      if (touched.count === 0) {
        return null;
      }
    }

    // Return admin without passwordHash
    const { passwordHash: _, school: __, ...adminWithoutPassword } = session.admin;
    return adminWithoutPassword;
  }

  /**
   * Change the CALLER'S OWN password. Needs the current password (a stolen session alone cannot take the account over). In ONE transaction: the new hash is stored,
   * mustChangePassword is cleared, EVERY OTHER session of this admin is deleted (the current one stays), and an audit event is written (no password, no hash).
   * The optimistic condition on the old hash makes two concurrent changes safe (the loser gets 409). Returns how many other sessions were signed out.
   */
  async changePassword(adminId: string, currentSessionToken: string, currentPassword: string, newPassword: string): Promise<{ otherSessionsRevoked: number }> {
    const admin = await this.db.admin.findUnique({ where: { id: adminId } });
    if (!admin || admin.isActive === false) throw new AppError(401, 'Invalid or expired session');
    if (!(await verifyPassword(currentPassword, admin.passwordHash))) {
      throw new AppError(400, 'Validation failed', { currentPassword: ['Current password is incorrect'] });
    }
    if (await verifyPassword(newPassword, admin.passwordHash)) {
      throw new AppError(400, 'Validation failed', { newPassword: ['New password must be different from the current password'] });
    }
    const newHash = await hashPassword(newPassword);
    const keepTokenHash = hashSessionToken(currentSessionToken);

    return this.db.$transaction(async (tx) => {
      const updated = await tx.admin.updateMany({
        where: { id: adminId, passwordHash: admin.passwordHash },
        data: { passwordHash: newHash, mustChangePassword: false, passwordChangedAt: new Date() },
      });
      if (updated.count !== 1) throw new AppError(409, 'The password was changed by another request. Sign in again');
      const revoked = await tx.adminSession.deleteMany({ where: { adminId, NOT: { sessionToken: keepTokenHash } } });
      await recordAuditEvent(tx, {
        actorType: 'SCHOOL_ADMIN',
        actorId: adminId,
        action: 'ADMIN_PASSWORD_CHANGED',
        targetType: 'ADMIN',
        targetId: adminId,
        schoolId: admin.schoolId,
        metadata: { forced: admin.mustChangePassword, otherDevicesSignedOut: revoked.count },
      });
      return { otherSessionsRevoked: revoked.count };
    });
  }

  /**
   * Logout admin by deleting session
   */
  async logoutAdmin(sessionToken: string): Promise<void> {
    const hashedToken = hashSessionToken(sessionToken);

    await this.db.adminSession.deleteMany({
      where: { sessionToken: hashedToken },
    });
  }

  /**
   * Get session cookie name
   */
  getSessionCookieName(): string {
    return SESSION_COOKIE_NAME;
  }

  /**
   * Get session duration in milliseconds
   */
  getSessionDuration(): number {
    return SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000;
  }
}

export const adminService = new AdminService();
