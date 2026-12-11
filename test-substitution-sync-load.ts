// Substitution reconciliation under load (GET /api/substitutions reconciles the school's cover requests with its published timetable first).
// Before: ~3 queries PER ACTIVE ABSENCE on every call, and every concurrent call queued behind one advisory lock, each repeating the whole pass.
// Now: the shared reads happen once, inserts are batched, and concurrent calls of one school are coalesced (at most two passes however many callers).
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-substitution-sync-load.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { syncSchool } from './src/modules/substitution/substitution.sync.js';
import { hashPassword } from './src/utils/password.js';
import { createWorld, destroyWorld, prisma, rawPrisma, resetOperationLimits, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const PASSWORD = 'Syn#Test-Pass-2037';
const TEACHERS = 100;
const DAY = 24 * 3600 * 1000;

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const worlds: World[] = [];
  try {
    const w = await createWorld('SYNCLOAD'); worlds.push(w);
    const other = await createWorld('SYNCLOADB'); worlds.push(other);
    const login = async (world: World) => {
      const a = await prisma.admin.findUniqueOrThrow({ where: { id: world.adminId } });
      await prisma.admin.update({ where: { id: a.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
      return (await adminService.loginAdmin({ schoolId: world.schoolId, email: a.email, password: PASSWORD })).sessionToken;
    };
    const tok = await login(w);
    const tokB = await login(other);
    const get = async (url: string, token = tok) => {
      const res = await app.inject({ method: 'GET', url, remoteAddress: '203.0.113.88', headers: { cookie: `session_token=${token}` } });
      let body: any = {}; try { body = JSON.parse(res.body); } catch { /* */ }
      return { status: res.statusCode, body };
    };

    section('Fixture: 100 teachers, 5 200 ACTIVE absences (every Monday of 2030 for every teacher), a published timetable');
    const year = await prisma.academicYear.create({ data: { schoolId: w.schoolId, name: 'LOAD', startDate: new Date('2030-01-01'), endDate: new Date('2030-12-31'), status: 'ACTIVE' } });
    const grade = await prisma.grade.create({ data: { academicYearId: year.id, name: 'G1', displayOrder: 1 } });
    const subject = await prisma.subject.create({ data: { schoolId: w.schoolId, name: 'MATH', code: 'MATH' } });
    const teacherIds = Array.from({ length: TEACHERS }, () => randomUUID());
    await prisma.teacher.createMany({ data: teacherIds.map((id, i) => ({ id, schoolId: w.schoolId, name: `T${i}` })) });
    const sectionIds = Array.from({ length: TEACHERS }, () => randomUUID());
    await prisma.section.createMany({ data: sectionIds.map((id, i) => ({ id, gradeId: grade.id, name: `S${i}`, code: `S${i}` })) });
    const mkVersion = (n: number, status: 'PUBLISHED' | 'ARCHIVED') => prisma.timetableVersion.create({
      data: { schoolId: w.schoolId, academicYearId: year.id, versionNumber: n, status, solutionSource: 'CP_SAT', solverStatus: 'OPTIMAL', weightsVersion: 'V1', inputHash: `h${n}`, inputSnapshot: {}, metrics: {}, baselineMetrics: {}, publishedAt: new Date(), ...(status === 'ARCHIVED' ? { archivedAt: new Date() } : {}) },
    });
    const entriesFor = (versionId: string) => teacherIds.flatMap((teacherId, i) => [1, 2, 3].map((periodNumber) => ({ versionId, teacherId, sectionId: sectionIds[i]!, subjectId: subject.id, subjectRequirementId: randomUUID(), dayOfWeek: 'MONDAY' as const, periodNumber })));
    const v1 = await mkVersion(1, 'PUBLISHED');
    await prisma.timetableEntry.createMany({ data: entriesFor(v1.id) });
    const mondays: string[] = [];
    for (let t = Date.UTC(2030, 0, 1); t < Date.UTC(2031, 0, 1); t += DAY) if (new Date(t).getUTCDay() === 1) mondays.push(new Date(t).toISOString().slice(0, 10));
    await prisma.teacherAbsence.createMany({ data: teacherIds.flatMap((teacherId) => mondays.map((d) => ({ schoolId: w.schoolId, teacherId, startDate: new Date(d), endDate: new Date(d), scope: 'FULL_DAY' as const }))) });
    const absences = await prisma.teacherAbsence.count({ where: { schoolId: w.schoolId } });
    const expected = absences * 3;
    check(`fixture: ${absences} absences, ${expected} lessons to cover`, absences === TEACHERS * mondays.length);

    section('1. The first reconciliation creates everything, in bounded transactions and batched statements');
    let t0 = Date.now();
    const first = await get('/api/substitutions?limit=1');
    const firstMs = Date.now() - t0;
    const covers = await prisma.coverRequest.count({ where: { schoolId: w.schoolId } });
    check(`GET answers 200 and exactly ${expected} OPEN cover requests exist (none missing, none duplicated)`, first.status === 200 && covers === expected && first.body.data?.total === expected, `${first.status} covers=${covers} total=${first.body.data?.total}`);
    const events = await prisma.coverEvent.count({ where: { schoolId: w.schoolId, action: 'CREATED' } });
    check('every created request has exactly one CREATED event', events === expected, `${events}`);
    console.log(`    first reconciliation: ${firstMs} ms for ${absences} absences`);
    check('the first reconciliation (15 600 inserts, in bounded transactions of 3 000 rows) completes (time is linear in the real work)', firstMs < 90_000, `${firstMs} ms`);

    section('2. Steady state: nothing to do costs a handful of queries, not 3 per absence');
    const times: number[] = [];
    for (let i = 0; i < 3; i++) { t0 = Date.now(); const r = await get('/api/substitutions?limit=1'); times.push(Date.now() - t0); if (r.status !== 200) check('steady GET 200', false, `${r.status}`); }
    console.log(`    steady-state GETs: ${times.join(', ')} ms`);
    check('a repeat GET with nothing to reconcile is fast (< 3 s) and creates nothing', Math.max(...times) < 3_000 && (await prisma.coverRequest.count({ where: { schoolId: w.schoolId } })) === expected, times.join());

    section('3. Concurrency: 40 simultaneous GETs are coalesced, all succeed, nothing is duplicated');
    t0 = Date.now();
    const burst = await Promise.all(Array.from({ length: 40 }, () => get('/api/substitutions?limit=1')));
    const burstMs = Date.now() - t0;
    console.log(`    40 concurrent GETs: ${burstMs} ms`);
    check('all 40 answer 200 (none times out or fails waiting for the lock)', burst.every((r) => r.status === 200), burst.map((r) => r.status).join());
    check('the set of cover requests is unchanged', (await prisma.coverRequest.count({ where: { schoolId: w.schoolId } })) === expected);
    // count the reconciliations (database transactions) that 40 simultaneous callers cause
    let transactions = 0;
    const counting = new Proxy(rawPrisma, { get: (target, prop, receiver) => (prop === '$transaction' ? (...a: unknown[]) => { transactions++; return (target.$transaction as (...x: unknown[]) => unknown)(...a); } : Reflect.get(target, prop, receiver)) }) as unknown as PrismaClient;
    const results = await Promise.all(Array.from({ length: 40 }, () => syncSchool(counting, w.schoolId)));
    // a reconciliation with nothing to do is exactly 2 transactions (obsolete step + create step)
    check('40 simultaneous syncSchool calls run at most 2 reconciliations (one running + one shared follow-up)', transactions >= 2 && transactions <= 4, `${transactions} transactions`);
    check('every caller gets a result', results.length === 40 && results.every((r) => typeof r.created === 'number'));
    transactions = 0;
    await syncSchool(counting, w.schoolId);
    await syncSchool(counting, w.schoolId);
    check('sequential calls are NOT skipped: each one runs its own reconciliation (fresh state for every mutation)', transactions === 4, `${transactions} transactions`);
    // a caller arriving after a change committed must see it: publish v2 while a pass is running
    section('4. A new published version obsoletes and recreates 15 600 requests in batches, and callers always see the change');
    await prisma.timetableVersion.update({ where: { id: v1.id }, data: { status: 'ARCHIVED', archivedAt: new Date() } });
    const v2 = await mkVersion(2, 'PUBLISHED');
    await prisma.timetableEntry.createMany({ data: entriesFor(v2.id) });
    t0 = Date.now();
    const swap = await Promise.all([get('/api/substitutions?status=OPEN&limit=1'), get('/api/substitutions?status=OPEN&limit=1'), get('/api/substitutions?status=OPEN&limit=1')]);
    console.log(`    version swap, 3 concurrent callers: ${Date.now() - t0} ms`);
    const open = await prisma.coverRequest.count({ where: { schoolId: w.schoolId, status: 'OPEN', timetableVersionId: v2.id } });
    const obsolete = await prisma.coverRequest.count({ where: { schoolId: w.schoolId, status: 'OBSOLETE', timetableVersionId: v1.id } });
    check(`all ${expected} requests of the old version are OBSOLETE and ${expected} OPEN ones exist for the new version`, open === expected && obsolete === expected, `open=${open} obsolete=${obsolete}`);
    check('all three callers answered 200 and saw the new totals', swap.every((r) => r.status === 200 && r.body.data?.total === expected), swap.map((r) => `${r.status}/${r.body.data?.total}`).join());
    check('every new request that replaces an obsolete one is linked to it (supersedes)', (await prisma.coverRequest.count({ where: { schoolId: w.schoolId, timetableVersionId: v2.id, supersedesId: { not: null } } })) === expected);

    section('5. Another school is unaffected');
    const b = await get('/api/substitutions', tokB);
    check('school B reconciles independently and sees none of A\'s requests', b.status === 200 && b.body.data?.total === 0, `${b.status} ${b.body.data?.total}`);
    await resetOperationLimits();
  } finally {
    await app.close();
    for (const w of worlds) await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
