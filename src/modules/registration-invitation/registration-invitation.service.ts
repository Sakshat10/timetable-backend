import { type Prisma, type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { resolveSetupTokenTtlHours } from '../../config/security.js';
import { AppError, isUniqueViolation } from '../../utils/errors.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { generateSetupToken, hashSetupToken } from '../school/setup-token.js';

// ---------------------------------------------------------------------------
// School REGISTRATION INVITATIONS: the one-time code with which a school's first administrator registers (POST /api/admin/register).
//
// Storage is the existing "school_setup_tokens" table (src/modules/school/setup-token.ts): 256 random bits from crypto.randomBytes, shown ONCE, only the
// SHA-256 hash stored, ONE row per school (UNIQUE "schoolId"). So a school can never have two usable codes at the same time: a new code replaces a row that
// is revoked, expired or consumed, and is refused while the current one is still pending.
//
//   PENDING   not consumed, not revoked, not expired: the code can be used
//   CONSUMED  an administrator registered with it
//   REVOKED   the platform owner revoked it before it was used
//   EXPIRED   not used before expiresAt
//
// The plaintext code exists only in the response that issues it: it is never stored, logged or put in the audit trail (the audit writer refuses such keys).
// ---------------------------------------------------------------------------

export type InvitationStatus = 'NONE' | 'PENDING' | 'CONSUMED' | 'REVOKED' | 'EXPIRED';

interface InvitationRow {
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  revokedAt: Date | null;
}

export function invitationStatus(row: InvitationRow | null, now: Date = new Date()): InvitationStatus {
  if (!row) return 'NONE';
  if (row.consumedAt) return 'CONSUMED';
  if (row.revokedAt) return 'REVOKED';
  if (row.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  return 'PENDING';
}

/** What the owner sees about a school's invitation: dates and status only. Never the code and never its hash. */
export interface InvitationView {
  schoolId: string;
  status: InvitationStatus;
  createdAt: string | null;
  expiresAt: string | null;
  consumedAt: string | null;
  revokedAt: string | null;
  /** How many administrators the school has. An invitation only ever registers the FIRST one. */
  adminCount: number;
  /** Whether POST .../registration-invitation would issue a code now: no pending code and no administrator yet. */
  canGenerate: boolean;
}

/** The response that issues a code: the view plus the plaintext code, which exists ONLY here. */
export interface IssuedInvitation {
  registrationCode: string;
  expiresAt: string;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const SELECT = { createdAt: true, expiresAt: true, consumedAt: true, revokedAt: true } as const;

export function invitationView(schoolId: string, row: InvitationRow | null, adminCount: number, now: Date = new Date()): InvitationView {
  const status = invitationStatus(row, now);
  return {
    schoolId,
    status,
    createdAt: iso(row?.createdAt ?? null),
    expiresAt: iso(row?.expiresAt ?? null),
    consumedAt: iso(row?.consumedAt ?? null),
    revokedAt: iso(row?.revokedAt ?? null),
    adminCount,
    canGenerate: status !== 'PENDING' && adminCount === 0,
  };
}

const schoolHasAdmin = (): AppError =>
  new AppError(409, 'This school already has an administrator. An invitation only registers the first one; that administrator adds others', undefined, 'SCHOOL_HAS_ADMIN');
const invitationPending = (): AppError =>
  new AppError(409, 'This school already has a pending registration code. Revoke it before generating a new one', undefined, 'INVITATION_PENDING');

/**
 * Issue the invitation of a NEW school inside the creation transaction (the school has no row yet). Returns the plaintext code once.
 * The caller records REGISTRATION_INVITATION_CREATED in the same transaction.
 */
export async function issueInvitationForNewSchool(tx: Prisma.TransactionClient, schoolId: string, ttlHours: number): Promise<InvitationView & IssuedInvitation> {
  const code = generateSetupToken();
  const row = await tx.schoolSetupToken.create({
    data: { schoolId, tokenHash: hashSetupToken(code), expiresAt: new Date(Date.now() + ttlHours * 3_600_000) },
    select: SELECT,
  });
  return { ...invitationView(schoolId, row, 0), registrationCode: code, expiresAt: row.expiresAt.toISOString() };
}

export class RegistrationInvitationService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly env: Record<string, string | undefined> = process.env
  ) {}

  /** GET: the school's invitation status. 404 when the school does not exist. */
  async getStatus(schoolId: string): Promise<InvitationView> {
    const school = await this.db.school.findUnique({ where: { id: schoolId }, select: { id: true, setupToken: { select: SELECT }, _count: { select: { admins: true } } } });
    if (!school) throw new AppError(404, 'School not found');
    return invitationView(school.id, school.setupToken, school._count.admins);
  }

  /**
   * Generate a code for a school that has no administrator and no pending code. In ONE transaction:
   *   1. lock the school's invitation row, if there is one (SELECT ... FOR UPDATE). A registration that is claiming that row holds the lock, so this waits for
   *      it and then sees the result; two generations for the same school queue here.
   *   2. refuse while the current code is PENDING (409 INVITATION_PENDING): the owner revokes it first. A revoked, expired or consumed row is replaced.
   *      Without a row, a new one is inserted; a concurrent first generation makes this insert fail on the unique school constraint, which is also a 409.
   *   3. AFTER the row is written, count the school's administrators (a fresh statement, so it sees an administrator committed by a registration that held the
   *      lock) and refuse if there is one (409 SCHOOL_HAS_ADMIN): the whole transaction, including the new code, rolls back.
   *   4. audit REGISTRATION_INVITATION_CREATED (first code) or REGISTRATION_INVITATION_REGENERATED (replacing an earlier one), without the code.
   */
  async generate(schoolId: string, ownerId: string): Promise<InvitationView & IssuedInvitation> {
    const ttlHours = resolveSetupTokenTtlHours(this.env);
    const code = generateSetupToken();
    const tokenHash = hashSetupToken(code);
    const expiresAt = new Date(Date.now() + ttlHours * 3_600_000);

    try {
      return await this.db.$transaction(
        async (tx) => {
          const school = await tx.school.findUnique({ where: { id: schoolId }, select: { id: true } });
          if (!school) throw new AppError(404, 'School not found');

          const locked = await tx.$queryRaw<Array<InvitationRow & { id: string }>>`
            SELECT "id", "createdAt", "expiresAt", "consumedAt", "revokedAt" FROM "school_setup_tokens" WHERE "schoolId" = ${schoolId} FOR UPDATE`;
          const previous = locked[0] ?? null;
          const previousStatus = invitationStatus(previous);
          if (previousStatus === 'PENDING') throw invitationPending();

          let row: InvitationRow;
          if (previous) {
            // replace the ended row in place: a new hash, new dates, no consumption and no revocation
            const replaced = await tx.$queryRaw<InvitationRow[]>`
              UPDATE "school_setup_tokens"
              SET "tokenHash" = ${tokenHash}, "expiresAt" = ${expiresAt}, "createdAt" = now(), "consumedAt" = NULL, "consumedByAdminId" = NULL, "revokedAt" = NULL
              WHERE "id" = ${previous.id}
              RETURNING "createdAt", "expiresAt", "consumedAt", "revokedAt"`;
            row = replaced[0]!;
          } else {
            row = await tx.schoolSetupToken.create({ data: { schoolId, tokenHash, expiresAt }, select: SELECT });
          }

          const adminCount = await tx.admin.count({ where: { schoolId } });
          if (adminCount > 0) throw schoolHasAdmin();

          await recordAuditEvent(tx, {
            actorType: 'PLATFORM_OWNER',
            actorId: ownerId,
            action: previous ? 'REGISTRATION_INVITATION_REGENERATED' : 'REGISTRATION_INVITATION_CREATED',
            targetType: 'SCHOOL',
            targetId: schoolId,
            schoolId,
            metadata: { expiresAt: row.expiresAt.toISOString(), ...(previous ? { previousStatus } : {}) },
          });
          return { ...invitationView(schoolId, row, adminCount), registrationCode: code, expiresAt: row.expiresAt.toISOString() };
        },
        { maxWait: 10_000, timeout: 20_000 }
      );
    } catch (error) {
      // the only unique values written are the school (a concurrent first generation won) and the hash (256 random bits: never in practice)
      if (isUniqueViolation(error)) throw invitationPending();
      throw error;
    }
  }

  /**
   * Revoke the school's PENDING code. One conditional UPDATE: it only changes a row that is still unused, unrevoked and unexpired, so it can never race a
   * registration into a "consumed AND revoked" state (the claim and this update lock the same row; whichever is second finds nothing to change).
   */
  async revoke(schoolId: string, ownerId: string): Promise<InvitationView> {
    return this.db.$transaction(
      async (tx) => {
        const school = await tx.school.findUnique({ where: { id: schoolId }, select: { id: true } });
        if (!school) throw new AppError(404, 'School not found');
        const revoked = await tx.$queryRaw<InvitationRow[]>`
          UPDATE "school_setup_tokens" SET "revokedAt" = now()
          WHERE "schoolId" = ${schoolId} AND "consumedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > now()
          RETURNING "createdAt", "expiresAt", "consumedAt", "revokedAt"`;
        if (revoked.length !== 1) throw new AppError(409, 'This school has no pending registration code to revoke', undefined, 'NO_PENDING_INVITATION');

        await recordAuditEvent(tx, {
          actorType: 'PLATFORM_OWNER',
          actorId: ownerId,
          action: 'REGISTRATION_INVITATION_REVOKED',
          targetType: 'SCHOOL',
          targetId: schoolId,
          schoolId,
          metadata: { expiresAt: revoked[0]!.expiresAt.toISOString() },
        });
        const adminCount = await tx.admin.count({ where: { schoolId } });
        return invitationView(schoolId, revoked[0]!, adminCount);
      },
      { maxWait: 10_000, timeout: 20_000 }
    );
  }
}

export const registrationInvitationService = new RegistrationInvitationService();
