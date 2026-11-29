import { type Prisma } from '@prisma/client';
import { AppError } from './errors.js';

/**
 * Re-check, INSIDE the writing transaction, that an academic year is still DRAFT, holding a share lock on the year row until the transaction ends.
 * A status change (academic-year.service, which takes FOR UPDATE on the same row) therefore waits for this write, or this write waits for it and then sees the new
 * status: a configuration change can never be committed into a year that was activated in between. Share locks do not block each other, so concurrent
 * configuration writes in one DRAFT year are unaffected.
 */
export async function assertYearDraftLocked(tx: Prisma.TransactionClient, academicYearId: string, message: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ status: string }>>`SELECT "status"::text AS "status" FROM "academic_years" WHERE "id" = ${academicYearId} FOR SHARE`;
  if (rows.length === 0) throw new AppError(404, 'Academic year not found');
  if (rows[0]!.status !== 'DRAFT') throw new AppError(400, message);
}
