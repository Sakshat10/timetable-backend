// Phase 5D: audit immutability. platform_audit_events is append-only AT THE DATABASE: UPDATE, DELETE and TRUNCATE are refused by triggers (migration 20261210090000), while
// INSERT and SELECT (the audit writer and the audit-log API) are untouched. Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-audit-immutability.ts
//
// EVERY destructive attempt runs inside a transaction that is ALWAYS rolled back, even when the statement unexpectedly succeeds, so this test can never damage the table
// whatever state the database is in (a missing migration would make it FAIL, not delete anything).
//
//   A  the objects: three triggers with the right timing and scope, one function, all enabled
//   B  INSERT and SELECT keep working (single, concurrent, every new owner action, the Prisma writer, raw SQL)
//   C  UPDATE, DELETE and TRUNCATE are rejected, through raw SQL AND through Prisma; the row is unchanged afterwards
//   D  a rejected statement poisons only its own transaction (atomicity with the change it audits, both ways)
//   E  the audit-log API still works and still has no write route
//   F  deleting a school or an owner is not blocked and does not touch audit rows (no foreign keys)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { recordAuditEvent } from './src/modules/platform-audit/platform-audit.js';
import { setDefaultRateLimitStore } from './src/middleware/rate-limit.distributed.js';
import { appEnv, makeOwner, makeSession, ownerHeaders, runId } from './test-fixtures/owner-test-kit.js';

process.env.NODE_ENV = 'production';
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const RUN = runId();
const TARGET_TYPE = `IMMUT_${RUN}`;
class Rollback extends Error {}
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Prisma wraps a database error: the database's own message and SQLSTATE are in meta.driverAdapterError.cause (raw queries put them in the message). Both are searched. */
function describeError(error: unknown): string {
  const e = error as { message?: string; code?: string; meta?: { driverAdapterError?: { cause?: { originalMessage?: string; originalCode?: string } } } };
  const cause = e.meta?.driverAdapterError?.cause;
  return [e.message ?? String(error), e.code ?? '', cause?.originalCode ?? '', cause?.originalMessage ?? ''].join(' | ');
}

