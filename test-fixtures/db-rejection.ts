// Test helper: did the DATABASE reject a write, and WHICH rule rejected it? Pure (no database module, no query): it only reads the error a caller caught.
//
// Why it exists. Prisma puts the database's own answer in a structured place (error.meta.driverAdapterError.cause: the SQLSTATE in `originalCode` and the constraint
// either in `constraint.index` or inside `originalMessage`). The human-readable error `message` starts with a long code frame of the CALLING source lines, so reading
// (or truncating) the message is both fragile (the constraint text can be cut off) and too loose (the frame itself can contain the words "check" or "unique", which made
// a text match pass on the wrong error). This reads the structured fields only and compares the SQLSTATE and the exact constraint or index name.
//
// What it will NOT accept: a write that succeeded, an error that is not a Prisma request error with database metadata (a TypeError, a validation error, a timeout), a
// different SQLSTATE (a foreign-key violation is not a check violation), or the right kind of violation on a different constraint.

export type Outcome =
  | { ok: true }
  | { ok: false; name: string; prismaCode: string | null; sqlstate: string | null; constraint: string | null };

export interface Expected { sqlstate: string; constraint: string }

export const CHECK_VIOLATION = '23514';
export const UNIQUE_VIOLATION = '23505';
export const FOREIGN_KEY_VIOLATION = '23503';

const asRecord = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null);

/** Read the database's answer out of a caught error. Anything that does not carry it yields sqlstate and constraint null. */
export function describeError(error: unknown): Extract<Outcome, { ok: false }> {
  const e = asRecord(error);
  const name = typeof e?.name === 'string' ? e.name : typeof error;
  const prismaCode = typeof e?.code === 'string' ? e.code : null;
  // only a Prisma request error carries trustworthy database metadata
  const cause = name === 'PrismaClientKnownRequestError' ? asRecord(asRecord(asRecord(e?.meta)?.driverAdapterError)?.cause) : null;
  const sqlstate = typeof cause?.originalCode === 'string' ? cause.originalCode : null;
  let constraint: string | null = null;
  const index = asRecord(cause?.constraint)?.index;
  if (typeof index === 'string') constraint = index;
  else if (typeof cause?.originalMessage === 'string') constraint = /constraint "([^"]+)"/.exec(cause.originalMessage)?.[1] ?? null;
  return { ok: false, name, prismaCode, sqlstate, constraint };
}

/** Run a write and report what happened. Never throws. */
export async function outcomeOf(work: () => Promise<unknown>): Promise<Outcome> {
  try {
    await work();
    return { ok: true };
  } catch (error) {
    return describeError(error);
  }
}

/** True only when the database rejected the write with exactly this SQLSTATE on exactly this constraint or index. */
export const rejectedBy = (outcome: Outcome, expected: Expected): boolean => !outcome.ok && outcome.sqlstate === expected.sqlstate && outcome.constraint === expected.constraint;

/** A short description for a failing check's detail. */
export const describeOutcome = (outcome: Outcome): string => (outcome.ok ? 'the write SUCCEEDED' : `${outcome.name} prisma=${outcome.prismaCode ?? '-'} sqlstate=${outcome.sqlstate ?? '-'} constraint=${outcome.constraint ?? '-'}`);
