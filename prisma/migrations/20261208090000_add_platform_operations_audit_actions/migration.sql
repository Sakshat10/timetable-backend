-- Platform owner operations (Phase 3). ADDITIVE ONLY: seven new values on the "PlatformAuditAction" enum and two indexes on "platform_audit_events".
-- No table is rewritten, no row is read or changed, no column is added.
--
--   SCHOOL_SUSPENDED / SCHOOL_REACTIVATED          the owner changed a school's account state
--   SUBSCRIPTION_UPDATED / SUBSCRIPTION_EXTENDED   the owner changed a subscription's plan, status or dates / moved its end date later
--   ADMIN_DEACTIVATED / ADMIN_REACTIVATED          the owner disabled / re-enabled a school administrator
--   ADMIN_PASSWORD_RESET                           the owner issued a new temporary password (the password itself is never recorded)
-- The indexes serve the audit-log API (date range and target filters).
--
-- DEPLOYMENT ORDER: apply this migration (prisma migrate deploy) BEFORE deploying the application version that serves the Phase 3 routes: the new code writes these
-- enum values, and writing an unknown value would fail. Depends on 20261207090000_add_school_subscription_and_forced_password_change (it creates the enum and the
-- table). Run it through the direct (non-pooled) connection, after a Neon branch/backup. ALTER TYPE ... ADD VALUE is allowed inside the migration transaction
-- on PostgreSQL 12+; the new values are first used by the application, after the migration has committed.
--
-- ROLLBACK: roll the application back first. PostgreSQL cannot drop a single enum value, and the extra values are harmless to older code, so the supported
-- rollback is to leave them. Only if they must be removed, with NO rows using them (check first):
--   SELECT count(*) FROM "platform_audit_events" WHERE "action" IN ('SCHOOL_SUSPENDED','SCHOOL_REACTIVATED','SUBSCRIPTION_UPDATED','SUBSCRIPTION_EXTENDED','ADMIN_DEACTIVATED','ADMIN_REACTIVATED','ADMIN_PASSWORD_RESET');
--   then recreate the type without them (CREATE TYPE "PlatformAuditAction_old" ...; ALTER TABLE ... ALTER COLUMN "action" TYPE ... USING "action"::text::...; DROP TYPE ...).
-- The indexes drop cleanly:
--   DROP INDEX "platform_audit_events_createdAt_idx";
--   DROP INDEX "platform_audit_events_targetId_idx";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261208090000_add_platform_operations_audit_actions';   -- only if the history must also be rewound

-- AlterEnum
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SCHOOL_SUSPENDED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SCHOOL_REACTIVATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SUBSCRIPTION_UPDATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SUBSCRIPTION_EXTENDED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_DEACTIVATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_REACTIVATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'ADMIN_PASSWORD_RESET';

-- CreateIndex
CREATE INDEX "platform_audit_events_createdAt_idx" ON "platform_audit_events"("createdAt");

-- CreateIndex
CREATE INDEX "platform_audit_events_targetId_idx" ON "platform_audit_events"("targetId");