/** Run a statement inside a transaction that is ALWAYS rolled back. `succeeded` means the database accepted it (it was rolled back all the same). */
async function attempt(work: (tx: Tx) => Promise<unknown>): Promise<{ succeeded: boolean; message: string }> {
  try {
    await prisma.$transaction(async (tx) => { await work(tx); throw new Rollback(); });
    return { succeeded: true, message: '' };
  } catch (error) {
    if (error instanceof Rollback) return { succeeded: true, message: '' };
    return { succeeded: false, message: describeError(error) };
  }
}
const refusedByTrigger = (r: { succeeded: boolean; message: string }, op: string): boolean => !r.succeeded && /append-only/.test(r.message) && r.message.includes(op);

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);

  // ===================================================================================================================
  section('A. the objects');
  {
    const triggers = await prisma.$queryRaw<Array<{ tgname: string; tgenabled: string; tgtype: number; fn: string }>>`
      SELECT t.tgname, t.tgenabled::text AS tgenabled, t.tgtype::int AS tgtype, p.proname AS fn
      FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'platform_audit_events'::regclass AND NOT t.tgisinternal ORDER BY t.tgname`;
    const by = Object.fromEntries(triggers.map((t) => [t.tgname, t]));
    // tgtype bits: 1 = ROW, 2 = BEFORE, 4 = INSERT, 8 = DELETE, 16 = UPDATE, 32 = TRUNCATE
    check('exactly three triggers exist on platform_audit_events, all enabled, all calling the one function', triggers.length === 3 && triggers.every((t) => t.tgenabled === 'O' && t.fn === 'platform_audit_events_reject_change'), JSON.stringify(triggers));
    check('...UPDATE: BEFORE, per row', by.platform_audit_events_no_update?.tgtype === 1 + 2 + 16, String(by.platform_audit_events_no_update?.tgtype));
    check('...DELETE: BEFORE, per row', by.platform_audit_events_no_delete?.tgtype === 1 + 2 + 8, String(by.platform_audit_events_no_delete?.tgtype));
    check('...TRUNCATE: BEFORE, per statement (TRUNCATE fires no row triggers)', by.platform_audit_events_no_truncate?.tgtype === 2 + 32, String(by.platform_audit_events_no_truncate?.tgtype));
    check('there is NO INSERT trigger (appending stays unconstrained)', triggers.every((t) => (t.tgtype & 4) === 0));
    const cols = await prisma.$queryRaw<Array<{ column_name: string }>>`SELECT column_name FROM information_schema.columns WHERE table_name = 'platform_owners' AND column_name IN ('mustChangePassword','passwordChangedAt') ORDER BY column_name`;
    check('the owner-security migration is applied too (mustChangePassword, passwordChangedAt)', cols.length === 2);
    const migrations = await prisma.$queryRaw<Array<{ migration_name: string; finished_at: Date | null }>>`SELECT migration_name, finished_at FROM "_prisma_migrations" WHERE migration_name IN ('20261209090000_add_owner_security_and_audit_actions','20261210090000_make_platform_audit_events_append_only')`;
    check('both migrations are recorded as finished', migrations.length === 2 && migrations.every((m) => m.finished_at !== null));
  }

  // ===================================================================================================================
  section('B. INSERT and SELECT keep working');
  const created: string[] = [];
  {
    await recordAuditEvent(prisma, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_CREATED', targetType: TARGET_TYPE, targetId: `t-${RUN}-1`, metadata: { via: 'test' } });
    const row = await prisma.platformAuditEvent.findFirst({ where: { targetType: TARGET_TYPE, targetId: `t-${RUN}-1` } });
    check('the audit writer (recordAuditEvent through the Prisma client) inserts a row', !!row && row.action === 'OWNER_CREATED');
    if (row) created.push(row.id);
    await prisma.$executeRaw`INSERT INTO "platform_audit_events" ("id","actorType","action","targetType","targetId","createdAt") VALUES (${`raw-${RUN}`}, 'SYSTEM', 'OWNER_LOGOUT', ${TARGET_TYPE}, ${`t-${RUN}-2`}, now())`;
    created.push(`raw-${RUN}`);
    check('a raw INSERT works', (await prisma.platformAuditEvent.count({ where: { id: `raw-${RUN}` } })) === 1);
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => recordAuditEvent(prisma, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_LOGIN_FAILED', targetType: TARGET_TYPE, targetId: `t-${RUN}-c${i}`, metadata: { client: 'abc' } })));
    check('20 concurrent inserts all succeed', results.every((r) => r.status === 'fulfilled'));
    const newActions = ['OWNER_LOGIN_SUCCEEDED', 'OWNER_LOGIN_FAILED', 'OWNER_LOGOUT', 'OWNER_CREATED', 'OWNER_PASSWORD_CHANGED', 'OWNER_PASSWORD_RECOVERED', 'OWNER_DEACTIVATED', 'OWNER_REACTIVATED', 'OWNER_SESSIONS_REVOKED'] as const;
    const each = await Promise.allSettled(newActions.map((action) => recordAuditEvent(prisma, { actorType: 'SYSTEM', actorId: null, action, targetType: TARGET_TYPE, targetId: `t-${RUN}-${action}` })));
    check('every one of the nine new owner actions is accepted by the enum (migration 20261209090000 applied)', each.every((r) => r.status === 'fulfilled'), each.map((r) => (r.status === 'rejected' ? String(r.reason).slice(0, 80) : 'ok')).join(' | '));
    const page = await prisma.platformAuditEvent.findMany({ where: { targetType: TARGET_TYPE }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 5 });
    check('SELECT (ordered, filtered, paged) and COUNT work', page.length === 5 && (await prisma.platformAuditEvent.count({ where: { targetType: TARGET_TYPE } })) === 2 + 20 + 9);
    const inTx = await attempt(async (tx) => { await recordAuditEvent(tx, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_CREATED', targetType: TARGET_TYPE, targetId: `t-${RUN}-tx` }); });
    check('an insert inside a transaction works', inTx.succeeded);
  }

  // ===================================================================================================================
  section('C. UPDATE, DELETE and TRUNCATE are rejected');
  const victim = await prisma.platformAuditEvent.findFirstOrThrow({ where: { targetType: TARGET_TYPE, targetId: `t-${RUN}-1` } });
  const snapshot = async () => JSON.stringify(await prisma.platformAuditEvent.findUnique({ where: { id: victim.id } }));
  const before = await snapshot();
  const totalBefore = await prisma.platformAuditEvent.count();
  {
    check('raw UPDATE of a row is rejected, and the message names the operation', refusedByTrigger(await attempt((tx) => tx.$executeRaw`UPDATE "platform_audit_events" SET "targetType" = 'TAMPERED' WHERE "id" = ${victim.id}`), 'UPDATE'));
    check('...even an UPDATE that changes nothing (SET x = x) is rejected', refusedByTrigger(await attempt((tx) => tx.$executeRaw`UPDATE "platform_audit_events" SET "targetType" = "targetType" WHERE "id" = ${victim.id}`), 'UPDATE'));
    check('...an UPDATE of metadata (rewriting history) is rejected', refusedByTrigger(await attempt((tx) => tx.$executeRaw`UPDATE "platform_audit_events" SET "metadata" = '{}'::jsonb WHERE "id" = ${victim.id}`), 'UPDATE'));
    check('...an UPDATE of createdAt (back-dating) is rejected', refusedByTrigger(await attempt((tx) => tx.$executeRaw`UPDATE "platform_audit_events" SET "createdAt" = now() - interval '1 year' WHERE "id" = ${victim.id}`), 'UPDATE'));
    check('Prisma update() is rejected', refusedByTrigger(await attempt((tx) => tx.platformAuditEvent.update({ where: { id: victim.id }, data: { targetType: 'TAMPERED' } })), 'UPDATE'));
    check('Prisma updateMany() is rejected', refusedByTrigger(await attempt((tx) => tx.platformAuditEvent.updateMany({ where: { id: victim.id }, data: { action: 'OWNER_LOGOUT' } })), 'UPDATE'));
    check('a bulk UPDATE of every row is rejected', refusedByTrigger(await attempt((tx) => tx.$executeRaw`UPDATE "platform_audit_events" SET "schoolId" = NULL`), 'UPDATE'));

    check('raw DELETE of a row is rejected', refusedByTrigger(await attempt((tx) => tx.$executeRaw`DELETE FROM "platform_audit_events" WHERE "id" = ${victim.id}`), 'DELETE'));
    check('Prisma delete() is rejected', refusedByTrigger(await attempt((tx) => tx.platformAuditEvent.delete({ where: { id: victim.id } })), 'DELETE'));
    check('Prisma deleteMany() is rejected (by id, by a filter and with no filter at all)', refusedByTrigger(await attempt((tx) => tx.platformAuditEvent.deleteMany({ where: { id: victim.id } })), 'DELETE') && refusedByTrigger(await attempt((tx) => tx.platformAuditEvent.deleteMany({ where: { targetType: TARGET_TYPE } })), 'DELETE') && refusedByTrigger(await attempt((tx) => tx.platformAuditEvent.deleteMany({})), 'DELETE'));
    check('DELETE ... USING / a retention-style purge (old rows) is rejected', refusedByTrigger(await attempt((tx) => tx.$executeRaw`DELETE FROM "platform_audit_events" WHERE "createdAt" < now() + interval '1 day'`), 'DELETE'));

    check('TRUNCATE is rejected (it fires no row triggers: the statement-level one stops it)', refusedByTrigger(await attempt((tx) => tx.$executeRaw`TRUNCATE TABLE "platform_audit_events"`), 'TRUNCATE'));
    check('TRUNCATE ... CASCADE is rejected too', refusedByTrigger(await attempt((tx) => tx.$executeRaw`TRUNCATE TABLE "platform_audit_events" CASCADE`), 'TRUNCATE'));

    const none = await attempt((tx) => tx.$executeRaw`UPDATE "platform_audit_events" SET "targetType" = 'X' WHERE "id" = ${`no-such-row-${RUN}`}`);
    check('a statement that matches NO row is a harmless no-op (row-level triggers fire per row): nothing to protect, nothing refused', none.succeeded);

    check('afterwards the row is byte-for-byte unchanged and no row was lost', (await snapshot()) === before && (await prisma.platformAuditEvent.count()) === totalBefore);
  }

  // ===================================================================================================================
  section('D. a rejected statement poisons only its own transaction');
  {
    const marker = `t-${RUN}-atomic-1`;
    let outcome = 'none';
    try {
      await prisma.$transaction(async (tx) => {
        await recordAuditEvent(tx, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_CREATED', targetType: TARGET_TYPE, targetId: marker });
        await tx.platformAuditEvent.deleteMany({ where: { id: victim.id } }); // refused
      });
    } catch { outcome = 'rejected'; }
    check('an audit insert and a refused DELETE in one transaction: the whole transaction fails and the insert is rolled back too', outcome === 'rejected' && (await prisma.platformAuditEvent.count({ where: { targetId: marker } })) === 0);

    const marker2 = `t-${RUN}-atomic-2`;
    let failed = false;
    try {
      await prisma.$transaction(async (tx) => {
        await recordAuditEvent(tx, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_CREATED', targetType: TARGET_TYPE, targetId: marker2 });
        throw new Error('the audited change failed');
      });
    } catch { failed = true; }
    check('when the audited change fails, its audit event is not left behind (change and event are one transaction)', failed && (await prisma.platformAuditEvent.count({ where: { targetId: marker2 } })) === 0);

    const marker3 = `t-${RUN}-atomic-3`;
    await recordAuditEvent(prisma, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_CREATED', targetType: TARGET_TYPE, targetId: marker3 });
    check('after rejected attempts the connection pool is healthy: a normal insert still works', (await prisma.platformAuditEvent.count({ where: { targetId: marker3 } })) === 1);
  }

  // ===================================================================================================================
  section('E. the audit-log API still works and still has no write route');
  const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
  const createdOwners: string[] = [];
  try {
    const app = await buildApp({ env: appEnv });
    apps.push(app);
    const owner = await makeOwner(prisma, 'immut', RUN);
    createdOwners.push(owner.id);
    const token = await makeSession(prisma, owner.id);
    await recordAuditEvent(prisma, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_CREATED', targetType: 'OWNER', targetId: owner.id });
    await recordAuditEvent(prisma, { actorType: 'PLATFORM_OWNER', actorId: owner.id, action: 'OWNER_LOGOUT', targetType: 'OWNER', targetId: owner.id });
    const list = await app.inject({ method: 'GET', url: `/api/platform/audit-events?limit=5&targetType=OWNER`, headers: ownerHeaders(token) });
    const body = list.json();
    check('GET /api/platform/audit-events answers 200 with rows and a total', list.statusCode === 200 && Array.isArray(body.data) && body.data.length > 0 && body.meta.total >= 1, list.body.slice(0, 160));
    const filtered = await app.inject({ method: 'GET', url: '/api/platform/audit-events?action=OWNER_LOGOUT&limit=200', headers: ownerHeaders(token) });
    check('...and filters by one of the NEW owner actions', filtered.statusCode === 200 && filtered.json().data.length > 0 && filtered.json().data.every((e: { action: string }) => e.action === 'OWNER_LOGOUT'));
    const ownerLogin = await app.inject({ method: 'GET', url: `/api/platform/audit-events?targetType=OWNER_LOGIN&targetId=${'a'.repeat(32)}`, headers: ownerHeaders(token) });
    check('...and accepts the 32-hex target id that failed-login events use', ownerLogin.statusCode === 200);
    const bad = await app.inject({ method: 'GET', url: '/api/platform/audit-events?targetId=not-an-id', headers: ownerHeaders(token) });
    check('...while a malformed targetId is still a 400', bad.statusCode === 400);
    const writes = await Promise.all((['POST', 'PUT', 'PATCH', 'DELETE'] as const).map((method) => app.inject({ method, url: '/api/platform/audit-events', headers: ownerHeaders(token), payload: {} })));
    const writesById = await Promise.all((['PUT', 'PATCH', 'DELETE'] as const).map((method) => app.inject({ method, url: `/api/platform/audit-events/${victim.id}`, headers: ownerHeaders(token), payload: {} })));
    check('the API has NO route that writes, changes or deletes an event (404 for POST/PUT/PATCH/DELETE)', [...writes, ...writesById].every((r) => r.statusCode === 404), [...writes, ...writesById].map((r) => r.statusCode).join());
  } finally {
    for (const app of apps) await app.close().catch(() => undefined);
    setDefaultRateLimitStore(undefined);
  }

  // ===================================================================================================================
  section('F. deleting a school or an owner is not blocked and does not touch audit rows');
  {
    const school = await prisma.school.create({ data: { name: `immut school ${RUN}`, code: `IMMUT_${RUN}` } });
    const owner = await makeOwner(prisma, 'immut-del', RUN);
    await makeSession(prisma, owner.id);
    await recordAuditEvent(prisma, { actorType: 'PLATFORM_OWNER', actorId: owner.id, action: 'SCHOOL_CREATED', targetType: 'SCHOOL', targetId: school.id, schoolId: school.id });
    await recordAuditEvent(prisma, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_CREATED', targetType: 'OWNER', targetId: owner.id });
    const count = () => prisma.platformAuditEvent.count({ where: { OR: [{ schoolId: school.id }, { targetId: owner.id }] } });
    check('two events reference the school and the owner', (await count()) === 2);
    const deleted = await Promise.allSettled([prisma.school.delete({ where: { id: school.id } }), prisma.platformOwner.delete({ where: { id: owner.id } })]);
    check('deleting the school (cascading its own data) and the owner (cascading its sessions) both succeed', deleted.every((d) => d.status === 'fulfilled'), deleted.map((d) => (d.status === 'rejected' ? String(d.reason).slice(0, 100) : 'ok')).join());
    check('...and the audit rows are still there, untouched (no foreign key, no cascade)', (await count()) === 2);
  }

  for (const id of createdOwners) await prisma.platformOwner.deleteMany({ where: { id } });
  // the events this test wrote stay: the trail is append-only (they carry the random target type ${TARGET_TYPE} and reference nothing)
}

main()
  .catch((error) => { fail++; console.log(`  ✗ FAIL unexpected error — ${error instanceof Error ? error.stack ?? error.message : String(error)}`); })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
    console.log(`\nRESULT: pass=${pass} fail=${fail}`);
    process.exit(fail === 0 ? 0 : 1);
  });
