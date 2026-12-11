// Teacher workload capacity through the REAL generation pipeline (real Python CP-SAT solver, real runner, publishing) on the disposable database:
// the configured maximum reaches the solver, no teacher is ever scheduled beyond it (across grades: one shared capacity), a shortfall refuses generation and raising a maximum
// resolves it, generation never changes a limit or an explicit assignment, and changing a limit never touches a published timetable.
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-teacher-workload-generation.ts   (disposable database only; stop the e2e backend first)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { createHash } from 'node:crypto';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { GenerationRunner } from './src/modules/timetable-generation/timetable-generation.runner.js';
import { registerGenerationRunner } from './src/modules/timetable-generation/timetable-generation.runner-handle.js';
import { DEFAULT_TIME_POLICY } from './src/modules/timetable-generation/timetable-generation.time-policy.js';
import { resolveSolverClientConfig, SubprocessSolverClient } from './src/modules/timetable-generation/timetable-generation.solver-client.js';
import { captureLogger, createWorld, destroyWorld, fastConfig, prisma, rawPrisma, resetOperationLimits, seedYear, waitTerminal, type SeededYear, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const PASSWORD = 'WkldG#Test-Pass-2063';

interface Reply { status: number; body: Record<string, any> }

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\w*\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not a local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const world = await createWorld('WKLDGEN');
  const worlds: World[] = [world];
  const runners: GenerationRunner[] = [];
  const foreign = await prisma.timetableGenerationRun.count({ where: { status: { in: ['QUEUED', 'RUNNING'] }, schoolId: { not: world.schoolId } } });
  if (foreign > 0) {
    console.log(`  info: ${foreign} active generation run(s) of other schools were in the shared queue at start; they are failed here so they cannot occupy this test's runner`);
    await prisma.$executeRaw`UPDATE "timetable_generation_runs" SET "status" = 'FAILED'::"TimetableRunStatus", "failureCode" = 'NOT_READY', "finishedAt" = now() WHERE "status" IN ('QUEUED','RUNNING')`;
  }
  const call = async (method: string, url: string, tok: string, payload?: unknown): Promise<Reply> => {
    if (method !== 'GET') await resetOperationLimits();
    const res = await app.inject({ method: method as 'GET', url, headers: { cookie: `session_token=${tok}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    let body: Record<string, any> = {}; try { body = JSON.parse(res.body); } catch { /* */ }
    return { status: res.statusCode, body };
  };
  try {
    const admin = await prisma.admin.findUniqueOrThrow({ where: { id: world.adminId } });
    await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
    const tok = (await adminService.loginAdmin({ schoolId: world.schoolId, email: admin.email, password: PASSWORD })).sessionToken;
    registerGenerationRunner({ trigger: () => runner.trigger() });
    const { logger } = captureLogger();
    const runner = new GenerationRunner({ prisma: rawPrisma, solverClient: new SubprocessSolverClient(resolveSolverClientConfig({}, {})), config: fastConfig(), policy: { ...DEFAULT_TIME_POLICY, le10: 30 }, logger });
    runners.push(runner);
    runner.start();

    // Year: Grade 8 (seedYear: 3 sections, 3 subjects of 5/4/3 periods, teachers T0, T1, T2 + a spare teacher eligible for subject 0 only) plus Grade 9 (one section) where subject 0
    // needs 6 periods. NO explicit assignments for subject 0: it is allocated automatically between T0 and the spare teacher, who share ONE weekly capacity across both grades.
    interface Fixture { y: SeededYear; subject0: string; g9Section: string; g9Requirement: string }
    const build = async (tag: string): Promise<Fixture> => {
      const y = await seedYear(world, tag, { periodsPerDay: 8, sections: 3, subjects: [5, 4, 3] });
      await prisma.sectionSubjectTeacher.deleteMany({ where: { subjectRequirementId: y.requirementIds[0]! } }); // subject 0: automatic
      const g9 = await prisma.grade.create({ data: { academicYearId: y.yearId, name: 'G9', displayOrder: 2 } });
      const g9Section = (await prisma.section.create({ data: { gradeId: g9.id, name: 'A', code: 'A' } })).id;
      const g9Requirement = (await prisma.subjectRequirement.create({ data: { gradeId: g9.id, subjectId: y.subjectIds[0]!, periodsPerWeek: 6 } })).id;
      for (const link of await prisma.teacherSubject.findMany({ where: { subjectId: y.subjectIds[0]!, teacherId: { in: [y.teacherIds[0]!, y.spareTeacherId] } } })) await prisma.teacherSubjectGrade.create({ data: { teacherSubjectId: link.id, gradeId: g9.id } });
      return { y, subject0: y.subjectIds[0]!, g9Section, g9Requirement };
    };
    const setMax = (teacherId: string, maxWeeklyPeriods: number | null) => call('PATCH', `/api/teachers/${teacherId}/workload`, tok, { maxWeeklyPeriods });
    const feas = async (y: SeededYear) => (await call('GET', `/api/timetable-feasibility?academicYearId=${y.yearId}`, tok)).body.data;
    const generate = async (y: SeededYear) => {
      const r = await call('POST', '/api/timetable-generations', tok, { academicYearId: y.yearId });
      if (r.status !== 202) return { post: r, run: null as any };
      return { post: r, run: await waitTerminal(r.body.data.generationRunId, 150_000) };
    };
    const entriesOf = async (versionId: string): Promise<any[]> => (await call('GET', `/api/timetable-versions/${versionId}`, tok)).body.data.entries;
    const loadOf = (entries: any[], teacherId: string) => entries.filter((e) => e.teacherId === teacherId).length;
    const fingerprint = (entries: any[]) => createHash('sha256').update(JSON.stringify([...entries].map((e) => `${e.id}|${e.sectionId}|${e.teacherId}|${e.dayOfWeek}|${e.periodNumber}`).sort())).digest('hex');

    // ===========================================================================================================
    section('1. The configured maximum reaches the solver and is never exceeded - across grades (one shared capacity)');
    const f1 = await build('W1');
    const [T0, T1, T2, SPARE] = [f1.y.teacherIds[0]!, f1.y.teacherIds[1]!, f1.y.teacherIds[2]!, f1.y.spareTeacherId];
    // subject 0 needs 15 (Grade 8: 3 x 5) + 6 (Grade 9) = 21 periods in sections of 5, 5, 5 and 6. T0 may teach 10, the spare teacher 12: 22 in total (5+5 | 5+6 fits).
    await setMax(T0, 10); await setMax(SPARE, 12);
    const fe1 = await feas(f1.y);
    check('feasibility: READY (the two teachers\' shared capacity, 10 + 12 = 22, covers the 21 periods of subject 0 across both grades)', fe1.status === 'READY', JSON.stringify(fe1.errors?.map((e: any) => `${e.code}:${e.entity?.label}`)));
    const bio1 = fe1.breakdown.subjectCapacity.find((x: any) => x.subjectId === f1.subject0);
    check('  subjectCapacity for subject 0: 21 periods, 2 teachers, 22 available counted ONCE, shortfall 0', bio1?.unassignedPeriods === 21 && bio1.eligibleTeacherCount === 2 && bio1.eligibleRemainingCapacity === 22 && bio1.shortfall === 0, JSON.stringify(bio1));
    const g1 = await generate(f1.y);
    check('generation is accepted (202) and the real solver run SUCCEEDS', g1.post.status === 202 && g1.run?.status === 'SUCCEEDED', `${g1.post.status} ${g1.run?.status} ${g1.run?.failureCode}`);
    const e1 = g1.run?.versionId ? await entriesOf(g1.run.versionId) : [];
    check('every lesson is placed (Grade 8: 3 sections x 12 periods, Grade 9: 6 periods)', e1.length === 3 * 12 + 6, String(e1.length));
    check('T0 teaches at most 10 periods in total (Grade 8 and Grade 9 together) and the spare teacher at most 12', loadOf(e1, T0) <= 10 && loadOf(e1, SPARE) <= 12, `T0=${loadOf(e1, T0)} spare=${loadOf(e1, SPARE)}`);
    check('subject 0 (21 periods) is covered entirely by those two: 21 = T0 + spare', e1.filter((e) => e.subjectId === f1.subject0).every((e) => e.teacherId === T0 || e.teacherId === SPARE) && e1.filter((e) => e.subjectId === f1.subject0).length === 21);
    const stored = (await prisma.timetableVersion.findUniqueOrThrow({ where: { id: g1.run.versionId } })).inputSnapshot as any;
    const cap = (id: string) => stored.teachers?.find((t: any) => t.id === id)?.weeklyCapacity;
    check('the problem handed to the solver carries each teacher\'s own weeklyCapacity (T0 10, spare 12; unconfigured T1 and T2 32)', cap(T0) === 10 && cap(SPARE) === 12 && cap(T1) === 32 && cap(T2) === 32, JSON.stringify(stored.teachers));
    check('generation did NOT change any limit (T0 still 10, spare still 12, T1 still unconfigured)', (await prisma.teacher.findUniqueOrThrow({ where: { id: T0 } })).maxWeeklyPeriods === 10 && (await prisma.teacher.findUniqueOrThrow({ where: { id: SPARE } })).maxWeeklyPeriods === 12 && (await prisma.teacher.findUniqueOrThrow({ where: { id: T1 } })).maxWeeklyPeriods === null);
    const noClash = (() => { const seen = new Set<string>(); for (const e of e1) { const k = `${e.teacherId}|${e.dayOfWeek}|${e.periodNumber}`; if (seen.has(k)) return false; seen.add(k); } return true; })();
    check('no teacher is double-booked', noClash);
    const val = (await call('GET', `/api/timetable-versions/${g1.run.versionId}/validation`, tok)).body.data;
    check('the draft validates against its stored configuration (valid)', val.valid === true, JSON.stringify(val.violations?.slice(0, 2)));

    // ===========================================================================================================
    section('2. A shortfall refuses generation; raising a maximum resolves it; nothing is raised automatically');
    const f2 = await build('W2');
    const [U0, USPARE] = [f2.y.teacherIds[0]!, f2.y.spareTeacherId];
    await setMax(U0, 5); await setMax(USPARE, 5);     // 10 periods of capacity for 21 needed
    const fe2 = await feas(f2.y);
    const pooledErr = fe2.errors.find((e: any) => e.code === 'ELIGIBLE_TEACHER_CAPACITY_INSUFFICIENT');
    check('feasibility: NOT_READY with the Grade 8 group short by 5 on its own (15 needed, 10 available) ...', fe2.status === 'NOT_READY' && !!pooledErr && pooledErr.details.kind === 'GROUP' && pooledErr.details.shortfall === 5 && pooledErr.details.remainingCapacity === 10, JSON.stringify(pooledErr?.details).slice(0, 260));
    check('  ... and that error carries the SUBJECT-wide figures: 2 groups, 21 needed, 10 available (counted once), subject shortfall 11', pooledErr?.details.subjectGroups === 2 && pooledErr.details.subjectUnassignedPeriods === 21 && pooledErr.details.subjectRemainingCapacity === 10 && pooledErr.details.subjectShortfall === 11, JSON.stringify(pooledErr?.details).slice(0, 360));
    const sc2 = fe2.breakdown.subjectCapacity.find((x: any) => x.subjectId === f2.subject0);
    check('  subjectCapacity: 21 needed, 10 available, shortfall 11 (the same figure, from the per-subject view)', sc2?.unassignedPeriods === 21 && sc2.eligibleRemainingCapacity === 10 && sc2.shortfall === 11);
    const g2 = await generate(f2.y);
    check('generation is REFUSED: no timetable version is created (a limit is never overridden to make it fit)', (g2.post.status !== 202 || g2.run?.status === 'FAILED') && (await prisma.timetableVersion.count({ where: { academicYearId: f2.y.yearId } })) === 0, `${g2.post.status} ${g2.run?.status}`);
    check('the limits are still 5 and 5 after the failed attempt (nothing raised automatically)', (await prisma.teacher.findUniqueOrThrow({ where: { id: U0 } })).maxWeeklyPeriods === 5 && (await prisma.teacher.findUniqueOrThrow({ where: { id: USPARE } })).maxWeeklyPeriods === 5);
    await setMax(U0, 10); await setMax(USPARE, 12);
    const fe2b = await feas(f2.y);
    check('after the admin raises the two maxima (10 + 12 = 22): feasibility is READY without hiring anyone', fe2b.status === 'READY', JSON.stringify(fe2b.errors?.map((e: any) => e.code)));
    const g2b = await generate(f2.y);
    const e2 = g2b.run?.versionId ? await entriesOf(g2b.run.versionId) : [];
    check('generation then succeeds and still respects the (new) maxima (T0 <= 10, spare <= 12)', g2b.run?.status === 'SUCCEEDED' && loadOf(e2, U0) <= 10 && loadOf(e2, USPARE) <= 12, `${g2b.run?.status} ${g2b.run?.failureCode}`);

    // ===========================================================================================================
    section('3. Existing explicit assignments are unchanged by a limit change, and a published timetable is untouched');
    const explicitBefore = JSON.stringify(await prisma.sectionSubjectTeacher.findMany({ where: { section: { grade: { academicYearId: f1.y.yearId } } }, orderBy: { id: 'asc' }, select: { id: true, teacherId: true, sectionId: true, subjectRequirementId: true } }));
    const explicitCount = (JSON.parse(explicitBefore) as unknown[]).length;
    check('(setup) the year has explicit assignments for subjects 1 and 2 (6 rows) alongside the automatic subject 0', explicitCount === 6, String(explicitCount));
    const pub = await call('POST', `/api/timetable-versions/${g1.run.versionId}/publish`, tok, { expectedRevision: 1, expectedPublishedVersionId: null });
    check('the timetable is published (200)', pub.status === 200, JSON.stringify(pub.body).slice(0, 200));
    const publishedBefore = fingerprint(await entriesOf(g1.run.versionId));
    const versionsBefore = await prisma.timetableVersion.count({ where: { academicYearId: f1.y.yearId } });
    const entriesBefore = await prisma.timetableEntry.count({ where: { version: { academicYearId: f1.y.yearId } } });
    for (const [t, v] of [[T0, 32], [SPARE, 32], [T0, 20], [SPARE, null]] as Array<[string, number | null]>) {
      const r = await setMax(t, v);
      if (r.status !== 200) check(`limit change ${t}=${v}`, false, `${r.status} ${JSON.stringify(r.body)}`);
    }
    check('raising and lowering limits (within the workload carried): the published timetable\'s lessons are byte-identical', fingerprint(await entriesOf(g1.run.versionId)) === publishedBefore);
    check('... still PUBLISHED, no version and no lesson was created or removed', (await prisma.timetableVersion.findUniqueOrThrow({ where: { id: g1.run.versionId } })).status === 'PUBLISHED' && (await prisma.timetableVersion.count({ where: { academicYearId: f1.y.yearId } })) === versionsBefore && (await prisma.timetableEntry.count({ where: { version: { academicYearId: f1.y.yearId } } })) === entriesBefore);
    check('... and every explicit assignment is identical (same rows, same teachers)', JSON.stringify(await prisma.sectionSubjectTeacher.findMany({ where: { section: { grade: { academicYearId: f1.y.yearId } } }, orderBy: { id: 'asc' }, select: { id: true, teacherId: true, sectionId: true, subjectRequirementId: true } })) === explicitBefore);
    const below = await setMax(T0, Math.max(1, loadOf(await entriesOf(g1.run.versionId), T0) - 1));
    check('lowering T0 below the lessons she has in the PUBLISHED timetable is refused (409)', below.status === 409, `${below.status} ${JSON.stringify(below.body).slice(0, 160)}`);
  } finally {
    for (const r of runners) await r.stop(5).catch(() => undefined);
    registerGenerationRunner(null);
    await app.close();
    for (const w of worlds) await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
