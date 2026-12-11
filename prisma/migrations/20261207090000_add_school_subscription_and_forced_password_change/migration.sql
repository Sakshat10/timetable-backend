-- Owner-controlled school creation (Phase 2): school account status, subscriptions, forced password change, platform audit trail.
-- ADDITIVE ONLY. Existing rows are unchanged and NO data is backfilled: every existing school becomes status ACTIVE and has NO subscription row (a school without a
-- subscription is unmetered and keeps access); every existing admin becomes isActive=true, mustChangePassword=false. New columns use constant defaults, so the
-- ALTERs are quick and take no long lock.
--
-- schools.status:                 ACTIVE | SUSPENDED (account state, independent of the subscription).
-- admins.isActive / mustChangePassword / passwordChangedAt: see prisma/schema.prisma.
-- school_subscriptions:           one row per school (UNIQUE schoolId); dates are calendar dates; endDate >= startDate; plan is a short identifier.
-- platform_audit_events:          append-only audit trail; actorId/schoolId are plain ids with NO foreign key (the trail outlives its subjects).
--
-- DEPLOYMENT ORDER: apply (prisma migrate deploy) BEFORE deploying the application version that reads these columns; the new application code selects
-- schools.status and admins.isActive/mustChangePassword on every authenticated request, so an old database behind new code would fail ALL school requests.
-- Take a Neon branch/backup first and use the direct (non-pooled) connection string for migrate.
--
-- ROLLBACK (roll the application back first, then run in this order; nothing else depends on these objects):
--   DROP TABLE "platform_audit_events";
--   DROP TABLE "school_subscriptions";
--   ALTER TABLE "admins" DROP COLUMN "passwordChangedAt", DROP COLUMN "mustChangePassword", DROP COLUMN "isActive";
--   ALTER TABLE "schools" DROP COLUMN "status";
--   DROP TYPE "PlatformAuditAction"; DROP TYPE "AuditActorType"; DROP TYPE "SubscriptionStatus"; DROP TYPE "SchoolStatus";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261207090000_add_school_subscription_and_forced_password_change';  -- only to rewind the history
-- Rolling back deletes the audit trail, every subscription and the suspension state (suspended schools become accessible again). School data is untouched.

-- CreateEnum
CREATE TYPE "SchoolStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL', 'ACTIVE', 'EXPIRED', 'CANCELLED', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM_OWNER', 'SCHOOL_ADMIN', 'SYSTEM');

-- CreateEnum
CREATE TYPE "PlatformAuditAction" AS ENUM ('SCHOOL_CREATED', 'SCHOOL_ADMIN_CREATED', 'TEMP_CREDENTIALS_ISSUED', 'SUBSCRIPTION_INITIALIZED', 'ADMIN_PASSWORD_CHANGED');

-- AlterTable
ALTER TABLE "schools" ADD COLUMN "status" "SchoolStatus" NOT NULL DEFAULT 'ACTIVE';

-- AlterTable
ALTER TABLE "admins" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "passwordChangedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "school_subscriptions" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "plan" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "school_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_audit_events" (
    "id" TEXT NOT NULL,
    "actorType" "AuditActorType" NOT NULL,
    "actorId" TEXT,
    "action" "PlatformAuditAction" NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "schoolId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "school_subscriptions_schoolId_key" ON "school_subscriptions"("schoolId");

-- CreateIndex
CREATE INDEX "school_subscriptions_status_idx" ON "school_subscriptions"("status");

-- CreateIndex
CREATE INDEX "school_subscriptions_endDate_idx" ON "school_subscriptions"("endDate");

-- CreateIndex
CREATE INDEX "platform_audit_events_schoolId_createdAt_idx" ON "platform_audit_events"("schoolId", "createdAt");

-- CreateIndex
CREATE INDEX "platform_audit_events_action_createdAt_idx" ON "platform_audit_events"("action", "createdAt");

-- CreateIndex
CREATE INDEX "platform_audit_events_actorId_idx" ON "platform_audit_events"("actorId");

-- AddForeignKey: deleting a school deletes its subscription (the audit trail has no foreign key on purpose)
ALTER TABLE "school_subscriptions" ADD CONSTRAINT "school_subscriptions_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Integrity kept in the database so no other writer can break it: a subscription never ends before it starts, and the plan is a short identifier.
ALTER TABLE "school_subscriptions" ADD CONSTRAINT "school_subscriptions_dates_check" CHECK ("endDate" >= "startDate");
ALTER TABLE "school_subscriptions" ADD CONSTRAINT "school_subscriptions_plan_check" CHECK ("plan" ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,49}$');
ALTER TABLE "platform_audit_events" ADD CONSTRAINT "platform_audit_events_target_check" CHECK (char_length("targetType") BETWEEN 1 AND 50 AND char_length("targetId") BETWEEN 1 AND 100);
