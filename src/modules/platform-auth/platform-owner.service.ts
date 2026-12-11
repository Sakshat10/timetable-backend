import { Prisma, type PlatformOwner, type PrismaClient } from '@prisma/client';
import prisma from '../../config/database.js';
import { AppError } from '../../utils/errors.js';
import { hashPassword, verifyAgainstDummyHash, verifyPassword } from '../../utils/password.js';
import { generateSessionToken, hashSessionToken } from '../../utils/crypto.js';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { createOwnerSchema, type CreateOwnerInput, type OwnerProfile } from './platform-auth.schema.js';

/** An owner session lives 8 hours from login (absolute; there is no sliding extension). School sessions live 7 days. */
export const OWNER_SESSION_HOURS = 8;
export const OWNER_SESSION_MS = OWNER_SESSION_HOURS * 60 * 60 * 1000;
/** lastUsedAt is informational and written at most this often per session (the same rule as school sessions). */
export const OWNER_LAST_USED_WRITE_INTERVAL_MS = 60_000;
/** Ended (expired or revoked) sessions are deleted at the owner's next login once they are this old. */
const ENDED_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;

/** One answer for every reason a login fails (unknown email, wrong password, inactive owner): nothing is revealed about which. */
export const invalidOwnerCredentials = (): AppError => new AppError(401, 'Invalid email or password');

const toProfile = (owner: Pick<PlatformOwner, 'id' | 'email' | 'name' | 'lastLoginAt'>): OwnerProfile => ({
  id: owner.id,
  email: owner.email,
  name: owner.name,
  lastLoginAt: owner.lastLoginAt ? owner.lastLoginAt.toISOString() : null,
});

export type CreateOwnerResult = { ok: true; owner: OwnerProfile } | { ok: false; reason: 'EMAIL_EXISTS' };

/** A validated session: the owner plus whether the account still holds a temporary password (then the session may only change it). */
export interface ValidatedOwnerSession extends OwnerProfile {
  mustChangePassword: boolean;
}

/** Who and from where, for the audit trail. `client` is already a keyed hash of the address (never the address itself). */
export interface AuditContext {
  client?: string;
}

const clientMetadata = (context: AuditContext): Record<string, string> => (context.client ? { client: context.client } : {});

export class PlatformOwnerService {
  constructor(private readonly db: PrismaClient = prisma) {}

  /**
   * Create an owner (used only by the operator CLI; there is no HTTP route). Validates, hashes the password with the application's PBKDF2 and refuses
   * a duplicate email. The password and its hash are never returned or logged. The account and its OWNER_CREATED audit event are written in one transaction
   * (the actor is the operator: SYSTEM, and the event carries no email, name or password). Throws a ZodError for invalid input.
   */
  async createOwner(input: CreateOwnerInput): Promise<CreateOwnerResult> {
    const data = createOwnerSchema.parse(input);
    if (await this.db.platformOwner.findUnique({ where: { email: data.email }, select: { id: true } })) return { ok: false, reason: 'EMAIL_EXISTS' };
    const passwordHash = await hashPassword(data.password);
    try {
      const owner = await this.db.$transaction(async (tx) => {
        const created = await tx.platformOwner.create({ data: { email: data.email, name: data.name, passwordHash } });
        await recordAuditEvent(tx, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_CREATED', targetType: 'OWNER', targetId: created.id, metadata: { via: 'cli' } });
        return created;
      });
      return { ok: true, owner: toProfile(owner) };
    } catch (error) {
      // two operators creating the same email at once: the unique index decides
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return { ok: false, reason: 'EMAIL_EXISTS' };
      throw error;
    }
  }

  /**
   * Verify the credentials and open a session. The password is ALWAYS verified (an unknown email pays for a dummy PBKDF2 check), and an unknown email, a
   * wrong password and an inactive owner give the same 401, so neither the response nor its timing says which emails are owners. Returns the raw
   * token (for the cookie, never stored) and the profile. The session, `lastLoginAt` and the OWNER_LOGIN_SUCCEEDED event are one transaction.
   */
  async login(email: string, password: string, context: AuditContext = {}): Promise<{ owner: OwnerProfile; mustChangePassword: boolean; sessionToken: string; expiresAt: Date }> {
    const owner = await this.db.platformOwner.findUnique({ where: { email } });
    if (!owner) {
      await verifyAgainstDummyHash(password);
      throw invalidOwnerCredentials();
    }
    const passwordOk = await verifyPassword(password, owner.passwordHash);
    if (!passwordOk || !owner.isActive) throw invalidOwnerCredentials();

    const sessionToken = generateSessionToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + OWNER_SESSION_MS);
    const updated = await this.db.$transaction(async (tx) => {
      await tx.platformOwnerSession.create({ data: { ownerId: owner.id, tokenHash: hashSessionToken(sessionToken), expiresAt } });
      const row = await tx.platformOwner.update({ where: { id: owner.id }, data: { lastLoginAt: now } });
      // housekeeping: this owner's old ended sessions
      await tx.platformOwnerSession.deleteMany({
        where: { ownerId: owner.id, OR: [{ expiresAt: { lt: new Date(now.getTime() - ENDED_SESSION_RETENTION_MS) } }, { revokedAt: { lt: new Date(now.getTime() - ENDED_SESSION_RETENTION_MS) } }] },
      });
      await recordAuditEvent(tx, { actorType: 'PLATFORM_OWNER', actorId: owner.id, action: 'OWNER_LOGIN_SUCCEEDED', targetType: 'OWNER', targetId: owner.id, metadata: { ...clientMetadata(context), changeRequired: row.mustChangePassword } });
      return row;
    });
    return { owner: toProfile(updated), mustChangePassword: updated.mustChangePassword, sessionToken, expiresAt };
  }

