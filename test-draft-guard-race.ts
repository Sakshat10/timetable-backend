// DRAFT-only guard: the status check and the write are ONE atomic unit against a concurrent activation.
// For each of the 16 configuration mutations (grade, stream, section, requirement, curriculum, assignment, eligibility) the test reproduces the exact
// interleaving that used to slip through: the request has already read the year as DRAFT, and another transaction (an activation in flight) holds the year's row.
// Deterministic (no timing luck): the activation is held open on purpose, so the request must (1) WAIT for it instead of writing, (2) be refused with 400 once
// the year is ACTIVE, and (3) leave the data exactly as it was. Before the fix every case answered 200 immediately and changed an ACTIVE year.
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-draft-guard-race.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { randomUUID } from 'node:crypto';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { createWorld, destroyWorld, prisma, resetOperationLimits, seedYear, sleep, type SeededYear, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const PASSWORD = 'Drf#Test-Pass-2033';

type Call = (method: string, url: string, payload?: unknown) => Promise<{ status: number; text: string }>;
interface Ctx { y: SeededYear; call: Call; extraGradeId: string; spareLinkId: string; }
interface Case {
  name: string;
  request: (c: Ctx) => { method: string; url: string; payload?: unknown } | Promise<{ method: string; url: string; payload?: unknown }>;
  /** what the database must still look like (true = unchanged) */
  unchanged: (c: Ctx) => Promise<boolean>;
  prepare?: (c: Ctx) => Promise<void>;
}

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const worlds: World[] = [];
  try {
    const w = await createWorld('DRAFTRACE'); worlds.push(w);
    const admin = await prisma.admin.findUniqueOrThrow({ where: { id: w.adminId } });
    await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
    const tok = (await adminService.loginAdmin({ schoolId: w.schoolId, email: admin.email, password: PASSWORD })).sessionToken;
    const call: Call = async (method, url, payload) => {
      const res = await app.inject({ method: method as 'GET', url, remoteAddress: '203.0.113.77', headers: { cookie: `session_token=${tok}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
      return { status: res.statusCode, text: res.body };
    };

    const gradeName = async (id: string) => (await prisma.grade.findUnique({ where: { id } }))?.name;
    const cases: Case[] = [
      { name: 'grade create', request: (c) => ({ method: 'POST', url: '/api/grades', payload: { academicYearId: c.y.yearId, name: 'G10', displayOrder: 3 } }), unchanged: async (c) => (await prisma.grade.count({ where: { academicYearId: c.y.yearId } })) === 2 },
      { name: 'grade update', request: (c) => ({ method: 'PATCH', url: `/api/grades/${c.y.gradeId}`, payload: { name: 'Renamed' } }), unchanged: async (c) => (await gradeName(c.y.gradeId)) === 'G8' },
      { name: 'stream create', request: (c) => ({ method: 'POST', url: '/api/streams', payload: { gradeId: c.extraGradeId, name: 'Science', code: 'SCI' } }), unchanged: async (c) => (await prisma.stream.count({ where: { gradeId: c.extraGradeId } })) === 0 },
      {
        name: 'stream update', prepare: async (c) => { await prisma.stream.create({ data: { gradeId: c.extraGradeId, name: 'Arts', code: 'ART' } }); },
        request: async (c) => ({ method: 'PATCH', url: `/api/streams/${(await prisma.stream.findFirstOrThrow({ where: { gradeId: c.extraGradeId } })).id}`, payload: { name: 'Humanities' } }),
        unchanged: async (c) => (await prisma.stream.findFirstOrThrow({ where: { gradeId: c.extraGradeId } })).name === 'Arts',
      },
      { name: 'section create', request: (c) => ({ method: 'POST', url: '/api/sections', payload: { gradeId: c.y.gradeId, name: 'New', code: 'NEW' } }), unchanged: async (c) => (await prisma.section.count({ where: { gradeId: c.y.gradeId } })) === c.y.sectionIds.length },
      { name: 'section update', request: (c) => ({ method: 'PATCH', url: `/api/sections/${c.y.sectionIds[0]}`, payload: { name: 'Renamed' } }), unchanged: async (c) => (await prisma.section.findUniqueOrThrow({ where: { id: c.y.sectionIds[0]! } })).name === 'S1' },
      {
        name: 'requirement create', prepare: async (c) => { await prisma.subject.create({ data: { schoolId: w.schoolId, name: 'Extra', code: `EX_${randomUUID().slice(0, 6)}` } }); },
        request: async (c) => ({ method: 'POST', url: '/api/subject-requirements', payload: { gradeId: c.y.gradeId, subjectId: (await prisma.subject.findFirstOrThrow({ where: { schoolId: w.schoolId, name: 'Extra', subjectRequirements: { none: {} } } })).id, periodsPerWeek: 2 } }),
        unchanged: async (c) => (await prisma.subjectRequirement.count({ where: { gradeId: c.y.gradeId } })) === c.y.requirementIds.length,
      },
      { name: 'requirement update', request: (c) => ({ method: 'PATCH', url: `/api/subject-requirements/${c.y.requirementIds[0]}`, payload: { periodsPerWeek: 9 } }), unchanged: async (c) => (await prisma.subjectRequirement.findUniqueOrThrow({ where: { id: c.y.requirementIds[0]! } })).periodsPerWeek === c.y.subjectPeriods[0] },
      {
        name: 'requirement delete', prepare: async (c) => { const s = await prisma.subject.create({ data: { schoolId: w.schoolId, name: 'Spare', code: `SP_${randomUUID().slice(0, 6)}` } }); await prisma.subjectRequirement.create({ data: { gradeId: c.y.gradeId, subjectId: s.id, periodsPerWeek: 2 } }); },
        request: async (c) => ({ method: 'DELETE', url: `/api/subject-requirements/${(await prisma.subjectRequirement.findFirstOrThrow({ where: { gradeId: c.y.gradeId, sectionSubjectTeachers: { none: {} } } })).id}` }),
        unchanged: async (c) => (await prisma.subjectRequirement.count({ where: { gradeId: c.y.gradeId } })) === c.y.requirementIds.length + 1,
      },
      {
        name: 'curriculum replace', prepare: async () => { await prisma.subject.create({ data: { schoolId: w.schoolId, name: 'Added', code: `AD_${randomUUID().slice(0, 6)}` } }); },
        request: async (c) => {
          const added = await prisma.subject.findFirstOrThrow({ where: { schoolId: w.schoolId, name: 'Added', subjectRequirements: { none: {} } } });
          const lines = c.y.subjectIds.map((subjectId, i) => ({ subjectId, periodsPerWeek: c.y.subjectPeriods[i]! }));
          return { method: 'PUT', url: `/api/curriculum/grades/${c.y.gradeId}`, payload: { requirements: [...lines, { subjectId: added.id, periodsPerWeek: 2 }] } };
        },
        unchanged: async (c) => (await prisma.subjectRequirement.count({ where: { gradeId: c.y.gradeId } })) === c.y.requirementIds.length,
      },
      { name: 'curriculum copy', request: (c) => ({ method: 'POST', url: '/api/curriculum/copy', payload: { fromGradeId: c.y.gradeId, toGradeId: c.extraGradeId } }), unchanged: async (c) => (await prisma.subjectRequirement.count({ where: { gradeId: c.extraGradeId } })) === 0 },
      {
        name: 'assignment create', prepare: async (c) => { await prisma.sectionSubjectTeacher.delete({ where: { id: c.y.assignmentIds[0]! } }); },
        request: (c) => ({ method: 'POST', url: '/api/section-subject-teachers', payload: { sectionId: c.y.sectionIds[0], subjectRequirementId: c.y.requirementIds[0], teacherId: c.y.teacherIds[0] } }),
        unchanged: async (c) => (await prisma.sectionSubjectTeacher.count({ where: { sectionId: c.y.sectionIds[0]!, subjectRequirementId: c.y.requirementIds[0]! } })) === 0,
      },
      { name: 'assignment update', request: (c) => ({ method: 'PATCH', url: `/api/section-subject-teachers/${c.y.assignmentIds[0]}`, payload: { teacherId: c.y.spareTeacherId } }), unchanged: async (c) => (await prisma.sectionSubjectTeacher.findUniqueOrThrow({ where: { id: c.y.assignmentIds[0]! } })).teacherId === c.y.teacherIds[0] },
      { name: 'assignment delete', request: (c) => ({ method: 'DELETE', url: `/api/section-subject-teachers/${c.y.assignmentIds[0]}` }), unchanged: async (c) => (await prisma.sectionSubjectTeacher.count({ where: { id: c.y.assignmentIds[0]! } })) === 1 },
      { name: 'eligibility create', request: (c) => ({ method: 'POST', url: `/api/teacher-subjects/${c.spareLinkId}/grades`, payload: { gradeId: c.extraGradeId } }), unchanged: async (c) => (await prisma.teacherSubjectGrade.count({ where: { teacherSubjectId: c.spareLinkId, gradeId: c.extraGradeId } })) === 0 },
      { name: 'eligibility delete', request: (c) => ({ method: 'DELETE', url: `/api/teacher-subjects/${c.spareLinkId}/grades/${c.y.gradeId}` }), unchanged: async (c) => (await prisma.teacherSubjectGrade.count({ where: { id: c.y.spareEligibilityId } })) === 1 },
    ];

    for (const tc of cases) {
      await resetOperationLimits();
      const y = await seedYear(w, 'DR', {});
      const extra = await prisma.grade.create({ data: { academicYearId: y.yearId, name: 'G9', displayOrder: 2 } });
      const spareLink = await prisma.teacherSubject.findFirstOrThrow({ where: { teacherId: y.spareTeacherId, subjectId: y.subjectIds[0]! } });
      const c: Ctx = { y, call, extraGradeId: extra.id, spareLinkId: spareLink.id };
      if (tc.prepare) await tc.prepare(c);
      const req = await tc.request(c);

      // an activation in flight: it holds the year's row (FOR UPDATE) and will commit ACTIVE
      let release!: () => void;
      const released = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const gotLock = new Promise<void>((r) => { locked = r; });
      const activation = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "academic_years" WHERE "id" = ${y.yearId} FOR UPDATE`;
        locked();
        await released;
        await tx.academicYear.update({ where: { id: y.yearId }, data: { status: 'ACTIVE' } });
      }, { timeout: 30_000 });
      await gotLock;

      let done = false;
      const pending = call(req.method, req.url, req.payload).then((r) => { done = true; return r; });
      await sleep(900);
      const waited = !done;
      release();
      await activation;
      const result = await pending;
      const status = (await prisma.academicYear.findUniqueOrThrow({ where: { id: y.yearId } })).status;
      check(`${tc.name}: the request WAITS for the activation in flight instead of writing`, waited, `answered ${result.status} before the activation committed`);
      check(`${tc.name}: once the year is ACTIVE it is refused with 400`, status === 'ACTIVE' && result.status === 400, `${result.status} ${result.text.slice(0, 160)}`);
      check(`${tc.name}: the data is exactly as it was`, await tc.unchanged(c));
    }

    // Control: the same requests still work in a DRAFT year (the lock must not break normal use), and writers in one DRAFT year do not block each other.
    await resetOperationLimits();
    const y = await seedYear(w, 'DRC', {});
    const g = await call('POST', '/api/grades', { academicYearId: y.yearId, name: 'G9', displayOrder: 2 });
    check('control: creating a grade in a DRAFT year still works (201)', g.status === 201, `${g.status} ${g.text}`);
    const sec = await call('POST', '/api/sections', { gradeId: y.gradeId, name: 'Extra', code: 'EXT' });
    check('control: creating a section in a DRAFT year still works (201)', sec.status === 201, `${sec.status} ${sec.text}`);
    const both = await Promise.all([1, 2, 3, 4].map((i) => call('POST', '/api/sections', { gradeId: y.gradeId, name: `P${i}`, code: `P${i}` })));
    check('control: 4 concurrent section creates in one DRAFT year all succeed (share locks do not block each other)', both.every((r) => r.status === 201), both.map((r) => r.status).join());
    const upd = await call('PATCH', `/api/section-subject-teachers/${y.assignmentIds[0]}`, { teacherId: y.spareTeacherId });
    check('control: reassigning a teacher in a DRAFT year still works (200)', upd.status === 200, `${upd.status} ${upd.text}`);
  } finally {
    await app.close();
    for (const w of worlds) await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
