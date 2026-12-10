import { type Prisma, type PlatformAuditAction, type AuditActorType } from '@prisma/client';

// The platform audit trail. Append-only: this module only inserts. Every record carries who (actorType + actorId), what (action), to what (targetType + targetId),
// which school (schoolId, when there is one) and when (createdAt, set by the database). It is written through the SAME transaction client as the change it
// describes, so an event never exists without its change and a change never exists without its event.
//
// SECRETS NEVER GO IN. `metadata` is for facts (a plan name, a count). The writer refuses any metadata key that looks like a credential, so a later change cannot
// start storing a password, a hash or a token in the trail by accident.

export const FORBIDDEN_METADATA_KEY = /pass(word)?|secret|token|hash|credential|cookie|session/i;

export interface AuditEventInput {
  actorType: AuditActorType;
  actorId: string | null;
  action: PlatformAuditAction;
  targetType: string;
  targetId: string;
  schoolId?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
}

export function assertSafeMetadata(metadata: Record<string, unknown> | undefined): void {
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (FORBIDDEN_METADATA_KEY.test(key)) throw new Error(`Audit metadata key "${key}" is not allowed (credentials never go in the audit trail)`);
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`Audit metadata "${key}" must be a string, number, boolean or null`);
  }
}

export async function recordAuditEvent(tx: Pick<Prisma.TransactionClient, 'platformAuditEvent'>, event: AuditEventInput): Promise<void> {
  assertSafeMetadata(event.metadata);
  await tx.platformAuditEvent.create({
    data: {
      actorType: event.actorType,
      actorId: event.actorId,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      schoolId: event.schoolId ?? null,
      ...(event.metadata ? { metadata: event.metadata } : {}),
    },
  });
}
