-- Platform owner security (Phase 5D). ADDITIVE ONLY: two columns on "platform_owners" (both with a safe default / nullable) and nine new values on the
-- "PlatformAuditAction" enum. No table is rewritten, no row is read or changed, nothing is dropped.
--
--   platform_owners."mustChangePassword"  BOOLEAN NOT NULL DEFAULT false   true while the owner holds a TEMPORARY password issued by the operator recovery CLI
--   platform_owners."passwordChangedAt"   TIMESTAMPTZ(3) NULL              when the owner last changed the password (NULL: never changed since creation)
--
--   OWNER_LOGIN_SUCCEEDED / OWNER_LOGIN_FAILED / OWNER_LOGOUT            owner sign-in, failed sign-in, sign-out
--   OWNER_CREATED / OWNER_PASSWORD_CHANGED / OWNER_PASSWORD_RECOVERED    account creation (CLI), password change, operator recovery (CLI)
--   OWNER_DEACTIVATED / OWNER_REACTIVATED / OWNER_SESSIONS_REVOKED       operator account controls (CLI)
--
-- DEPLOYMENT ORDER: apply this migration (prisma migrate deploy) BEFORE deploying the application version that serves /api/platform/auth/change-password and writes these
-- events: the new code selects the two columns and writes the new enum values, and an unknown column or value would fail. Depends on 20261208090000 (the enum and the
-- audit table). Run it through the direct (non-pooled) connection, after a backup. ALTER TYPE ... ADD VALUE is allowed inside the migration transaction on PostgreSQL 12+;
-- the new values are first used by the application, after the migration has committed. Old application code keeps working on the migrated database (it neither selects
-- the new columns nor writes the new values).
--
-- ROLLBACK: roll the application back first. The two columns can be dropped; PostgreSQL cannot drop a single enum value and the extra values are harmless to older
-- code, so the supported rollback leaves them. Only if they must be removed, with NO rows using them (check first):
--   SELECT count(*) FROM "platform_audit_events" WHERE "action"::text LIKE 'OWNER\_%';
--   then recreate the type without them (CREATE TYPE "PlatformAuditAction_old" ...; ALTER TABLE ... ALTER COLUMN "action" TYPE ... USING "action"::text::...; DROP TYPE ...).
-- NOTE: once migration 20261210090000 is applied, audit rows cannot be deleted, so a rollback that needs the OWNER_* values gone must first follow that migration's rollback.
--   ALTER TABLE "platform_owners" DROP COLUMN "mustChangePassword", DROP COLUMN "passwordChangedAt";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261209090000_add_owner_security_and_audit_actions';   -- only if the history must also be rewound

-- AlterTable
ALTER TABLE "platform_owners" ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "passwordChangedAt" TIMESTAMPTZ(3);

-- AlterEnum
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_LOGIN_SUCCEEDED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_LOGIN_FAILED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_LOGOUT';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_CREATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_PASSWORD_CHANGED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_PASSWORD_RECOVERED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_DEACTIVATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_REACTIVATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'OWNER_SESSIONS_REVOKED';
