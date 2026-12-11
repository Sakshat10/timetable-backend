// Teacher workload capacity through the real API (buildApp + app.inject) on the disposable database: read, update (increase, decrease, reset), validation, the
// "never below the workload already carried" guard, assigned / available capacity, summaries, tenant isolation, and the feasibility report using the configured limit.
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-teacher-workload-api.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { randomUUID } from 'node:crypto';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { createWorld, destroyWorld, prisma, resetOperationLimits, seedYear, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const PASSWORD = 'Wkld#Test-Pass-2061';

interface Reply { status: number; body: Record<string, any>; text: string }

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const worlds: World[] = [];
  try {
    const A = await createWorld('WKLDA'); worlds.push(A);
    const B = await createWorld('WKLDB'); worlds.push(B);
    const login = async (w: World): Promise<string> => {
      const a = await prisma.admin.findUniqueOrThrow({ where: { id: w.adminId } });
      await prisma.admin.update({ where: { id: a.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
      return (await adminService.loginAdmin({ schoolId: w.schoolId, email: a.email, password: PASSWORD })).sessionToken;
    };
    const tokA = await login(A), tokB = await login(B);
    const call = async (method: string, url: string, tok: string | null, payload?: unknown): Promise<Reply> => {
      await resetOperationLimits();
      const res = await app.inject({ method: method as 'GET', url, remoteAddress: '203.0.113.130', ...(tok ? { headers: { cookie: `session_token=${tok}` } } : {}), ...(payload !== undefined ? { payload: payload as object } : {}) });
      let body: Record<string, any> = {}; try { body = JSON.parse(res.body); } catch { /* */ }
      return { status: res.statusCode, body, text: res.body };
    };

    // 5 days x 8 periods = 40 weekly slots. seedYear: 3 sections, 3 subjects (5/4/3 periods), one teacher per subject with explicit assignments in every section:
    // teacher 0 carries 3 x 5 = 15 periods, teacher 1 carries 3 x 4 = 12, teacher 2 carries 3 x 3 = 9, the spare teacher carries 0.
    const y = await seedYear(A, 'WK', { periodsPerDay: 8, sections: 3, subjects: [5, 4, 3] });
    const [t0, t1, t2] = y.teacherIds as [string, string, string];
    const wl = (t: string, yearId = y.yearId, tok = tokA) => call('GET', `/api/teachers/${t}/workload?academicYearId=${yearId}`, tok);
    const patch = (t: string, body: unknown, tok = tokA, q = '') => call('PATCH', `/api/teachers/${t}/workload${q}`, tok, body);
    const dbMax = async (t: string) => (await prisma.teacher.findUniqueOrThrow({ where: { id: t } })).maxWeeklyPeriods;
    const assignmentsFingerprint = async () => JSON.stringify((await prisma.sectionSubjectTeacher.findMany({ where: { section: { grade: { academicYearId: y.yearId } } }, orderBy: { id: 'asc' }, select: { id: true, teacherId: true, sectionId: true, subjectRequirementId: true } })));

    section('1. Read: maximum, assigned and available capacity');
    {
      const r = await wl(t0);
      const d = r.body.data;
      check('GET /api/teachers/:id/workload answers 200 with the contract fields', r.status === 200 && ['teacherId', 'name', 'isActive', 'maxWeeklyPeriods', 'configuredMaxWeeklyPeriods', 'isDefault', 'defaultMaxWeeklyPeriods', 'hardMaxWeeklyPeriods', 'academicYearId', 'weeklySlots', 'assignedPeriods', 'scheduledPeriods', 'availableCapacity'].every((k) => k in d), r.text);
      check('an unconfigured teacher: maximum 32 (the system default), isDefault, configured null', d.maxWeeklyPeriods === 32 && d.configuredMaxWeeklyPeriods === null && d.isDefault === true && d.defaultMaxWeeklyPeriods === 32 && d.hardMaxWeeklyPeriods === 32);
      check('assigned = 15 periods (3 sections x 5), available = 32 - 15 = 17, the school week has 40 slots', d.assignedPeriods === 15 && d.availableCapacity === 17 && d.weeklySlots === 40 && d.academicYearId === y.yearId, JSON.stringify(d));
      const r1 = (await wl(t1)).body.data, r2 = (await wl(t2)).body.data, sp = (await wl(y.spareTeacherId)).body.data;
      check('the other teachers: 12 assigned / 20 available, 9 / 23, and the spare teacher 0 / 32', r1.assignedPeriods === 12 && r1.availableCapacity === 20 && r2.assignedPeriods === 9 && r2.availableCapacity === 23 && sp.assignedPeriods === 0 && sp.availableCapacity === 32);
      check('scheduledPeriods is 0 while nothing is published', d.scheduledPeriods === 0);
    }

    section('2. Update: set, increase, decrease, reset');
    {
      const set = await patch(t0, { maxWeeklyPeriods: 28 });
      check('PATCH {maxWeeklyPeriods: 28}: 200, configured 28, isDefault false', set.status === 200 && set.body.data.maxWeeklyPeriods === 28 && set.body.data.configuredMaxWeeklyPeriods === 28 && set.body.data.isDefault === false && (await dbMax(t0)) === 28, set.text);
      const read = (await wl(t0)).body.data;
      check('the read now shows maximum 28, assigned 15, available 13', read.maxWeeklyPeriods === 28 && read.assignedPeriods === 15 && read.availableCapacity === 13, JSON.stringify(read));
      const withYear = await patch(t0, { maxWeeklyPeriods: 30 }, tokA, `?academicYearId=${y.yearId}`);
      check('PATCH ?academicYearId= also returns assigned and available for that year (increase to 30: 15 / 15)', withYear.status === 200 && withYear.body.data.maxWeeklyPeriods === 30 && withYear.body.data.assignedPeriods === 15 && withYear.body.data.availableCapacity === 15, withYear.text);
      const noYear = await patch(t0, { maxWeeklyPeriods: 29 });
      check('without a year only the limit is returned (assigned / available null)', noYear.body.data.maxWeeklyPeriods === 29 && noYear.body.data.assignedPeriods === null && noYear.body.data.availableCapacity === null);
      check('decreasing to 20 (still above the 15 assigned): 200', (await patch(t0, { maxWeeklyPeriods: 20 })).status === 200 && (await dbMax(t0)) === 20);
      const exact = await patch(t0, { maxWeeklyPeriods: 15 });
      check('decreasing to EXACTLY the assigned workload (15): allowed, available becomes 0', exact.status === 200 && (await wl(t0)).body.data.availableCapacity === 0);
      const below = await patch(t0, { maxWeeklyPeriods: 14 });
      check('decreasing BELOW the assigned workload (14 < 15): 409, nothing changed (still 15), the message names the year and the workload', below.status === 409 && (await dbMax(t0)) === 15 && /15 periods/.test(below.body.message ?? '') && /WK-/.test(below.body.message ?? ''), `${below.status} ${below.text}`);
      const reset = await patch(t0, { maxWeeklyPeriods: null });
      check('PATCH {maxWeeklyPeriods: null} removes the configured maximum: default 32 applies again', reset.status === 200 && reset.body.data.isDefault === true && reset.body.data.maxWeeklyPeriods === 32 && (await dbMax(t0)) === null);
      check('the default 32 is never "silently" stored: other teachers still have no configured maximum', (await dbMax(t1)) === null && (await dbMax(t2)) === null && (await dbMax(y.spareTeacherId)) === null);
      const inactive = await mkInactive();
      check('an inactive teacher\'s maximum can be configured too', (await patch(inactive, { maxWeeklyPeriods: 10 })).status === 200 && (await dbMax(inactive)) === 10);
      async function mkInactive(): Promise<string> { return (await prisma.teacher.create({ data: { schoolId: A.schoolId, name: 'Inactive T', isActive: false } })).id; }
    }

    section('3. Invalid limits are refused (400) and nothing changes');
    {
      await patch(t1, { maxWeeklyPeriods: 25 });
      const bad: Array<[string, unknown]> = [['zero', { maxWeeklyPeriods: 0 }], ['negative', { maxWeeklyPeriods: -5 }], ['above the ceiling (33)', { maxWeeklyPeriods: 33 }], ['far above (1000)', { maxWeeklyPeriods: 1000 }], ['fractional', { maxWeeklyPeriods: 12.5 }], ['a string', { maxWeeklyPeriods: '28' }], ['text', { maxWeeklyPeriods: 'abc' }], ['a boolean', { maxWeeklyPeriods: true }], ['an array', { maxWeeklyPeriods: [28] }], ['an object', { maxWeeklyPeriods: {} }], ['missing field', {}], ['an unknown extra field', { maxWeeklyPeriods: 20, schoolId: B.schoolId }]];
      for (const [name, body] of bad) {
        const r = await patch(t1, body);
        check(`${name}: 400, the stored maximum is still 25`, r.status === 400 && (await dbMax(t1)) === 25, `${r.status} ${r.text.slice(0, 160)}`);
      }
      const noBody = await call('PATCH', `/api/teachers/${t1}/workload`, tokA);
      check('no body at all: 400', noBody.status === 400, `${noBody.status}`);
      check('the 400 names the allowed range (errors.maxWeeklyPeriods)', /between 1 and 32/.test(JSON.stringify((await patch(t1, { maxWeeklyPeriods: 99 })).body.errors?.maxWeeklyPeriods ?? '')));
      check('the boundaries 1 and 32 are valid (200)', (await patch(t2, { maxWeeklyPeriods: 32 })).status === 200 && (await patch(y.spareTeacherId, { maxWeeklyPeriods: 1 })).status === 200 && (await dbMax(y.spareTeacherId)) === 1);
      await patch(y.spareTeacherId, { maxWeeklyPeriods: null }); await patch(t2, { maxWeeklyPeriods: null });
      const dbCheck = await prisma.$executeRaw`UPDATE "teachers" SET "maxWeeklyPeriods" = 0 WHERE "id" = ${t1}`.then(() => 'accepted', (e: Error) => (/check|constraint/i.test(e.message) ? 'refused' : `other: ${e.message.slice(0, 80)}`));
      check('DATABASE BACKSTOP: a direct write of 0 is refused by the CHECK constraint', dbCheck === 'refused' && (await dbMax(t1)) === 25, dbCheck);
      const dbCheck2 = await prisma.$executeRaw`UPDATE "teachers" SET "maxWeeklyPeriods" = 33 WHERE "id" = ${t1}`.then(() => 'accepted', (e: Error) => (/check|constraint/i.test(e.message) ? 'refused' : `other: ${e.message.slice(0, 80)}`));
      check('... and so is 33 (above the system ceiling)', dbCheck2 === 'refused');
    }

    section('4. The guard also protects the published timetable, and ignores closed years');
    {
      const only = (await prisma.teacher.create({ data: { schoolId: A.schoolId, name: 'Auto-allocated teacher' } })).id;
      const version = await prisma.timetableVersion.create({ data: { schoolId: A.schoolId, academicYearId: y.yearId, versionNumber: 1, status: 'PUBLISHED', solutionSource: 'CP_SAT', solverStatus: 'OPTIMAL', weightsVersion: 'V1', inputHash: 'h-wkld', inputSnapshot: {}, metrics: {}, baselineMetrics: {}, publishedAt: new Date() } });
      await prisma.timetableEntry.createMany({ data: Array.from({ length: 10 }, (_, i) => ({ versionId: version.id, sectionId: y.sectionIds[i % 3]!, subjectId: y.subjectIds[0]!, teacherId: only, subjectRequirementId: y.requirementIds[0]!, dayOfWeek: (['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'] as const)[Math.floor(i / 3)]!, periodNumber: (i % 3) + 1 })) });
      const w = (await wl(only)).body.data;
      check('a teacher with NO explicit assignment but 10 lessons in the published timetable: assigned 0, scheduled 10', w.assignedPeriods === 0 && w.scheduledPeriods === 10, JSON.stringify(w));
      const low = await patch(only, { maxWeeklyPeriods: 9 });
      check('lowering her maximum to 9 (below the 10 published lessons): 409, "the published timetable"', low.status === 409 && /published timetable/.test(low.body.message ?? '') && (await dbMax(only)) === null, `${low.status} ${low.text}`);
      check('lowering to 10 (exactly her published lessons): 200', (await patch(only, { maxWeeklyPeriods: 10 })).status === 200);
      // a COMPLETED year keeps history and never blocks
      const done = await prisma.academicYear.create({ data: { schoolId: A.schoolId, name: 'OLD', startDate: new Date('2020-01-01'), endDate: new Date('2020-12-31'), status: 'COMPLETED' } });
      const og = await prisma.grade.create({ data: { academicYearId: done.id, name: 'G', displayOrder: 1 } });
      const os = await prisma.section.create({ data: { gradeId: og.id, name: 'A', code: 'A' } });
      const subj = await prisma.subject.create({ data: { schoolId: A.schoolId, name: 'Old subject', code: 'OLD' } });
      const req = await prisma.subjectRequirement.create({ data: { gradeId: og.id, subjectId: subj.id, periodsPerWeek: 30 } });
      const hist = (await prisma.teacher.create({ data: { schoolId: A.schoolId, name: 'History teacher' } })).id;
      await prisma.sectionSubjectTeacher.create({ data: { sectionId: os.id, subjectRequirementId: req.id, teacherId: hist } });
      check('30 periods of assignments in a COMPLETED year do not block lowering the maximum to 5 (history is not workload)', (await patch(hist, { maxWeeklyPeriods: 5 })).status === 200);
      check('...and that completed year reports its own historical figures when read', (await wl(hist, done.id)).body.data.assignedPeriods === 30);
    }

    section('5. Changing a maximum changes nothing else');
    {
      const before = await assignmentsFingerprint();
      const entriesBefore = await prisma.timetableEntry.count({ where: { version: { academicYearId: y.yearId } } });
      const versionsBefore = await prisma.timetableVersion.count({ where: { academicYearId: y.yearId } });
      const runsBefore = await prisma.timetableGenerationRun.count({ where: { academicYearId: y.yearId } });
      for (const v of [31, 20, 32, null, 24]) await patch(t2, { maxWeeklyPeriods: v });
      check('after five limit changes: every explicit assignment is identical (same ids, teachers, sections, requirements)', (await assignmentsFingerprint()) === before);
      check('... no timetable lesson, version or generation run was created or removed', (await prisma.timetableEntry.count({ where: { version: { academicYearId: y.yearId } } })) === entriesBefore && (await prisma.timetableVersion.count({ where: { academicYearId: y.yearId } })) === versionsBefore && (await prisma.timetableGenerationRun.count({ where: { academicYearId: y.yearId } })) === runsBefore);
      check('... and raising a maximum assigned nothing: the spare teacher still has 0 assignments', (await prisma.sectionSubjectTeacher.count({ where: { teacherId: y.spareTeacherId } })) === 0);
      await patch(t2, { maxWeeklyPeriods: null });
    }

    section('6. Summaries of many teachers');
    {
      await patch(t0, { maxWeeklyPeriods: 28 }); await patch(t1, { maxWeeklyPeriods: 20 });
      const list = await call('GET', `/api/teacher-workloads?academicYearId=${y.yearId}`, tokA);
      const d = list.body.data;
      const byId = Object.fromEntries((d?.teachers ?? []).map((t: any) => [t.teacherId, t]));
      check('GET /api/teacher-workloads: 200, every teacher of the school with the same fields as the single read', list.status === 200 && d.teachers.length === (await prisma.teacher.count({ where: { schoolId: A.schoolId } })) && byId[t0].maxWeeklyPeriods === 28 && byId[t0].assignedPeriods === 15 && byId[t0].availableCapacity === 13 && byId[t1].maxWeeklyPeriods === 20 && byId[t1].availableCapacity === 8, list.text.slice(0, 300));
      const active = await call('GET', `/api/teacher-workloads?academicYearId=${y.yearId}&isActive=true`, tokA);
      check('?isActive=true leaves out inactive teachers', active.body.data.teachers.every((t: any) => t.isActive === true) && active.body.data.teachers.length < d.teachers.length);
      const sumMax = active.body.data.teachers.reduce((n: number, t: any) => n + Math.min(t.maxWeeklyPeriods, 40), 0);
      const sumAssigned = active.body.data.teachers.reduce((n: number, t: any) => n + t.assignedPeriods, 0);
      const sumAvail = active.body.data.teachers.reduce((n: number, t: any) => n + t.availableCapacity, 0);
      check('totals count each teacher ONCE: maximum, assigned and available are the sums of the rows', active.body.data.totals.maxWeeklyPeriods === sumMax && active.body.data.totals.assignedPeriods === sumAssigned && active.body.data.totals.availableCapacity === sumAvail && active.body.data.totals.teachers === active.body.data.teachers.length, JSON.stringify(active.body.data.totals));
      check('the identity holds per row: available = maximum - assigned (never negative)', active.body.data.teachers.every((t: any) => t.availableCapacity === Math.max(0, Math.min(t.maxWeeklyPeriods, 40) - t.assignedPeriods)));
      const page = await call('GET', `/api/teacher-workloads?academicYearId=${y.yearId}&limit=2&offset=1`, tokA);
      check('limit / offset page the list (2 rows from offset 1, stable name order)', page.body.data.teachers.length === 2 && page.body.data.teachers[0].teacherId === d.teachers[1].teacherId);
      check('limit 0 / 5001 / garbage: 400', (await call('GET', `/api/teacher-workloads?academicYearId=${y.yearId}&limit=0`, tokA)).status === 400 && (await call('GET', `/api/teacher-workloads?academicYearId=${y.yearId}&limit=5001`, tokA)).status === 400 && (await call('GET', `/api/teacher-workloads?academicYearId=${y.yearId}&isActive=maybe`, tokA)).status === 400);
      check('the academic year is required (400)', (await call('GET', '/api/teacher-workloads', tokA)).status === 400 && (await call('GET', `/api/teachers/${t0}/workload`, tokA)).status === 400);
    }

    section('7. Tenant isolation');
    {
      const yB = await seedYear(B, 'WKB', { periodsPerDay: 8, sections: 2, subjects: [4] });
      const tB = yB.teacherIds[0]!;
      check('school B cannot read school A\'s teacher (403)', (await wl(t0, yB.yearId, tokB)).status === 403);
      check('school B cannot read school A\'s year (403) even with its own teacher', (await wl(tB, y.yearId, tokB)).status === 403);
      check('school A cannot read school B\'s teacher or year (403)', (await wl(tB, y.yearId, tokA)).status === 403 && (await wl(t0, yB.yearId, tokA)).status === 403);
      const before = await dbMax(t0);
      const hijack = await patch(t0, { maxWeeklyPeriods: 5 }, tokB);
      check('school B cannot change school A\'s teacher (403) and the stored maximum is untouched', hijack.status === 403 && (await dbMax(t0)) === before, `${hijack.status}`);
      check('school A cannot change school B\'s teacher (403)', (await patch(tB, { maxWeeklyPeriods: 5 }, tokA)).status === 403 && (await dbMax(tB)) === null);
      check('PATCH with another school\'s academicYearId is refused (403) before anything is written', (await patch(t0, { maxWeeklyPeriods: 6 }, tokA, `?academicYearId=${yB.yearId}`)).status === 403 && (await dbMax(t0)) === before);
      const listB = await call('GET', `/api/teacher-workloads?academicYearId=${yB.yearId}`, tokB);
      check('school B\'s list contains only school B\'s teachers', listB.status === 200 && listB.body.data.teachers.length > 0 && listB.body.data.teachers.every((t: any) => yB.teacherIds.includes(t.teacherId) || t.teacherId === yB.spareTeacherId));
      check('school B listing school A\'s year: 403', (await call('GET', `/api/teacher-workloads?academicYearId=${y.yearId}`, tokB)).status === 403);
      check('unknown teacher / year: 404; malformed ids: 400', (await wl(randomUUID())).status === 404 && (await wl(t0, randomUUID())).status === 404 && (await call('GET', `/api/teachers/not-a-uuid/workload?academicYearId=${y.yearId}`, tokA)).status === 400 && (await patch(randomUUID(), { maxWeeklyPeriods: 5 })).status === 404);
      check('unauthenticated: 401 on all three', [await call('GET', `/api/teachers/${t0}/workload?academicYearId=${y.yearId}`, null), await call('GET', `/api/teacher-workloads?academicYearId=${y.yearId}`, null), await call('PATCH', `/api/teachers/${t0}/workload`, null, { maxWeeklyPeriods: 5 })].every((r) => r.status === 401));
    }

    section('8. Feasibility uses the configured limit');
    {
      await patch(t0, { maxWeeklyPeriods: 20 });
      const f = (await call('GET', `/api/timetable-feasibility?academicYearId=${y.yearId}`, tokA)).body.data;
      const row = f.breakdown.teachers.find((t: any) => t.id === t0);
      check('the teacher breakdown shows the configured capacity: maximum 20, assigned 15, remaining 5', row?.capacity === 20 && row.assignedPeriods === 15 && row.remainingCapacity === 5, JSON.stringify(row));
      const other = f.breakdown.teachers.find((t: any) => t.id === t2);
      check('an unconfigured teacher keeps the system default (32)', other?.capacity === 32);
      check('the report carries breakdown.subjectCapacity (an array)', Array.isArray(f.breakdown.subjectCapacity));
      await patch(t0, { maxWeeklyPeriods: null });
    }
  } finally {
    await app.close();
    for (const w of worlds) await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
