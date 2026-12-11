// Regression tests of test-fixtures/db-rejection.ts, the helper that decides whether a write was rejected by the expected database rule. Database-free and pure:
//   npx tsx test-db-rejection.ts
// The error objects below have exactly the shape Prisma 7 with the pg adapter produced against the disposable database (observed with PrismaClientKnownRequestError:
// check violation P2039 with kind "postgres", unique violation P2002 with kind UniqueConstraintViolation, foreign-key violation P2003 with kind ForeignKeyConstraintViolation).
// The point of the test: the helper accepts the EXPECTED database error and rejects every other outcome, including ones whose text merely looks right.
import { CHECK_VIOLATION, FOREIGN_KEY_VIOLATION, UNIQUE_VIOLATION, describeError, describeOutcome, outcomeOf, rejectedBy } from './test-fixtures/db-rejection.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); }
};

/** A Prisma-shaped error. The long `message` mimics Prisma's code frame (it contains the words "check" and "unique" from the CALLER's source, the trap of the old text match). */
function prismaError(prismaCode: string, cause: Record<string, unknown>, name = 'PrismaClientKnownRequestError'): Error {
  const frame = `\nInvalid \`client.model.insert()\` invocation in /repo/test.ts:1:1\n\n  1 check('unique check of the unique constraint', await client.model.insert(...))\n${'  ... more source lines ...\n'.repeat(20)}`;
  return Object.assign(new Error(`${frame}\nDatabase error`), { name, code: prismaCode, meta: { driverAdapterError: { name: 'DriverAdapterError', cause } } });
}
const checkViolation = (constraint: string) => prismaError('P2039', { originalCode: '23514', originalMessage: `new row for relation "t" violates check constraint "${constraint}"`, kind: 'postgres', code: '23514' });
const uniqueViolation = (index: string) => prismaError('P2002', { originalCode: '23505', originalMessage: `duplicate key value violates unique constraint "${index}"`, kind: 'UniqueConstraintViolation', constraint: { index }, table: 't' });
const foreignKeyViolation = (index: string) => prismaError('P2003', { originalCode: '23503', originalMessage: `insert or update on table "t" violates foreign key constraint "${index}"`, kind: 'ForeignKeyConstraintViolation', constraint: { index } });
const fails = (error: unknown) => outcomeOf(async () => { throw error; });

async function main(): Promise<void> {
  console.log('\n── the expected database error is recognised ──');
  const c = await fails(checkViolation('teacher_absences_dates_check'));
  check('a check violation: SQLSTATE 23514 and the constraint name, read from the structured metadata', !c.ok && c.sqlstate === '23514' && c.constraint === 'teacher_absences_dates_check' && c.prismaCode === 'P2039');
  check('...and rejectedBy accepts exactly that SQLSTATE and constraint', rejectedBy(c, { sqlstate: CHECK_VIOLATION, constraint: 'teacher_absences_dates_check' }));
  const u = await fails(uniqueViolation('cover_requests_live_lesson_key'));
  check('a unique violation: SQLSTATE 23505 and the index name (from constraint.index)', !u.ok && u.sqlstate === '23505' && u.constraint === 'cover_requests_live_lesson_key' && rejectedBy(u, { sqlstate: UNIQUE_VIOLATION, constraint: 'cover_requests_live_lesson_key' }));
  const noIndex = await fails(prismaError('P2002', { originalCode: '23505', originalMessage: 'duplicate key value violates unique constraint "only_in_text"', kind: 'UniqueConstraintViolation' }));
  check('...and when the index is only in the original message it is still found there', rejectedBy(noIndex, { sqlstate: UNIQUE_VIOLATION, constraint: 'only_in_text' }));

  console.log('\n── everything else is NOT accepted ──');
  const want = { sqlstate: CHECK_VIOLATION, constraint: 'teacher_absences_dates_check' };
  check('a write that SUCCEEDED is not a rejection', !rejectedBy(await outcomeOf(async () => 'inserted'), want));
  check('the right kind of violation on a DIFFERENT constraint is not accepted (the check name is compared exactly)', !rejectedBy(await fails(checkViolation('teacher_absences_scope_check')), want));
  check('a name that merely CONTAINS the expected one is not accepted either', !rejectedBy(await fails(checkViolation('teacher_absences_dates_check_v2')), want) && !rejectedBy(await fails(checkViolation('x_teacher_absences_dates_check')), want));
  check('a foreign-key violation is not a check violation (the unrelated database error the old text match could confuse)', !rejectedBy(await fails(foreignKeyViolation('teacher_absences_schoolId_fkey')), want));
  check('a unique violation is not a check violation, and a check violation is not a unique violation', !rejectedBy(await fails(uniqueViolation('teacher_absences_dates_check')), want) && !rejectedBy(await fails(checkViolation('cover_requests_live_lesson_key')), { sqlstate: UNIQUE_VIOLATION, constraint: 'cover_requests_live_lesson_key' }));
  check('a foreign-key violation can be expected explicitly (the helper is not check-specific)', rejectedBy(await fails(foreignKeyViolation('teacher_absences_schoolId_fkey')), { sqlstate: FOREIGN_KEY_VIOLATION, constraint: 'teacher_absences_schoolId_fkey' }));

  console.log('\n── the trap of the old text match ──');
  const trap = new Error(`Invalid invocation\n  1 check('a check constraint violated: unique constraint', create())\n...`);
  check('a plain Error whose TEXT says "check constraint" is not a database rejection', !rejectedBy(await fails(trap), want) && (await fails(trap)).ok === false);
  const others = await Promise.all([new TypeError('check constraint'), 'violates check constraint "teacher_absences_dates_check"', null, undefined, 42].map((e) => fails(e)));
  check('...nor a TypeError, a string, null, undefined or a number', others.length === 5 && others.every((o) => !rejectedBy(o, want)));
  check('a Prisma error WITHOUT database metadata (validation error, timeout) has no SQLSTATE', (() => { const d = describeError(Object.assign(new Error('check constraint "teacher_absences_dates_check"'), { name: 'PrismaClientValidationError' })); return d.sqlstate === null && d.constraint === null; })());
  check('metadata on an error that is NOT a Prisma request error is ignored (not trusted)', (() => { const d = describeError(prismaError('P2039', { originalCode: '23514', originalMessage: 'violates check constraint "teacher_absences_dates_check"' }, 'SomeOtherError')); return d.sqlstate === null && d.constraint === null; })());
  check('malformed metadata (wrong types, missing parts) never throws and yields no match', [{ meta: 'x' }, { meta: { driverAdapterError: 5 } }, { name: 'PrismaClientKnownRequestError', meta: { driverAdapterError: { cause: { originalCode: 23514, constraint: { index: 7 } } } } }].every((e) => { const d = describeError(e); return d.sqlstate === null && d.constraint === null; }));
  check('a missing constraint name never matches an expectation', !rejectedBy(await fails(prismaError('P2039', { originalCode: '23514', originalMessage: 'check failed' })), want));
  check('describeOutcome reports the facts for a failing check, without the error text', describeOutcome(c) === 'PrismaClientKnownRequestError prisma=P2039 sqlstate=23514 constraint=teacher_absences_dates_check' && describeOutcome({ ok: true }) === 'the write SUCCEEDED');

  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((error) => { console.log(`  ✗ FAIL unexpected error — ${String(error)}`); process.exit(1); });
