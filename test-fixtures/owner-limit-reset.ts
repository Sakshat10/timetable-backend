import './require-disposable-db.js'; // MUST stay the first import: this helper issues queries, so it proves the disposable database itself (it never relies on its caller)
import { type PrismaClient } from '@prisma/client';
import prisma from '../src/config/database.js';

// Test helper for the DISPOSABLE test database only (every importer has already loaded the disposable-database guard as its first import).
//
// The platform owner's operations are rate-limited per owner (src/middleware/owner-rate-limits.ts: for example 10 school creations an hour). A long integration test drives
// one owner through far more requests than a person ever would, including many deliberately invalid ones (each counts), so it clears the OPERATION counters between steps
// instead of weakening a limit. This deletes ONLY the owner-operation namespaces: never the owner login throttle ("owner-login-*"), never the school login or
// registration limits, and never another test's rows outside those prefixes. Tests of the limits themselves do NOT call it between the requests they are counting.
export const OWNER_OPERATION_LIMITERS = ['owner-school-create', 'owner-school-state', 'owner-subscription-change', 'owner-admin-state', 'owner-admin-reset', 'owner-invitation', 'owner-password-change', 'owner-read'] as const;

export async function resetOwnerOperationLimits(db: Pick<PrismaClient, '$executeRaw'> = prisma): Promise<void> {
  await db.$executeRaw`DELETE FROM rate_limit_counters WHERE "key" ~ '^owner-(school-create|school-state|subscription-change|admin-state|admin-reset|invitation|password-change|read):'`;
}
