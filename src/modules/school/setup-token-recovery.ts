import { type PrismaClient } from '@prisma/client';
import { recordAuditEvent } from '../platform-audit/platform-audit.js';
import { invitationStatus, type InvitationStatus } from '../registration-invitation/registration-invitation.service.js';
import { rotateSetupToken } from './setup-token.js';

// ---------------------------------------------------------------------------
// Operator recovery: issue (or rotate) the setup token (registration code) of ONE school. Used by the operator-run command only (src/cli/issue-setup-token.ts);
// there is deliberately no HTTP route for it. The platform owner's normal tool is the owner console (generate / revoke).
//
// It refuses unless ALL of these hold:
//   * the school exists (identified by its UUID),
//   * the operator confirms it by typing the school's code (so a wrong UUID cannot silently rotate another school's token),
//   * the school has NO admin yet (a token only ever authorizes the first admin; a school that has admins adds more with POST /api/admins),
//   * the school's current code is NOT PENDING (unused, unrevoked, unexpired) - unless the operator passes the explicit recovery flag
//     (--replace-pending), for example because the pending code was lost or leaked. A pending code is never replaced silently (security review L-2).
// Every rotation is audited in the same transaction (REGISTRATION_INVITATION_CREATED for a school's first code, REGISTRATION_INVITATION_REGENERATED otherwise;
// actor SYSTEM, metadata `via: "operator-cli"` and whether a pending code was replaced). Only that school's token row is written.
// ---------------------------------------------------------------------------

export type RecoveryResult =
  | { ok: true; token: string; expiresAt: Date; schoolName: string; schoolCode: string; replaced: InvitationStatus }
  | { ok: false; reason: 'SCHOOL_NOT_FOUND' | 'CONFIRMATION_MISMATCH' | 'SCHOOL_HAS_ADMIN' | 'INVITATION_PENDING' };

/** Pure: may the operator rotate a code whose current status is `previous`? A PENDING code needs the explicit recovery flag. */
export function rotationDecision(previous: InvitationStatus, replacePending: boolean): { allowed: boolean; replacesPending: boolean } {
  if (previous === 'PENDING') return { allowed: replacePending, replacesPending: replacePending };
  return { allowed: true, replacesPending: false };
}

export async function issueSetupTokenForSchool(
  db: PrismaClient,
  input: { schoolId: string; confirmCode: string; ttlHours: number; replacePending?: boolean }
): Promise<RecoveryResult> {
  return db.$transaction(async (tx) => {
    // serialises two operators running the command for the same school at once
    const schools = await tx.$queryRaw<Array<{ id: string; name: string; code: string }>>`SELECT "id", "name", "code" FROM "schools" WHERE "id" = ${input.schoolId} FOR UPDATE`;
    const school = schools[0];
    if (!school) return { ok: false as const, reason: 'SCHOOL_NOT_FOUND' as const };
    if (school.code !== input.confirmCode) return { ok: false as const, reason: 'CONFIRMATION_MISMATCH' as const };
    if ((await tx.admin.count({ where: { schoolId: school.id } })) > 0) return { ok: false as const, reason: 'SCHOOL_HAS_ADMIN' as const };

    // lock the token row too (the owner console's generate and revoke lock the same row)
    const rows = await tx.$queryRaw<Array<{ createdAt: Date; expiresAt: Date; consumedAt: Date | null; revokedAt: Date | null }>>`
      SELECT "createdAt", "expiresAt", "consumedAt", "revokedAt" FROM "school_setup_tokens" WHERE "schoolId" = ${school.id} FOR UPDATE`;
    const previous = invitationStatus(rows[0] ?? null);
    const decision = rotationDecision(previous, input.replacePending === true);
    if (!decision.allowed) return { ok: false as const, reason: 'INVITATION_PENDING' as const };

    const issued = await rotateSetupToken(tx, school.id, input.ttlHours);
    await recordAuditEvent(tx, {
      actorType: 'SYSTEM',
      actorId: null,
      action: previous === 'NONE' ? 'REGISTRATION_INVITATION_CREATED' : 'REGISTRATION_INVITATION_REGENERATED',
      targetType: 'SCHOOL',
      targetId: school.id,
      schoolId: school.id,
      metadata: { via: 'operator-cli', expiresAt: issued.expiresAt.toISOString(), ...(previous !== 'NONE' ? { previousStatus: previous } : {}), replacedPending: decision.replacesPending },
    });
    return { ok: true as const, token: issued.token, expiresAt: issued.expiresAt, schoolName: school.name, schoolCode: school.code, replaced: previous };
  });
}