  /** The owner of a session token, or null when the session is unknown, revoked, expired or its owner is inactive. */
  async validateSession(sessionToken: string): Promise<ValidatedOwnerSession | null> {
    const session = await this.db.platformOwnerSession.findUnique({ where: { tokenHash: hashSessionToken(sessionToken) }, include: { owner: true } });
    if (!session || session.revokedAt !== null || session.expiresAt.getTime() <= Date.now() || !session.owner.isActive) return null;

    if (Date.now() - session.lastUsedAt.getTime() >= OWNER_LAST_USED_WRITE_INTERVAL_MS) {
      // updateMany bound to "still valid": a logout that raced the lookup makes this touch nothing, and the session is treated as invalid
      const touched = await this.db.platformOwnerSession.updateMany({ where: { id: session.id, revokedAt: null, expiresAt: { gt: new Date() } }, data: { lastUsedAt: new Date() } });
      if (touched.count === 0) return null;
    }
    return { ...toProfile(session.owner), mustChangePassword: session.owner.mustChangePassword };
  }

  /**
   * Revoke the session behind a token (idempotent). Touches no other session and no school session. The first revocation of a live session records an
   * OWNER_LOGOUT event in the same transaction; a repeat (already revoked, or unknown token) changes nothing and records nothing.
   */
  async logout(sessionToken: string, context: AuditContext = {}): Promise<void> {
    const tokenHash = hashSessionToken(sessionToken);
    await this.db.$transaction(async (tx) => {
      const session = await tx.platformOwnerSession.findUnique({ where: { tokenHash }, select: { id: true, ownerId: true } });
      if (!session) return;
      const revoked = await tx.platformOwnerSession.updateMany({ where: { id: session.id, revokedAt: null }, data: { revokedAt: new Date() } });
      if (revoked.count === 0) return;
      await recordAuditEvent(tx, { actorType: 'PLATFORM_OWNER', actorId: session.ownerId, action: 'OWNER_LOGOUT', targetType: 'OWNER', targetId: session.ownerId, metadata: clientMetadata(context) });
    });
  }

  /**
   * Change the signed-in owner's password. The CURRENT password is verified first (a stolen session alone cannot change it: the route's own limiter bounds
   * guessing), the new one must satisfy the owner policy (checked by the caller's schema) and differ from the current one. In ONE transaction the hash is replaced
   * (conditional on the old hash: two concurrent changes cannot both win, the loser gets 409), `mustChangePassword` is cleared, EVERY session of the owner is revoked,
   * INCLUDING the current one (a fresh login is required), and OWNER_PASSWORD_CHANGED is recorded (no password, no hash). Returns how many sessions were revoked.
   * An unknown or inactive owner gets the same 401 as an invalid session.
   */
  async changePassword(ownerId: string, currentPassword: string, newPassword: string, context: AuditContext = {}): Promise<{ sessionsRevoked: number }> {
    const owner = await this.db.platformOwner.findUnique({ where: { id: ownerId } });
    if (!owner || !owner.isActive) throw new AppError(401, 'Invalid or expired session');
    if (!(await verifyPassword(currentPassword, owner.passwordHash))) {
      throw new AppError(400, 'Validation failed', { currentPassword: ['Current password is incorrect'] });
    }
    if (await verifyPassword(newPassword, owner.passwordHash)) {
      throw new AppError(400, 'Validation failed', { newPassword: ['New password must be different from the current password'] });
    }
    const newHash = await hashPassword(newPassword); // outside the transaction: slow, must not hold locks

    return this.db.$transaction(async (tx) => {
      const now = new Date();
      const updated = await tx.platformOwner.updateMany({
        where: { id: ownerId, passwordHash: owner.passwordHash, isActive: true },
        data: { passwordHash: newHash, mustChangePassword: false, passwordChangedAt: now },
      });
      if (updated.count !== 1) throw new AppError(409, 'The password was changed by another request. Sign in again');
      const revoked = await tx.platformOwnerSession.updateMany({ where: { ownerId, revokedAt: null }, data: { revokedAt: now } });
      await recordAuditEvent(tx, {
        actorType: 'PLATFORM_OWNER',
        actorId: ownerId,
        action: 'OWNER_PASSWORD_CHANGED',
        targetType: 'OWNER',
        targetId: ownerId,
        metadata: { ...clientMetadata(context), forced: owner.mustChangePassword, devicesSignedOut: revoked.count },
      });
      return { sessionsRevoked: revoked.count };
    });
  }
}

export const platformOwnerService = new PlatformOwnerService();
