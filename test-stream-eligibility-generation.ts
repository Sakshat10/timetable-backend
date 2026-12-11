// Stream-level teacher eligibility through the REAL generation pipeline (real Python CP-SAT solver, the real runner, publishing and validation) on the disposable
// database: the solver never gives a Commerce section to a Science-only teacher (and the reverse), generation is refused when a stream has nobody eligible, a pinned
// incompatible assignment (forced into the database, bypassing the API) is rejected by readiness, generation and validation, and an unstreamed grade generates as before.
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-stream-eligibility-generation.ts   (disposable database only; stop the e2e backend first)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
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
const PASSWORD = 'StrmG#Test-Pass-2043';

interface Reply { status: number; body: Record<string, any> }

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\w*\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not a local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const world = await createWorld('STRMGEN');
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

    // ---- a year with an UNSTREAMED grade (seedYear: grade G8, 2 sections, 2 subjects, explicit teachers) PLUS a streamed Grade 11 ---------------------------------
    interface Streamed { y: SeededYear; com: string; sci: string; secCom: string[]; secSci: string[]; tAcc: string; tPhy: string; tEngCom: string; tEngSci: string; reqEngCom: string; reqEngSci: string; g11: string; engSubject: string }
    const buildYear = async (tag: string, opts: { engSci?: boolean; engCom?: boolean } = {}): Promise<Streamed> => {
      const y = await seedYear(world, tag, { sections: 2, subjects: [4, 3] });
      const g11 = (await prisma.grade.create({ data: { academicYearId: y.yearId, name: 'Grade 11', displayOrder: 11 } })).id;
      const com = (await prisma.stream.create({ data: { gradeId: g11, name: 'Commerce', code: 'COM' } })).id;
      const sci = (await prisma.stream.create({ data: { gradeId: g11, name: 'Science', code: 'SCI' } })).id;
      const mkSec = async (streamId: string, code: string) => (await prisma.section.create({ data: { gradeId: g11, streamId, name: code, code } })).id;
      const secCom = [await mkSec(com, 'C1'), await mkSec(com, 'C2')];
      const secSci = [await mkSec(sci, 'S1'), await mkSec(sci, 'S2')];
      const subj = async (code: string) => (await prisma.subject.create({ data: { schoolId: world.schoolId, name: code, code: `${code}_${tag}` } })).id;
      const [acc, phy, eng] = [await subj('ACC'), await subj('PHY'), await subj('ENG')] as [string, string, string];
      const teacher = async (name: string) => (await prisma.teacher.create({ data: { schoolId: world.schoolId, name } })).id;
      const [tAcc, tPhy, tEngCom, tEngSci] = [await teacher('Acc'), await teacher('Phy'), await teacher('EngCom'), await teacher('EngSci')] as [string, string, string, string];
      const link = async (teacherId: string, subjectId: string, streamId: string) => {
        const l = await prisma.teacherSubject.create({ data: { teacherId, subjectId, type: 'PRIMARY' } });
        const r = await call('POST', `/api/teacher-subjects/${l.id}/streams`, tok, { streamId });
        if (r.status !== 201) throw new Error(`stream eligibility setup failed: ${r.status} ${JSON.stringify(r.body)}`);
      };
      await link(tAcc, acc, com); await link(tPhy, phy, sci);
      if (opts.engCom !== false) await link(tEngCom, eng, com);
      if (opts.engSci !== false) await link(tEngSci, eng, sci);
      const req = async (streamId: string, subjectId: string, periods: number) => (await prisma.subjectRequirement.create({ data: { gradeId: g11, streamId, subjectId, periodsPerWeek: periods } })).id;
      await req(com, acc, 4); await req(sci, phy, 4);
      const reqEngCom = await req(com, eng, 3); const reqEngSci = await req(sci, eng, 3);
      return { y, com, sci, secCom, secSci, tAcc, tPhy, tEngCom, tEngSci, reqEngCom, reqEngSci, g11, engSubject: eng };
    };
    const generate = async (y: SeededYear) => {
      const r = await call('POST', '/api/timetable-generations', tok, { academicYearId: y.yearId });
      if (r.status !== 202) return { post: r, run: null as any };
      return { post: r, run: await waitTerminal(r.body.data.generationRunId, 150_000) };
    };
    const entriesOf = async (versionId: string): Promise<any[]> => (await call('GET', `/api/timetable-versions/${versionId}`, tok)).body.data.entries;

    // ===========================================================================================================
    section('1. The solver gives each stream its own eligible teachers and never crosses streams');
    const s1 = await buildYear('G1');
    const feas1 = (await call('GET', `/api/timetable-feasibility?academicYearId=${s1.y.yearId}`, tok)).body.data;
    check('feasibility: READY (every stream has an eligible teacher for every subject)', feas1.status === 'READY' && feas1.errors.length === 0, JSON.stringify(feas1.errors?.map((e: any) => e.code)));
    check('  the breakdown lists Grade 11 per STREAM (stream-level eligibility is in use), each row with its eligible teachers', feas1.breakdown.subjectGroups.filter((g: any) => g.streamId).length >= 4 && feas1.breakdown.subjectGroups.filter((g: any) => g.streamId).every((g: any) => g.eligibleTeacherCount === 1), JSON.stringify(feas1.breakdown.subjectGroups.filter((g: any) => g.streamId).map((g: any) => `${g.subjectName}/${g.streamName}:${g.eligibleTeacherCount}`)));
    const gen1 = await generate(s1.y);
    check('generation is accepted (202) and the REAL solver run SUCCEEDS', gen1.post.status === 202 && gen1.run?.status === 'SUCCEEDED', `${gen1.post.status} ${gen1.run?.status} ${gen1.run?.failureCode} ${JSON.stringify(gen1.run?.failureDiagnostics)?.slice(0, 300)}`);
    const e1 = gen1.run?.versionId ? await entriesOf(gen1.run.versionId) : [];
    const comTeachers = new Set(e1.filter((e) => s1.secCom.includes(e.sectionId)).map((e) => e.teacherId));
    const sciTeachers = new Set(e1.filter((e) => s1.secSci.includes(e.sectionId)).map((e) => e.teacherId));
    check('every lesson of the COMMERCE sections is taught by a Commerce-eligible teacher only (Acc, EngCom)', comTeachers.size > 0 && [...comTeachers].every((t) => t === s1.tAcc || t === s1.tEngCom), JSON.stringify([...comTeachers]));
    check('every lesson of the SCIENCE sections is taught by a Science-eligible teacher only (Phy, EngSci)', sciTeachers.size > 0 && [...sciTeachers].every((t) => t === s1.tPhy || t === s1.tEngSci), JSON.stringify([...sciTeachers]));
    check('the Commerce English teacher teaches NO Science lesson, and the Science English teacher NO Commerce lesson', !e1.some((e) => e.teacherId === s1.tEngCom && s1.secSci.includes(e.sectionId)) && !e1.some((e) => e.teacherId === s1.tEngSci && s1.secCom.includes(e.sectionId)));
    check('English in Commerce is EngCom and English in Science is EngSci (exact)', e1.filter((e) => e.subjectId === s1.engSubject && s1.secCom.includes(e.sectionId)).every((e) => e.teacherId === s1.tEngCom) && e1.filter((e) => e.subjectId === s1.engSubject && s1.secSci.includes(e.sectionId)).every((e) => e.teacherId === s1.tEngSci) && e1.some((e) => e.subjectId === s1.engSubject));
    check('every Grade 11 lesson is present (2 Commerce + 2 Science sections x 7 periods x 2 = 28 lessons)', e1.filter((e) => [...s1.secCom, ...s1.secSci].includes(e.sectionId)).length === 28, String(e1.length));
    const g8Entries = e1.filter((e) => s1.y.sectionIds.includes(e.sectionId));
    check('the UNSTREAMED Grade 8 still generates as before: its lessons are taught by its own explicitly assigned teachers', g8Entries.length === 2 * 7 && g8Entries.every((e) => s1.y.teacherIds.includes(e.teacherId)), String(g8Entries.length));
    const dbl = new Set<string>(); let clash = false;
    for (const e of e1) { const k = `${e.teacherId}|${e.dayOfWeek}|${e.periodNumber}`; if (dbl.has(k)) clash = true; dbl.add(k); }
    check('no teacher is double-booked', !clash);
    const val = (await call('GET', `/api/timetable-versions/${gen1.run.versionId}/validation`, tok)).body.data;
    check('the draft validates (valid, not stale)', val.valid === true && val.isStale === false, JSON.stringify(val.violations?.slice(0, 2)));
    const pub = await call('POST', `/api/timetable-versions/${gen1.run.versionId}/publish`, tok, { expectedRevision: 1, expectedPublishedVersionId: null });
    check('it publishes (200)', pub.status === 200, JSON.stringify(pub.body).slice(0, 200));

    // ===========================================================================================================
    section('2. The timetable editor cannot introduce a teacher');
    {
      const draftRun = await generate((await buildYear('G2e')).y);
      const draftEntries = draftRun.run?.versionId ? await entriesOf(draftRun.run.versionId) : [];
      const any = draftEntries[0];
      const move = await call('POST', `/api/timetable-versions/${draftRun.run?.versionId}/moves`, tok, { entryId: any?.id, to: { dayOfWeek: 'MONDAY', periodNumber: 1 }, teacherId: 'anyone', expectedRevision: 1 });
      check('a move request carrying a teacherId is rejected (400): the editor can only MOVE lessons, a teacher can never be swapped in', move.status === 400, `${move.status} ${JSON.stringify(move.body).slice(0, 200)}`);
    }

    // ===========================================================================================================
    section('3. A stream with NOBODY eligible: readiness and generation refuse, the other stream\'s teacher is never borrowed');
    const s3 = await buildYear('G3', { engSci: false });
    const feas3 = (await call('GET', `/api/timetable-feasibility?academicYearId=${s3.y.yearId}`, tok)).body.data;
    const noEl = feas3.errors.find((e: any) => e.code === 'NO_ELIGIBLE_TEACHER');
    check('feasibility: NOT_READY with NO_ELIGIBLE_TEACHER for English in SCIENCE (and only there)', feas3.status === 'NOT_READY' && feas3.errors.filter((e: any) => e.code === 'NO_ELIGIBLE_TEACHER').length === 1 && /Science/.test(noEl?.entity?.label ?? '') && /stream/.test(noEl?.message ?? '') && noEl?.details?.streamId === s3.sci, JSON.stringify(feas3.errors.map((e: any) => `${e.code}:${e.entity?.label}`)));
    const gen3 = await generate(s3.y);
    check('generation is REFUSED (the EngCom teacher is not borrowed for Science): not a SUCCEEDED run, no version created', (gen3.post.status !== 202 || gen3.run?.status === 'FAILED') && (await prisma.timetableVersion.count({ where: { academicYearId: s3.y.yearId } })) === 0, `${gen3.post.status} ${gen3.run?.status} ${gen3.run?.failureCode}`);
    // making the Commerce teacher ALSO eligible for Science (a stream row) fixes it
    const engComLink = await prisma.teacherSubject.findFirstOrThrow({ where: { teacherId: s3.tEngCom, subjectId: s3.engSubject } });
    const fix = await call('POST', `/api/teacher-subjects/${engComLink.id}/streams`, tok, { streamId: s3.sci });
    const feas3b = (await call('GET', `/api/timetable-feasibility?academicYearId=${s3.y.yearId}`, tok)).body.data;
    check('after the admin makes that teacher eligible for Science too, feasibility is READY', fix.status === 201 && feas3b.status === 'READY', `${fix.status} ${JSON.stringify(feas3b.errors?.map((e: any) => e.code))}`);
    const gen3b = await generate(s3.y);
    const e3 = gen3b.run?.versionId ? await entriesOf(gen3b.run.versionId) : [];
    check('...and generation then succeeds, with EngCom teaching English in both streams (7 + 4... within capacity)', gen3b.run?.status === 'SUCCEEDED' && e3.filter((e) => e.subjectId === s3.engSubject).every((e) => e.teacherId === s3.tEngCom), `${gen3b.run?.status} ${gen3b.run?.failureCode}`);

    // ===========================================================================================================
    section('4. A pinned INCOMPATIBLE assignment (forced past the API) is caught by readiness, generation and validation');
    const s4 = await buildYear('G4');
    // the API refuses this; a row written straight into the database stands for any path that bypassed it
    await prisma.sectionSubjectTeacher.create({ data: { sectionId: s4.secSci[0]!, subjectRequirementId: s4.reqEngSci, teacherId: s4.tEngCom } });
    const feas4 = (await call('GET', `/api/timetable-feasibility?academicYearId=${s4.y.yearId}`, tok)).body.data;
    const bad = feas4.errors.find((e: any) => e.code === 'ASSIGNED_TEACHER_NOT_ELIGIBLE');
    check('feasibility: ASSIGNED_TEACHER_NOT_ELIGIBLE, reason NOT_ELIGIBLE_FOR_STREAM, naming the Science stream', feas4.status === 'NOT_READY' && bad?.details?.reason === 'NOT_ELIGIBLE_FOR_STREAM' && bad?.details?.streamId === s4.sci, JSON.stringify(feas4.errors.map((e: any) => e.code)));
    const gen4 = await generate(s4.y);
    check('generation is REFUSED: no version, the incompatible teacher is not scheduled in Science', (gen4.post.status !== 202 || gen4.run?.status === 'FAILED') && (await prisma.timetableVersion.count({ where: { academicYearId: s4.y.yearId } })) === 0, `${gen4.post.status} ${gen4.run?.status}`);
    await prisma.sectionSubjectTeacher.deleteMany({ where: { sectionId: s4.secSci[0]! } });
    const gen4b = await generate(s4.y);
    check('once the incompatible row is removed the same year generates (SUCCEEDED)', gen4b.run?.status === 'SUCCEEDED', `${gen4b.run?.status} ${gen4b.run?.failureCode}`);
    // a configuration change after generation: the stored timetable is validated against the live configuration
    const eligRow = await prisma.teacherSubject.findFirstOrThrow({ where: { teacherId: s4.tPhy, subjectId: (await prisma.subjectRequirement.findFirstOrThrow({ where: { gradeId: s4.g11, streamId: s4.sci, subject: { code: { startsWith: 'PHY' } } } })).subjectId } });
    const stale = await call('DELETE', `/api/teacher-subjects/${eligRow.id}/streams/${s4.sci}`, tok);
    check('removing the Physics teacher\'s Science eligibility while the draft timetable uses it is allowed (no explicit assignment depends on it)', stale.status === 200, `${stale.status}`);
    const val4 = (await call('GET', `/api/timetable-versions/${gen4b.run.versionId}/validation`, tok)).body.data;
    check('the existing draft is then reported STALE (its configuration changed) and cannot be published as current', val4.isStale === true, JSON.stringify({ stale: val4.isStale, reason: val4.staleReason }));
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
