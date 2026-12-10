-- Platform owner authentication (Phase 1 of the owner console). ADDITIVE ONLY: two new tables and their indexes.
-- "admins", "admin_sessions", "schools" and every existing row are not altered or read: the platform owner is a separate identity, NOT a role of
-- Admin, and Admin.schoolId stays NOT NULL.
--
-- platform_owners:         the operator accounts. "email" is stored lowercase (CHECK) and is unique. Created only by the operator CLI (npm run owner:create).
-- platform_owner_sessions: one row per login. Only the SHA-256 hash of the random 32-byte token is stored ("tokenHash", 64 lowercase hex characters, CHECK);
--                          the raw token exists only in the browser cookie. "revokedAt" is set by logout; "expiresAt" is absolute (8 hours after login).
--
-- DEPLOYMENT ORDER: apply this migration (prisma migrate deploy) BEFORE deploying the application version that serves /api/platform/*, then create
-- the first owner with the CLI. Until the tables exist, only /api/platform/* answers 5xx; school routes are unaffected.
--
-- ROLLBACK (nothing outside these two tables depends on them; roll the application back first, then run):
--   DROP TABLE "platform_owner_sessions";
--   DROP TABLE "platform_owners";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261206090000_add_platform_owner_auth';   -- only if the migration history must also be rewound
-- Dropping the tables signs every owner out and deletes the owner accounts (recreate them with the CLI). School data is untouched.

-- CreateTable
CREATE TABLE "platform_owners" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastLoginAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "platform_owners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_owner_sessions" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "lastUsedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_owner_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "platform_owners_email_key" ON "platform_owners"("email");

-- CreateIndex
CREATE UNIQUE INDEX "platform_owner_sessions_tokenHash_key" ON "platform_owner_sessions"("tokenHash");

-- CreateIndex
CREATE INDEX "platform_owner_sessions_ownerId_idx" ON "platform_owner_sessions"("ownerId");

-- CreateIndex: the cleanup of expired sessions
CREATE INDEX "platform_owner_sessions_expiresAt_idx" ON "platform_owner_sessions"("expiresAt");

-- AddForeignKey: deleting an owner deletes its sessions
ALTER TABLE "platform_owner_sessions" ADD CONSTRAINT "platform_owner_sessions_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "platform_owners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Integrity the application also enforces, kept in the database so no other writer can break it:
-- the email is stored normalized and bounded, the name is not blank, the password hash is the application's PBKDF2 format,
-- the session token hash is exactly a SHA-256 hex digest, and a session expires after it was created.
ALTER TABLE "platform_owners" ADD CONSTRAINT "platform_owners_email_check" CHECK ("email" = lower("email") AND char_length("email") BETWEEN 3 AND 254 AND position('@' in "email") > 1);
ALTER TABLE "platform_owners" ADD CONSTRAINT "platform_owners_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 200);
ALTER TABLE "platform_owners" ADD CONSTRAINT "platform_owners_passwordHash_check" CHECK ("passwordHash" LIKE 'pbkdf2$%');
ALTER TABLE "platform_owner_sessions" ADD CONSTRAINT "platform_owner_sessions_tokenHash_check" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "platform_owner_sessions" ADD CONSTRAINT "platform_owner_sessions_expiresAt_check" CHECK ("expiresAt" > "createdAt");
