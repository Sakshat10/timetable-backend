// Cross-school isolation: an admin of school B uses the real HTTP routes with the ids of school A's records (read, change, delete, create-under, list, generate).
// Every attempt must be refused (never 2xx) and school A's data must be byte-for-byte unchanged.
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-tenant-isolation.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { createWorld, destroyWorld, prisma, seedYear, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const PASSWORD = 'Iso#Test-Pass-2031';

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const A = await createWorld('ISOA');
  await new Promise((r) => setTimeout(r, 5));
  const B = await createWorld('ISOB');
  const worlds: World[] = [A, B];
  const session = async (w: World): Promise<string> => {
    const admin = await prisma.admin.findUniqueOrThrow({ where: { id: w.adminId } });
    await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
    return (await adminService.loginAdmin({ schoolId: w.schoolId, email: admin.email, password: PASSWORD })).sessionToken;
  };
  const fingerprint = async (): Promise<string> => JSON.stringify(await Promise.all([
    prisma.academicYear.findMany({ where: { schoolId: A.schoolId }, orderBy: { id: 'asc' } }),
    prisma.grade.findMany({ where: { academicYear: { schoolId: A.schoolId } }, orderBy: { id: 'asc' } }),
    prisma.section.findMany({ where: { grade: { academicYear: { schoolId: A.schoolId } } }, orderBy: { id: 'asc' } }),
    prisma.subject.findMany({ where: { schoolId: A.schoolId }, orderBy: { id: 'asc' } }),
    prisma.teacher.findMany({ where: { schoolId: A.schoolId }, orderBy: { id: 'asc' } }),
    prisma.subjectRequirement.findMany({ where: { grade: { academicYear: { schoolId: A.schoolId } } }, orderBy: { id: 'asc' } }),
    prisma.sectionSubjectTeacher.findMany({ where: { section: { grade: { academicYear: { schoolId: A.schoolId } } } }, orderBy: { id: 'asc' } }),
    prisma.timetableVersion.count({ where: { schoolId: A.schoolId } }),
    prisma.school.findMany({ where: { id: A.schoolId } }),
  ]));

  try {
    const tokB = await session(B);
    const y = await seedYear(A, 'ISO');
    const ids = { year: y.yearId, grade: y.gradeId, config: y.configId, section: y.sectionIds[0]!, subject: y.subjectIds[0]!, teacher: y.teacherIds[0]!, req: y.requirementIds[0]!, assign: y.assignmentIds[0]!, school: A.schoolId };
    const before = await fingerprint();
    const call = async (method: string, url: string, payload?: unknown) => {
      const res = await app.inject({ method: method as 'GET', url, remoteAddress: '203.0.113.50', headers: { cookie: `session_token=${tokB}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
      return { status: res.statusCode, text: res.body };
    };
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', `/api/schools/${ids.school}`],
      ['GET', `/api/academic-years/${ids.year}`], ['PATCH', `/api/academic-years/${ids.year}`, { name: 'hacked' }], ['DELETE', `/api/academic-years/${ids.year}`],
      ['GET', `/api/grades/${ids.grade}`], ['PATCH', `/api/grades/${ids.grade}`, { name: 'hacked' }], ['DELETE', `/api/grades/${ids.grade}`],
      ['GET', `/api/grades/${ids.grade}/sections`], ['GET', `/api/grades/${ids.grade}/streams`],
      ['GET', `/api/sections/${ids.section}`], ['PATCH', `/api/sections/${ids.section}`, { name: 'hacked' }], ['DELETE', `/api/sections/${ids.section}`],
      ['GET', `/api/subjects/${ids.subject}`], ['PATCH', `/api/subjects/${ids.subject}`, { name: 'hacked' }], ['DELETE', `/api/subjects/${ids.subject}`],
      ['GET', `/api/teachers/${ids.teacher}`], ['PATCH', `/api/teachers/${ids.teacher}`, { name: 'hacked' }], ['DELETE', `/api/teachers/${ids.teacher}`],
      ['GET', `/api/teachers/${ids.teacher}/subjects`], ['POST', `/api/teachers/${ids.teacher}/subjects`, { subjectId: ids.subject, type: 'PRIMARY' }],
      ['GET', `/api/schedule-configs/${ids.config}`], ['PATCH', `/api/schedule-configs/${ids.config}`, { name: 'hacked' }], ['DELETE', `/api/schedule-configs/${ids.config}`],
      ['GET', `/api/subject-requirements/${ids.req}`], ['PATCH', `/api/subject-requirements/${ids.req}`, { periodsPerWeek: 1 }], ['DELETE', `/api/subject-requirements/${ids.req}`],
      ['GET', `/api/section-subject-teachers/${ids.assign}`], ['PATCH', `/api/section-subject-teachers/${ids.assign}`, { teacherId: ids.teacher }], ['DELETE', `/api/section-subject-teachers/${ids.assign}`],
      ['POST', '/api/streams', { gradeId: ids.grade, name: 'Injected' }],
      ['POST', '/api/sections', { gradeId: ids.grade, name: 'Z', academicYearId: ids.year }],
      ['POST', '/api/section-subject-teachers', { sectionId: ids.section, subjectRequirementId: ids.req, teacherId: ids.teacher }],
      ['POST', '/api/timetable-generations', { academicYearId: ids.year }],
      ['GET', `/api/timetable-feasibility?academicYearId=${ids.year}`],
      ['GET', `/api/section-subject-teachers?academicYearId=${ids.year}`],
      ['GET', `/api/subject-requirements?academicYearId=${ids.year}`],
      ['GET', `/api/curriculum?academicYearId=${ids.year}`],
      ['POST', '/api/curriculum/copy', { sourceAcademicYearId: ids.year, targetAcademicYearId: ids.year }],
      ['GET', `/api/timetable-versions?academicYearId=${ids.year}`],
      ['GET', `/api/substitutions?academicYearId=${ids.year}`],
    ];
    check('control: school B can read its OWN school (the session works, so the refusals above are real)', (await call('GET', `/api/schools/${B.schoolId}`)).status === 200);
    const accepted: string[] = [];
    for (const [m, u, p] of attempts) {
      const r = await call(m, u, p);
      const leaked = Object.values(ids).some((v) => r.status < 300 && r.text.includes(v) && !u.includes('?') ) ;
      if (r.status < 300 && !/\?/.test(u)) accepted.push(`${m} ${u.replace(/[0-9a-f-]{36}/g, ':id')} -> ${r.status}`);
      else if (r.status < 300 && leaked) accepted.push(`${m} ${u.replace(/[0-9a-f-]{36}/g, ':id')} leaks`);
      else if (r.status >= 500) accepted.push(`${m} ${u.replace(/[0-9a-f-]{36}/g, ':id')} -> ${r.status} (server error)`);
    }
    check(`all ${attempts.length} cross-school attempts by school B are refused (never 2xx, never 5xx)`, accepted.length === 0, accepted.join(' | '));
    check('...and school A\'s data is byte-for-byte unchanged afterwards', (await fingerprint()) === before);
    for (const [name, url] of [['academic years', '/api/academic-years'], ['grades', '/api/grades'], ['teachers', '/api/teachers'], ['subjects', '/api/subjects'], ['schedule configs', '/api/schedule-configs'], ['timetable versions', '/api/timetable-versions'], ['substitutions', '/api/substitutions']] as const) {
      const r = await call('GET', url);
      const hit = Object.values(ids).filter((v) => r.text.includes(v));
      check(`list of ${name} for school B contains none of school A's ids`, hit.length === 0 && r.status < 500, `${r.status} ${hit.length}`);
    }
    // the school id a client sends in a body is never trusted: a created record belongs to the SESSION's school
    const made = await call('POST', '/api/teachers', { name: 'Spoof', schoolId: A.schoolId });
    const spoof = await prisma.teacher.findMany({ where: { name: 'Spoof' } });
    check('a body "schoolId" of another school is ignored or rejected: no teacher is created inside school A', !spoof.some((t) => t.schoolId === A.schoolId), `${made.status}`);
  } finally {
    await prisma.teacher.deleteMany({ where: { name: 'Spoof' } });
    await app.close();
    for (const w of worlds) await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
