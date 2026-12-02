-- Security (rate limiting, Phase B): shared fixed-window counters, so a rate limit holds across several API instances.
--
-- Purely additive: ONE new table and ONE index. No existing table, column, index or row is altered or read.
--
-- One row per (limiter, client or school): "key" is "<limiter name>:<keyed hash of the identifier>". The application stores only a keyed hash
-- (HMAC-SHA256) of IP addresses, emails and school ids, never the raw value. "expiresAt" is the end of the fixed window; a row whose window has
-- ended is semantically absent (the next hit restarts it at 1) and is deleted in batches by the application.
--
-- The count is changed only by the application's single atomic upsert (INSERT ... ON CONFLICT DO UPDATE), which serialises concurrent requests on the row.
--
-- ROLLBACK: `DROP TABLE "rate_limit_counters";` Nothing depends on it. Dropping it only forgets the current windows: counters start again from zero, and
-- until the application code that uses the table is rolled back first, the limits it enforces (login, registration, expensive operations) fail closed.

-- CreateTable
CREATE TABLE "rate_limit_counters" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "rate_limit_counters_pkey" PRIMARY KEY ("key")
);

-- The key is bounded (a keyed hash plus a short limiter name) and a counter is never negative.
ALTER TABLE "rate_limit_counters" ADD CONSTRAINT "rate_limit_counters_key_length_check" CHECK (char_length("key") BETWEEN 1 AND 200);
ALTER TABLE "rate_limit_counters" ADD CONSTRAINT "rate_limit_counters_count_check" CHECK ("count" >= 0);

-- CreateIndex: the batched cleanup of expired rows
CREATE INDEX "rate_limit_counters_expiresAt_idx" ON "rate_limit_counters"("expiresAt");
