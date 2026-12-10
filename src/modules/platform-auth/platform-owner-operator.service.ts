import { type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { hashPassword } from '../../utils/password.js';
import { generateTemporaryPassword } from '../../utils/temp-password.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';

// ---------------------------------------------------------------------------
// OPERATOR controls for platform owners: deactivate, reactivate, revoke every session, recover a lost password, list. Used ONLY by the operator CLI
// (src/cli/manage-platform-owners.ts). There is deliberately NO HTTP route for any of it: an owner session (a stolen one included) must not be able to lock the
// other owners out, mint credentials for them, or recover accounts. Whoever can run these has shell access to the deployment AND its database, which is the same
// trust that created the first owner.
//
// Every change and its audit event are ONE transaction (actor SYSTEM, target the owner's id, metadata: facts only; no email, name, password or token).
// ---------------------------------------------------------------------------

export interface OperatorOwnerRow {
  id: string;
  email: string;
  name: string;
  isActive: boolean;
  mustChangePassword: boolean;
  lastLoginAt: Date | null;
  liveSessions: number;
}

export type OperatorFailure = 'NOT_FOUND' | 'NO_CHANGE' | 'LAST_ACTIVE_OWNER' | 'INACTIVE';
export type OperatorResult<T = Record<string, never>> = ({ ok: true } & T) | { ok: false; reason: OperatorFailure };

export class PlatformOwnerOperatorService {
  constructor(private readonly db: PrismaClient = prisma) {}

  async list(): Promise<OperatorOwnerRow[]> {
    const owners = await this.db.platformOwner.findMany({
      select: { id: true, email: true, name: true, isActive: true, mustChangePassword: true, lastLoginAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const now = new Date();
    const live = await this.db.platformOwnerSession.groupBy({ by: ['ownerId'], where: { revokedAt: null, expiresAt: { gt: now } }, _count: { _all: true } });
    const liveByOwner = new Map(live.map((l) => [l.ownerId, l._count._all]));
    return owners.map((o) => ({ ...o, liveSessions: liveByOwner.get(o.id) ?? 0 }));
  }

  /**
   * Deactivate an owner and revoke all of its sessions (it is refused on its very next request, and cannot sign in). REFUSED (LAST_ACTIVE_OWNER) when it is the
   * only active owner: that would lock the platform out. The active owners are locked (SELECT ... FOR UPDATE) for the decision, so two concurrent deactivations
   * can never leave zero active owners.
   */
  deactivate(email: string): Promise<OperatorResult<{ ownerId: string; devicesSignedOut: number }>> {
    return this.db.$transaction(async (tx) => {
      const active = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "platform_owners" WHERE "isActive" = true FOR UPDATE`;
      const target = await tx.platformOwner.findUnique({ where: { email }, select: { id: true, isActive: true } });
      if (!target) return { ok: false as const, reason: 'NOT_FOUND' as const };
      if (!target.isActive) return { ok: false as const, reason: 'NO_CHANGE' as const };
      if (active.filter((a) => a.id !== target.id).length === 0) return { ok: false as const, reason: 'LAST_ACTIVE_OWNER' as const };
      const now = new Date();
      await tx.platformOwner.update({ where: { id: target.id }, data: { isActive: false } });
      const revoked = await tx.platformOwnerSession.updateMany({ where: { ownerId: target.id, revokedAt: null }, data: { revokedAt: now } });
      await recordAuditEvent(tx, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_DEACTIVATED', targetType: 'OWNER', targetId: target.id, metadata: { via: 'cli', devicesSignedOut: revoked.count } });
      return { ok: true as const, ownerId: target.id, devicesSignedOut: revoked.count };
    });
  }

  /** Reactivate an owner. Its sessions were revoked when it was deactivated, so it signs in afresh. */
  reactivate(email: string): Promise<OperatorResult<{ ownerId: string }>> {
    return this.db.$transaction(async (tx) => {
      const target = await tx.platformOwner.findUnique({ where: { email }, select: { id: true, isActive: true } });
      if (!target) return { ok: false as const, reason: 'NOT_FOUND' as const };
      if (target.isActive) return { ok: false as const, reason: 'NO_CHANGE' as const };
      await tx.platformOwner.update({ where: { id: target.id }, data: { isActive: true } });
      await recordAuditEvent(tx, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_REACTIVATED', targetType: 'OWNER', targetId: target.id, metadata: { via: 'cli' } });
      return { ok: true as const, ownerId: target.id };
    });
  }

  /** Revoke every live session of an owner (the next request of each is refused). Records OWNER_SESSIONS_REVOKED even when none was live (the operator acted). */
  revokeSessions(email: string): Promise<OperatorResult<{ ownerId: string; devicesSignedOut: number }>> {
    return this.db.$transaction(async (tx) => {
      const target = await tx.platformOwner.findUnique({ where: { email }, select: { id: true } });
      if (!target) return { ok: false as const, reason: 'NOT_FOUND' as const };
      const revoked = await tx.platformOwnerSession.updateMany({ where: { ownerId: target.id, revokedAt: null }, data: { revokedAt: new Date() } });
      await recordAuditEvent(tx, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_SESSIONS_REVOKED', targetType: 'OWNER', targetId: target.id, metadata: { via: 'cli', devicesSignedOut: revoked.count } });
      return { ok: true as const, ownerId: target.id, devicesSignedOut: revoked.count };
    });
  }

  /**
   * Recover an owner who forgot (or may have leaked) the password. Generates a cryptographically random TEMPORARY password (CSPRNG, 139 bits, satisfying the owner
   * policy), stores only its PBKDF2 hash, sets `mustChangePassword` (so the temporary password can do nothing but change itself), and revokes every session. The
   * plaintext is returned to the CLI exactly once; it is never stored, logged or audited. An inactive owner is refused (INACTIVE): reactivating is its own deliberate step.
   */
  async recover(email: string): Promise<OperatorResult<{ ownerId: string; temporaryPassword: string; devicesSignedOut: number }>> {
    const target = await this.db.platformOwner.findUnique({ where: { email }, select: { id: true, isActive: true } });
    if (!target) return { ok: false, reason: 'NOT_FOUND' };
    if (!target.isActive) return { ok: false, reason: 'INACTIVE' };
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword); // outside the transaction: slow, must not hold locks
    return this.db.$transaction(async (tx) => {
      const now = new Date();
      const updated = await tx.platformOwner.updateMany({ where: { id: target.id, isActive: true }, data: { passwordHash, mustChangePassword: true } });
      if (updated.count !== 1) return { ok: false as const, reason: 'INACTIVE' as const }; // deactivated since the check above
      const revoked = await tx.platformOwnerSession.updateMany({ where: { ownerId: target.id, revokedAt: null }, data: { revokedAt: now } });
      await recordAuditEvent(tx, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_PASSWORD_RECOVERED', targetType: 'OWNER', targetId: target.id, metadata: { via: 'cli', changeRequired: true, devicesSignedOut: revoked.count } });
      return { ok: true as const, ownerId: target.id, temporaryPassword, devicesSignedOut: revoked.count };
    });
  }
}

export const platformOwnerOperatorService = new PlatformOwnerOperatorService();
