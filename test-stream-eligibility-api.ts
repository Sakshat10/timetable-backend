// Stream-level teacher eligibility through the real API (buildApp + app.inject) on the disposable database: CRUD, validation, school isolation, the redundancy
// and precedence rules, the dependents guards, and the eligibility RULES enforced on manually submitted assignments (a Commerce-only teacher can never be assigned to
// a Science section). Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-stream-eligibility-api.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { randomUUID } from 'node:crypto';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { createWorld, destroyWorld, prisma, resetOperationLimits, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const PASSWORD = 'Strm#Test-Pass-2041';

interface Reply { status: number; body: Record<string, any>; text: string }

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const worlds: World[] = [];
  try {
    const A = await createWorld('STRMA'); worlds.push(A);
    const B = await createWorld('STRMB'); worlds.push(B);
    const login = async (w: World): Promise<string> => {
      const a = await prisma.admin.findUniqueOrThrow({ where: { id: w.adminId } });
      await prisma.admin.update({ where: { id: a.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
      return (await adminService.loginAdmin({ schoolId: w.schoolId, email: a.email, password: PASSWORD })).sessionToken;
    };
    const tokA = await login(A), tokB = await login(B);
    const call = async (method: string, url: string, tok: string | null, payload?: unknown): Promise<Reply> => {
      await resetOperationLimits();
      const res = await app.inject({ method: method as 'GET', url, remoteAddress: '203.0.113.120', ...(tok ? { headers: { cookie: `session_token=${tok}` } } : {}), ...(payload !== undefined ? { payload: payload as object } : {}) });
      let body: Record<string, any> = {}; try { body = JSON.parse(res.body); } catch { /* */ }
      return { status: res.statusCode, body, text: res.body };
    };
    const S = '/api/teacher-subjects';

    // ---- fixture -------------------------------------------------------------------------------------------------------------------------------
    const mkYear = (w: World, name: string, status: 'DRAFT' | 'ACTIVE' = 'DRAFT', y = '2031') => prisma.academicYear.create({ data: { schoolId: w.schoolId, name: `${name}-${randomUUID().slice(0, 4)}`, startDate: new Date(`${y}-01-01`), endDate: new Date(`${y}-12-31`), status } });
    const year = await mkYear(A, 'Y');
    const g6 = await prisma.grade.create({ data: { academicYearId: year.id, name: 'Grade 6', displayOrder: 6 } });
    const g11 = await prisma.grade.create({ data: { academicYearId: year.id, name: 'Grade 11', displayOrder: 11 } });
    const com = await prisma.stream.create({ data: { gradeId: g11.id, name: 'Commerce', code: 'COM' } });
    const sci = await prisma.stream.create({ data: { gradeId: g11.id, name: 'Science', code: 'SCI' } });
    const sec6 = await prisma.section.create({ data: { gradeId: g6.id, name: 'A', code: 'A' } });
    const secCom = await prisma.section.create({ data: { gradeId: g11.id, streamId: com.id, name: 'C1', code: 'C1' } });
    const secSci = await prisma.section.create({ data: { gradeId: g11.id, streamId: sci.id, name: 'S1', code: 'S1' } });
    const math = await prisma.subject.create({ data: { schoolId: A.schoolId, name: 'Mathematics', code: 'MATH' } });
    const req6 = await prisma.subjectRequirement.create({ data: { gradeId: g6.id, subjectId: math.id, periodsPerWeek: 4 } });
    const reqCom = await prisma.subjectRequirement.create({ data: { gradeId: g11.id, streamId: com.id, subjectId: math.id, periodsPerWeek: 4 } });
    const reqSci = await prisma.subjectRequirement.create({ data: { gradeId: g11.id, streamId: sci.id, subjectId: math.id, periodsPerWeek: 4 } });
    const mkLink = async (name: string, gradeScope: 'SELECTED_GRADES' | 'ALL_GRADES' = 'SELECTED_GRADES') => {
      const t = await prisma.teacher.create({ data: { schoolId: A.schoolId, name } });
      const l = await prisma.teacherSubject.create({ data: { teacherId: t.id, subjectId: math.id, type: 'PRIMARY', gradeScope } });
      return { teacherId: t.id, id: l.id };
    };
    const assign = (sectionId: string, requirementId: string, teacherId: string) => call('POST', '/api/section-subject-teachers', tokA, { sectionId, subjectRequirementId: requirementId, teacherId });
    const streamRows = (id: string) => prisma.teacherSubjectStream.findMany({ where: { teacherSubjectId: id }, select: { streamId: true } }).then((r) => r.map((x) => x.streamId).sort());

    // other school's data
    const yearB = await mkYear(B, 'YB');
    const gB = await prisma.grade.create({ data: { academicYearId: yearB.id, name: 'Grade 11', displayOrder: 11 } });
    const streamB = await prisma.stream.create({ data: { gradeId: gB.id, name: 'Commerce', code: 'COM' } });
    const subjB = await prisma.subject.create({ data: { schoolId: B.schoolId, name: 'Maths', code: 'MATH' } });
    const teacherB = await prisma.teacher.create({ data: { schoolId: B.schoolId, name: 'B teacher' } });
    const linkB = await prisma.teacherSubject.create({ data: { teacherId: teacherB.id, subjectId: subjB.id, type: 'PRIMARY' } });

    section('1. Create, read, delete');
    {
      const t = await mkLink('T-crud');
      const created = await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id });
      check('POST /teacher-subjects/:id/streams adds a stream: 201', created.status === 201, `${created.status} ${created.text}`);
      const d = created.body.data;
      check('  ...the response identifies the stream AND its grade (name, code, grade name, year)', d?.teacherSubjectId === t.id && d.streamId === com.id && d.stream?.name === 'Commerce' && d.stream?.code === 'COM' && d.stream?.gradeId === g11.id && d.stream?.grade?.name === 'Grade 11' && d.stream?.grade?.academicYearId === year.id, created.text);
      check('  ...one row in teacher_subject_streams, and NO grade row was created', (await streamRows(t.id)).join() === com.id && (await prisma.teacherSubjectGrade.count({ where: { teacherSubjectId: t.id } })) === 0);
      const list = await call('GET', `${S}/${t.id}/streams`, tokA);
      check('GET /teacher-subjects/:id/streams lists it', list.status === 200 && list.body.data.length === 1 && list.body.data[0].stream.name === 'Commerce');
      await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: sci.id });
      const both = await call('GET', `${S}/${t.id}/streams`, tokA);
      check('a teacher may be eligible for several streams (Commerce and Science)', both.body.data.length === 2);
      const del = await call('DELETE', `${S}/${t.id}/streams/${sci.id}`, tokA);
      check('DELETE /teacher-subjects/:id/streams/:streamId removes one: 200', del.status === 200 && (await streamRows(t.id)).join() === com.id, `${del.status}`);
      const delAgain = await call('DELETE', `${S}/${t.id}/streams/${sci.id}`, tokA);
      check('deleting it again: 404', delAgain.status === 404, `${delAgain.status}`);
      const empty = await mkLink('T-empty');
      const none = await call('GET', `${S}/${empty.id}/streams`, tokA);
      check('no stream eligibility: an empty list (200)', none.status === 200 && none.body.data.length === 0);
    }

    section('2. The three cases are distinguishable: whole grade, specific stream, none');
    {
      const t = await mkLink('T-combined');
      await call('POST', `${S}/${t.id}/grades`, tokA, { gradeId: g6.id });                     // whole Grade 6
      await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id });                  // Commerce only in Grade 11
      const c = await call('GET', `${S}/${t.id}/eligibility`, tokA);
      const dd = c.body.data;
      check('GET /teacher-subjects/:id/eligibility: gradeScope, wholeGrades and streams in one answer', c.status === 200 && dd.gradeScope === 'SELECTED_GRADES' && dd.wholeGrades.length === 1 && dd.wholeGrades[0].gradeId === g6.id && dd.streams.length === 1 && dd.streams[0].streamId === com.id && dd.streams[0].gradeName === 'Grade 11', c.text);
      const none = await mkLink('T-none');
      const n = await call('GET', `${S}/${none.id}/eligibility`, tokA);
      check('no eligibility at all: both lists empty', n.body.data.wholeGrades.length === 0 && n.body.data.streams.length === 0);
      const all = await mkLink('T-all', 'ALL_GRADES');
      const a = await call('GET', `${S}/${all.id}/eligibility`, tokA);
      check('ALL_GRADES is reported as gradeScope', a.body.data.gradeScope === 'ALL_GRADES');
      const listed = await call('GET', `/api/teachers/${t.teacherId}/subjects`, tokA);
      const item = listed.body.data.find((x: any) => x.id === t.id);
      check('GET /teachers/:id/subjects (existing endpoint) is backward compatible AND now carries streamEligibility', listed.status === 200 && item.gradeScope === 'SELECTED_GRADES' && item.subject.code === 'MATH' && item.streamEligibility?.length === 1 && item.streamEligibility[0].streamName === 'Commerce' && item.streamEligibility[0].gradeName === 'Grade 11', listed.text.slice(0, 300));
      const grades = await call('GET', `${S}/${t.id}/grades`, tokA);
      check('GET /teacher-subjects/:id/grades (existing) is unchanged: only the whole-grade row', grades.status === 200 && grades.body.data.length === 1 && grades.body.data[0].gradeId === g6.id);
    }

    section('3. Validation and school isolation');
    {
      const t = await mkLink('T-val');
      check('malformed streamId: 400', (await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: 'nope' })).status === 400);
      check('missing streamId: 400', (await call('POST', `${S}/${t.id}/streams`, tokA, {})).status === 400);
      check('a stream that does not exist: 404', (await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: randomUUID() })).status === 404);
      check('a teacher-subject that does not exist: 404', (await call('POST', `${S}/${randomUUID()}/streams`, tokA, { streamId: com.id })).status === 404);
      check('malformed teacher-subject id: 400', (await call('GET', `${S}/not-a-uuid/streams`, tokA)).status === 400);
      const foreign = await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: streamB.id });
      check('a stream of ANOTHER school: 403, nothing created', foreign.status === 403 && (await streamRows(t.id)).length === 0, `${foreign.status}`);
      const asB = await call('POST', `${S}/${t.id}/streams`, tokB, { streamId: streamB.id });
      check('the other school\'s admin cannot use school A\'s teacher-subject: 403', asB.status === 403, `${asB.status}`);
      await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id });
      check('the other school\'s admin cannot READ it (403)', (await call('GET', `${S}/${t.id}/streams`, tokB)).status === 403 && (await call('GET', `${S}/${t.id}/eligibility`, tokB)).status === 403);
      check('...cannot DELETE it (403, row still there)', (await call('DELETE', `${S}/${t.id}/streams/${com.id}`, tokB)).status === 403 && (await streamRows(t.id)).length === 1);
      check('...cannot REPLACE it (403, row still there)', (await call('PUT', `${S}/${t.id}/streams`, tokB, { academicYearId: yearB.id, streamIds: [] })).status === 403 && (await streamRows(t.id)).length === 1);
      check('school A\'s admin cannot touch school B\'s teacher-subject (403)', (await call('POST', `${S}/${linkB.id}/streams`, tokA, { streamId: com.id })).status === 403);
      check('unauthenticated: 401 on all four', [await call('GET', `${S}/${t.id}/streams`, null), await call('POST', `${S}/${t.id}/streams`, null, { streamId: com.id }), await call('PUT', `${S}/${t.id}/streams`, null, { academicYearId: year.id, streamIds: [] }), await call('DELETE', `${S}/${t.id}/streams/${com.id}`, null)].every((r) => r.status === 401));
      const dup = await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id });
      check('the same stream twice: 409, still one row', dup.status === 409 && (await streamRows(t.id)).length === 1, `${dup.status} ${dup.text}`);
      const parallel = await Promise.all([1, 2, 3, 4].map(() => call('POST', `${S}/${t.id}/streams`, tokA, { streamId: sci.id })));
      check('4 simultaneous adds of one stream: exactly one 201, the rest 409, never a 500', parallel.filter((r) => r.status === 201).length === 1 && parallel.every((r) => r.status === 201 || r.status === 409), parallel.map((r) => r.status).join());
      // the year must be DRAFT
      const active = await mkYear(A, 'ACT', 'ACTIVE', '2032');
      const gAct = await prisma.grade.create({ data: { academicYearId: active.id, name: 'Grade 11', displayOrder: 11 } });
      const stAct = await prisma.stream.create({ data: { gradeId: gAct.id, name: 'Commerce', code: 'COM' } });
      const inActive = await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: stAct.id });
      check('a stream of an ACTIVE (non-DRAFT) academic year: 400', inActive.status === 400 && /DRAFT/.test(inActive.body.message ?? ''), `${inActive.status} ${inActive.text}`);
      check('...and its existing eligibility cannot be removed either (400)', (await prisma.teacherSubjectStream.create({ data: { teacherSubjectId: t.id, streamId: stAct.id } }), (await call('DELETE', `${S}/${t.id}/streams/${stAct.id}`, tokA)).status === 400));
      // reading still works in any status
      check('reading stream eligibility of an ACTIVE year works (200)', (await call('GET', `${S}/${t.id}/streams`, tokA)).status === 200);
    }

    section('4. Redundancy and precedence: a whole-grade eligibility wins over stream rows');
    {
      const t = await mkLink('T-prec');
      await call('POST', `${S}/${t.id}/grades`, tokA, { gradeId: g11.id });
      const redundant = await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id });
      check('a stream of a grade that is already eligible as a whole: 409 (redundant), nothing created', redundant.status === 409 && /whole grade/.test(redundant.body.message ?? '') && (await streamRows(t.id)).length === 0, `${redundant.status} ${redundant.text}`);
      const put = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [sci.id] });
      check('...also when sent through PUT: 409', put.status === 409, `${put.status}`);

      const t2 = await mkLink('T-absorb');
      await call('POST', `${S}/${t2.id}/streams`, tokA, { streamId: com.id });
      await call('POST', `${S}/${t2.id}/streams`, tokA, { streamId: sci.id });
      const grade = await call('POST', `${S}/${t2.id}/grades`, tokA, { gradeId: g11.id });
      check('adding the whole-grade eligibility afterwards: 201 and the now-redundant stream rows of that grade are removed (precedence)', grade.status === 201 && (await streamRows(t2.id)).length === 0 && (await prisma.teacherSubjectGrade.count({ where: { teacherSubjectId: t2.id, gradeId: g11.id } })) === 1, `${grade.status} ${grade.text}`);

      const t3 = await mkLink('T-absorb-other-grade');
      const otherStream = await prisma.stream.create({ data: { gradeId: g6.id, name: 'Odd', code: 'ODD' } });
      await call('POST', `${S}/${t3.id}/streams`, tokA, { streamId: otherStream.id });
      await call('POST', `${S}/${t3.id}/grades`, tokA, { gradeId: g11.id });
      check('only the streams of THAT grade are removed; another grade\'s stream eligibility stays', (await streamRows(t3.id)).join() === otherStream.id);
      await prisma.stream.delete({ where: { id: otherStream.id } });

      const all = await mkLink('T-all2', 'ALL_GRADES');
      const underAll = await call('POST', `${S}/${all.id}/streams`, tokA, { streamId: com.id });
      check('a stream for a link with gradeScope ALL_GRADES: 409 (redundant)', underAll.status === 409 && /every grade/.test(underAll.body.message ?? ''), `${underAll.status} ${underAll.text}`);

      const legacy = await mkLink('T-legacy');
      await call('POST', `${S}/${legacy.id}/grades`, tokA, { gradeId: g6.id });
      check('existing grade-level data is untouched by all of this (the Grade 6 row is still there)', (await prisma.teacherSubjectGrade.count({ where: { teacherSubjectId: legacy.id, gradeId: g6.id } })) === 1);
      // deleting the grade row of a link that also has stream rows in OTHER grades keeps those
    }

    section('5. PUT replaces the stream eligibility of one academic year, atomically');
    {
      const t = await mkLink('T-put');
      const first = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [com.id, sci.id] });
      check('PUT [Commerce, Science]: 200 with both', first.status === 200 && first.body.data.length === 2 && (await streamRows(t.id)).length === 2, `${first.status} ${first.text}`);
      const before = (await prisma.teacherSubjectStream.findMany({ where: { teacherSubjectId: t.id, streamId: sci.id } }))[0]!.id;
      const second = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [sci.id] });
      check('PUT [Science]: Commerce removed, Science KEPT (same row id: no churn)', second.status === 200 && (await streamRows(t.id)).join() === sci.id && (await prisma.teacherSubjectStream.findMany({ where: { teacherSubjectId: t.id, streamId: sci.id } }))[0]!.id === before);
      const cleared = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [] });
      check('PUT []: removes them all (200, empty list)', cleared.status === 200 && cleared.body.data.length === 0 && (await streamRows(t.id)).length === 0);
      const dups = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [com.id, com.id] });
      check('a stream listed twice: 400, nothing changed', dups.status === 400 && (await streamRows(t.id)).length === 0, `${dups.status} ${dups.text}`);
      await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [com.id] });
      const mixedBad = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [sci.id, randomUUID()] });
      check('one invalid stream in the list: 404 and NOTHING changes (atomic: Commerce still there, Science not added)', mixedBad.status === 404 && (await streamRows(t.id)).join() === com.id, `${mixedBad.status}`);
      const foreign = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [sci.id, streamB.id] });
      check('a foreign school\'s stream in the list: 403, nothing changed', foreign.status === 403 && (await streamRows(t.id)).join() === com.id);
      const otherYear = await mkYear(A, 'OTHER', 'DRAFT', '2033');
      const gOther = await prisma.grade.create({ data: { academicYearId: otherYear.id, name: 'Grade 11', displayOrder: 11 } });
      const stOther = await prisma.stream.create({ data: { gradeId: gOther.id, name: 'Commerce', code: 'COM' } });
      const crossYear = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [stOther.id] });
      check('a stream of a DIFFERENT academic year than the one given: 400, nothing changed', crossYear.status === 400 && (await streamRows(t.id)).join() === com.id, `${crossYear.status} ${crossYear.text}`);
      await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: otherYear.id, streamIds: [stOther.id] });
      const replaceFirst = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [] });
      check('replacing one year never touches another year\'s eligibility (the other year\'s row survives)', replaceFirst.status === 200 && (await streamRows(t.id)).join() === stOther.id);
      check('academicYearId is required (400)', (await call('PUT', `${S}/${t.id}/streams`, tokA, { streamIds: [] })).status === 400);
      check('a year that does not exist: 404; another school\'s year: 403', (await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: randomUUID(), streamIds: [] })).status === 404 && (await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: yearB.id, streamIds: [] })).status === 403);
      const activeYear = await mkYear(A, 'ACT2', 'ACTIVE', '2034');
      check('a non-DRAFT year: 400', (await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: activeYear.id, streamIds: [] })).status === 400);
    }

    section('6. THE RULES: manually submitted assignments are checked against the section\'s stream');
    {
      const whole = await mkLink('T-whole'); await call('POST', `${S}/${whole.id}/grades`, tokA, { gradeId: g11.id });
      const commerce = await mkLink('T-commerce'); await call('POST', `${S}/${commerce.id}/streams`, tokA, { streamId: com.id });
      const science = await mkLink('T-science'); await call('POST', `${S}/${science.id}/streams`, tokA, { streamId: sci.id });
      const both = await mkLink('T-both'); await call('PUT', `${S}/${both.id}/streams`, tokA, { academicYearId: year.id, streamIds: [com.id, sci.id] });
      const mixed = await mkLink('T-mixed'); await call('POST', `${S}/${mixed.id}/grades`, tokA, { gradeId: g6.id }); await call('POST', `${S}/${mixed.id}/streams`, tokA, { streamId: com.id });

      const wholeCom = await assign(secCom.id, reqCom.id, whole.teacherId);
      check('whole-grade eligibility: assignable to a COMMERCE section (201)', wholeCom.status === 201, `${wholeCom.status} ${wholeCom.text}`);
      check('whole-grade eligibility: assignable to a SCIENCE section (201)', (await assign(secSci.id, reqSci.id, whole.teacherId)).status === 201);
      await prisma.sectionSubjectTeacher.deleteMany({ where: { teacherId: whole.teacherId } });

      const comToCom = await assign(secCom.id, reqCom.id, commerce.teacherId);
      check('Commerce-only teacher -> Commerce section: 201', comToCom.status === 201, `${comToCom.status} ${comToCom.text}`);
      const comToSci = await assign(secSci.id, reqSci.id, commerce.teacherId);
      check('Commerce-only teacher -> SCIENCE section: REJECTED (400) with a stream message, nothing created', comToSci.status === 400 && /stream/.test(comToSci.body.message ?? '') && (await prisma.sectionSubjectTeacher.count({ where: { sectionId: secSci.id } })) === 0, `${comToSci.status} ${comToSci.text}`);
      const sciToSci = await assign(secSci.id, reqSci.id, science.teacherId);
      check('Science-only teacher -> Science section: 201', sciToSci.status === 201, `${sciToSci.status} ${sciToSci.text}`);
      await prisma.sectionSubjectTeacher.deleteMany({ where: { sectionId: secSci.id } });
      const sciToCom = await assign(secCom.id, reqCom.id, science.teacherId);
      check('Science-only teacher -> COMMERCE section: REJECTED (400)', sciToCom.status === 400 && (await prisma.sectionSubjectTeacher.count({ where: { teacherId: science.teacherId } })) === 0, `${sciToCom.status}`);
      await prisma.sectionSubjectTeacher.deleteMany({ where: { sectionId: secCom.id } });

      check('a teacher with BOTH streams selected: assignable to Commerce and to Science', (await assign(secCom.id, reqCom.id, both.teacherId)).status === 201 && (await assign(secSci.id, reqSci.id, both.teacherId)).status === 201);
      await prisma.sectionSubjectTeacher.deleteMany({ where: { teacherId: both.teacherId } });

      check('mixed (Grade 6 whole + Commerce stream): Grade 6 section ok', (await assign(sec6.id, req6.id, mixed.teacherId)).status === 201);
      check('mixed: Commerce ok', (await assign(secCom.id, reqCom.id, mixed.teacherId)).status === 201);
      check('mixed: SCIENCE rejected', (await assign(secSci.id, reqSci.id, mixed.teacherId)).status === 400);
      await prisma.sectionSubjectTeacher.deleteMany({ where: { teacherId: mixed.teacherId } });

      const g6only = await mkLink('T-g6only'); await call('POST', `${S}/${g6only.id}/grades`, tokA, { gradeId: g6.id });
      check('existing behaviour: a Grade 6 grade row works for the unstreamed section (201) and does NOT cover Grade 11 (400, "grade" wording)', (await assign(sec6.id, req6.id, g6only.teacherId)).status === 201 && (await (async () => { const r = await assign(secCom.id, reqCom.id, g6only.teacherId); return r.status === 400 && /grade/.test(r.body.message ?? '') && !/stream/.test(r.body.message ?? ''); })()));
      await prisma.sectionSubjectTeacher.deleteMany({ where: { teacherId: g6only.teacherId } });

      // PATCH (changing the teacher of an existing assignment) is checked the same way
      await assign(secCom.id, reqCom.id, commerce.teacherId);
      const sa = await prisma.sectionSubjectTeacher.findFirstOrThrow({ where: { sectionId: secCom.id } });
      const toScience = await call('PATCH', `/api/section-subject-teachers/${sa.id}`, tokA, { teacherId: science.teacherId });
      check('PATCH: replacing the Commerce teacher by a Science-only teacher: REJECTED (400), assignment unchanged', toScience.status === 400 && (await prisma.sectionSubjectTeacher.findUniqueOrThrow({ where: { id: sa.id } })).teacherId === commerce.teacherId, `${toScience.status}`);
      const toWhole = await call('PATCH', `/api/section-subject-teachers/${sa.id}`, tokA, { teacherId: whole.teacherId });
      check('PATCH: replacing by a whole-grade teacher: 200', toWhole.status === 200, `${toWhole.status}`);
      await prisma.sectionSubjectTeacher.deleteMany({ where: { sectionId: secCom.id } });
    }

    section('7. Removing eligibility that assignments depend on is refused');
    {
      const t = await mkLink('T-dep');
      await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id });
      await assign(secCom.id, reqCom.id, t.teacherId);
      const del = await call('DELETE', `${S}/${t.id}/streams/${com.id}`, tokA);
      check('DELETE a stream eligibility with an assignment in that stream: 409, row kept', del.status === 409 && (await streamRows(t.id)).join() === com.id, `${del.status} ${del.text}`);
      const put = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [sci.id] });
      check('PUT that would drop it: 409, NOTHING changed (Science not added either)', put.status === 409 && (await streamRows(t.id)).join() === com.id, `${put.status}`);
      const keep = await call('PUT', `${S}/${t.id}/streams`, tokA, { academicYearId: year.id, streamIds: [com.id, sci.id] });
      check('PUT that keeps it and adds Science: 200', keep.status === 200 && (await streamRows(t.id)).length === 2);
      const delSci = await call('DELETE', `${S}/${t.id}/streams/${sci.id}`, tokA);
      check('removing the stream WITHOUT assignments is fine (200)', delSci.status === 200);
      const gscope = await call('PATCH', `${S}/${t.id}`, tokA, { gradeScope: 'ALL_GRADES' });
      check('widening to ALL_GRADES: 200', gscope.status === 200, `${gscope.status} ${gscope.text}`);
      const back = await call('PATCH', `${S}/${t.id}`, tokA, { gradeScope: 'SELECTED_GRADES' });
      check('narrowing back to SELECTED_GRADES is allowed: the Commerce stream row still covers the Commerce assignment', back.status === 200, `${back.status} ${back.text}`);
      // an assignment the stream row does NOT cover blocks narrowing
      await call('PATCH', `${S}/${t.id}`, tokA, { gradeScope: 'ALL_GRADES' });
      await assign(secSci.id, reqSci.id, t.teacherId);
      const blocked = await call('PATCH', `${S}/${t.id}`, tokA, { gradeScope: 'SELECTED_GRADES' });
      check('narrowing is REFUSED (409) while an assignment in a stream without eligibility depends on ALL_GRADES (Science)', blocked.status === 409 && /Grade 11/.test(blocked.body.message ?? ''), `${blocked.status} ${blocked.text}`);
      await prisma.sectionSubjectTeacher.deleteMany({ where: { teacherId: t.teacherId } });

      // a grade eligibility can be removed while the stream row keeps covering ITS stream; the other stream's assignment blocks it
      const t2 = await mkLink('T-dep2');
      await call('POST', `${S}/${t2.id}/grades`, tokA, { gradeId: g11.id });
      await assign(secSci.id, reqSci.id, t2.teacherId);
      const delGrade = await call('DELETE', `${S}/${t2.id}/grades/${g11.id}`, tokA);
      check('DELETE grade eligibility with an assignment in the grade: 409 (unchanged rule)', delGrade.status === 409, `${delGrade.status}`);
      await prisma.sectionSubjectTeacher.deleteMany({ where: { teacherId: t2.teacherId } });
      const delGrade2 = await call('DELETE', `${S}/${t2.id}/grades/${g11.id}`, tokA);
      check('DELETE grade eligibility without assignments: 200', delGrade2.status === 200);
    }

    section('8. Cascades and deletions');
    {
      const t = await mkLink('T-cascade');
      await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id });
      const delStream = await call('DELETE', `/api/streams/${com.id}`, tokA);
      check('deleting a stream that has teacher stream eligibility entries is refused (not silently cascaded): 409 naming them', delStream.status === 409 && /teacher stream eligibility/.test(delStream.body.message ?? ''), `${delStream.status} ${delStream.text}`);
      const solo = await prisma.stream.create({ data: { gradeId: g6.id, name: 'Solo', code: 'SOLO' } });
      const tSolo = await mkLink('T-solo');
      await call('POST', `${S}/${tSolo.id}/streams`, tokA, { streamId: solo.id });
      await prisma.teacherSubjectStream.deleteMany({ where: { streamId: solo.id } });
      check('after removing the entries the stream can be deleted (200)', (await call('DELETE', `/api/streams/${solo.id}`, tokA)).status === 200);
      const gone = await mkLink('T-gone');
      await call('POST', `${S}/${gone.id}/streams`, tokA, { streamId: sci.id });
      const delLink = await call('DELETE', `${S}/${gone.id}`, tokA);
      check('deleting the teacher-subject link removes its stream rows (cascade)', delLink.status === 200 && (await prisma.teacherSubjectStream.count({ where: { teacherSubjectId: gone.id } })) === 0, `${delLink.status}`);
    }

    section('9. Concurrency: no deadlock, no 500, and the invariants hold');
    {
      let bothKinds = 0, errors5xx = 0;
      for (let round = 0; round < 8; round++) {
        const t = await mkLink(`T-race-${round}`);
        const [r1, r2] = await Promise.all([call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id }), call('POST', `${S}/${t.id}/grades`, tokA, { gradeId: g11.id })]);
        if (r1.status >= 500 || r2.status >= 500) errors5xx++;
        const grade = await prisma.teacherSubjectGrade.count({ where: { teacherSubjectId: t.id, gradeId: g11.id } });
        const streams = await prisma.teacherSubjectStream.count({ where: { teacherSubjectId: t.id, stream: { gradeId: g11.id } } });
        if (grade > 0 && streams > 0) bothKinds++;
      }
      check('a stream add racing a whole-grade add (8 rounds): never both kinds for one grade, never a 5xx', bothKinds === 0 && errors5xx === 0, `both=${bothKinds} 5xx=${errors5xx}`);

      let strandedAssignments = 0, bad5xx = 0, deleted = 0, assigned = 0;
      for (let round = 0; round < 8; round++) {
        const t = await mkLink(`T-race2-${round}`);
        await call('POST', `${S}/${t.id}/streams`, tokA, { streamId: com.id });
        const [asg, del] = await Promise.all([assign(secCom.id, reqCom.id, t.teacherId), call('DELETE', `${S}/${t.id}/streams/${com.id}`, tokA)]);
        if (asg.status >= 500 || del.status >= 500) bad5xx++;
        const hasAssignment = (await prisma.sectionSubjectTeacher.count({ where: { teacherId: t.teacherId } })) > 0;
        const hasRow = (await prisma.teacherSubjectStream.count({ where: { teacherSubjectId: t.id, streamId: com.id } })) > 0;
        if (hasAssignment && !hasRow) strandedAssignments++;
        if (asg.status === 201) assigned++;
        if (del.status === 200) deleted++;
        await prisma.sectionSubjectTeacher.deleteMany({ where: { teacherId: t.teacherId } });
      }
      check('assignment creation racing the removal of the stream eligibility it needs (8 rounds): an assignment is NEVER left without its eligibility, never a 5xx', strandedAssignments === 0 && bad5xx === 0, `stranded=${strandedAssignments} 5xx=${bad5xx} assigned=${assigned} deleted=${deleted}`);
    }

    section('10. The substitution ranking helper is stream-aware too');
    {
      const { gradeEligibleTeachers } = await import('./src/modules/substitution/substitution.evaluate.js');
      const whole = await mkLink('R-whole'); await call('POST', `${S}/${whole.id}/grades`, tokA, { gradeId: g11.id });
      const comOnly = await mkLink('R-com'); await call('POST', `${S}/${comOnly.id}/streams`, tokA, { streamId: com.id });
      const none = await mkLink('R-none');
      const ids = [whole.teacherId, comOnly.teacherId, none.teacherId];
      const forCom = await gradeEligibleTeachers(prisma as never, math.id, g11.id, ids, com.id);
      const forSci = await gradeEligibleTeachers(prisma as never, math.id, g11.id, ids, sci.id);
      const gradeLevel = await gradeEligibleTeachers(prisma as never, math.id, g11.id, ids);
      check('Commerce lesson: the whole-grade teacher and the Commerce teacher are eligible, the unlinked one is not', forCom.has(whole.teacherId) && forCom.has(comOnly.teacherId) && !forCom.has(none.teacherId));
      check('Science lesson: only the whole-grade teacher (the Commerce-only teacher is NOT)', forSci.has(whole.teacherId) && !forSci.has(comOnly.teacherId));
      check('without a stream (existing callers): behaviour unchanged, only the whole-grade teacher', gradeLevel.has(whole.teacherId) && !gradeLevel.has(comOnly.teacherId));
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
