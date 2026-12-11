-- School administrator self-registration with one-time invitation codes. ADDITIVE and RELAXING only: no row is rewritten or deleted.
--
--   1. "admins"."name" becomes OPTIONAL (DROP NOT NULL). An administrator who registers with the school's invitation code gives only an email and a
--      password; inventing a name would put false data in the table. Every existing admin keeps its name; no row is read or changed.
--   2. "school_setup_tokens" (the school's registration invitation: one row per school, only the SHA-256 hash of the code) gains "revokedAt", set when the
--      platform owner revokes an unused code. A revoked code can never be claimed. Existing rows get NULL (not revoked): their meaning is unchanged.
--   3. Five new "PlatformAuditAction" values for the invitation lifecycle and the registration itself.
--
-- DEPLOYMENT ORDER: apply this migration (prisma migrate deploy) BEFORE deploying the application version that uses it: the new code writes "revokedAt", the
-- new enum values and admins without a name. The older application keeps working on the migrated schema (it never reads "revokedAt", never writes the new
-- enum values, and always supplies a name). Run it through the direct (non-pooled) connection, after a backup. ALTER TYPE ... ADD VALUE is allowed inside the
-- migration transaction on PostgreSQL 12+; the new values are first used by the application, after the migration has committed.
--
-- ROLLBACK (roll the application back first):
--   ALTER TABLE "school_setup_tokens" DROP CONSTRAINT "school_setup_tokens_revocation_check";
--   ALTER TABLE "school_setup_tokens" DROP COLUMN "revokedAt";            -- a revoked, unused code would become usable again: delete such rows first
--                                                                          -- (DELETE FROM "school_setup_tokens" WHERE "revokedAt" IS NOT NULL;)
--   ALTER TABLE "admins" ALTER COLUMN "name" SET NOT NULL;                -- fails while an admin has no name: give those rows a name first
--   The enum values cannot be dropped one by one and are harmless to older code: leave them (see 20261208090000 for the full procedure if ever needed).
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261211090000_add_registration_invitations';   -- only if the history must also be rewound

-- AlterTable
ALTER TABLE "admins" ALTER COLUMN "name" DROP NOT NULL;

-- AlterTable
ALTER TABLE "school_setup_tokens" ADD COLUMN "revokedAt" TIMESTAMPTZ(3);

-- A revocation is coherent: it never precedes issuance, and a code is never both consumed and revoked (one of the two ends its life).
ALTER TABLE "school_setup_tokens"
  ADD CONSTRAINT "school_setup_tokens_revocation_check" CHECK (
    "revokedAt" IS NULL OR ("revokedAt" >= "createdAt" AND "consumedAt" IS NULL)
  );

-- AlterEnum
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'REGISTRATION_INVITATION_CREATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'REGISTRATION_INVITATION_REVOKED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'REGISTRATION_INVITATION_REGENERATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SCHOOL_ADMIN_REGISTERED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SCHOOL_ADMIN_REGISTRATION_FAILED';
