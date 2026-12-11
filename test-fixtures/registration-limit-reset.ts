import './require-disposable-db.js'; // MUST stay the first import: this helper issues queries, so it proves the disposable database itself (it never relies on its caller)
import { type PrismaClient } from '@prisma/client';
import prisma from '../src/config/database.js';

// Test helper for the DISPOSABLE test database only. POST /api/admin/register has a platform-wide ceiling (src/middleware/registration-rate-limit.ts:
// 60 a minute) and a per-school limit (10 an hour). An integration test that registers many times in a few seconds (often against one school) clears the
// REGISTRATION counters between steps instead of weakening the limits. The limits themselves are tested in test-registration-rate-limit.ts and in the
// rate-limit sections of the registration suites, which send their counted requests WITHOUT calling this. Only the two registration namespaces are touched
// (never the login, owner or school-creation counters).
export async function resetRegistrationLimits(db: Pick<PrismaClient, '$executeRaw'> = prisma): Promise<void> {
  await db.$executeRaw`DELETE FROM rate_limit_counters WHERE "key" LIKE 'registration-global:%' OR "key" LIKE 'registration-school:%'`;
}
