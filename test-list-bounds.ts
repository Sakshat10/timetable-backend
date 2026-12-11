// List and expensive-query bounds: every school-scoped list has a row ceiling (5 000), the lists that can grow large take limit/offset, a response that reaches the
// ceiling says so (X-Result-Truncated), the curriculum overview refuses a year too large to summarise, and includeStaleness is limited in versions assessed and in rate.
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-list-bounds.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { randomUUID } from 'node:crypto';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { MAX_LIST_ROWS } from './src/utils/list-bounds.js';
import { hashPassword } from './src/utils/password.js';
import { createWorld, destroyWorld, prisma, resetOperationLimits, seedYear, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const PASSWORD = 'Lst#Test-Pass-2039';

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const worlds: World[] = [];
  try {
    const w = await createWorld('LISTB'); worlds.push(w);
    const admin = await prisma.admin.findUniqueOrThrow({ where: { id: w.adminId } });
    await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
    const tok = (await adminService.loginAdmin({ schoolId: w.schoolId, email: admin.email, password: PASSWORD })).sessionToken;
    const get = async (url: string) => {
      const res = await app.inject({ method: 'GET', url, remoteAddress: '203.0.113.99', headers: { cookie: `session_token=${tok}` } });
      let body: any = {}; try { body = JSON.parse(res.body); } catch { /* */ }
      return { status: res.statusCode, body, headers: res.headers };
    };
    check('the ceiling is 5 000 rows', MAX_LIST_ROWS === 5000);

    section('1. The row ceiling and X-Result-Truncated (5 050 subjects, 5 010 teachers)');
    await prisma.subject.createMany({ data: Array.from({ length: MAX_LIST_ROWS + 50 }, (_, i) => ({ schoolId: w.schoolId, name: `Subject ${String(i).padStart(5, '0')}`, code: `S${i}` })) });
    await prisma.teacher.createMany({ data: Array.from({ length: MAX_LIST_ROWS + 10 }, (_, i) => ({ schoolId: w.schoolId, name: `Teacher ${String(i).padStart(5, '0')}` })) });
    const subjects = await get('/api/subjects');
    check('GET /api/subjects without parameters returns exactly 5 000 rows (never the whole table) and says it was cut', subjects.status === 200 && subjects.body.data.length === MAX_LIST_ROWS && subjects.headers['x-result-truncated'] === 'true', `${subjects.status} ${subjects.body.data?.length} ${subjects.headers['x-result-truncated']}`);
    const teachers = await get('/api/teachers');
    check('GET /api/teachers without parameters: 5 000 rows and the truncation header', teachers.status === 200 && teachers.body.data.length === MAX_LIST_ROWS && teachers.headers['x-result-truncated'] === 'true', `${teachers.status} ${teachers.body.data?.length}`);
    const small = await get('/api/subjects?limit=10');
    check('a small page carries no truncation header', small.status === 200 && small.body.data.length === 10 && small.headers['x-result-truncated'] === undefined);

    section('2. limit / offset page through a list completely, in a stable order, without overlap');
    const ids: string[] = [];
    for (let offset = 0; ; offset += 2000) {
      const page = await get(`/api/subjects?limit=2000&offset=${offset}`);
      if (page.status !== 200) { check('page request', false, `${page.status}`); break; }
      ids.push(...page.body.data.map((s: { id: string }) => s.id));
      if (page.body.data.length < 2000) break;
    }
    check('three pages of 2 000 return all 5 050 subjects exactly once', ids.length === MAX_LIST_ROWS + 50 && new Set(ids).size === ids.length, `${ids.length} / ${new Set(ids).size}`);
    const names = (await get('/api/subjects?limit=5&offset=100')).body.data.map((s: { name: string }) => s.name);
    check('the order is by name (offset 100 starts at "Subject 00100")', names[0] === 'Subject 00100', names.join());
    const tPage = await get('/api/teachers?limit=3&offset=5008');
    check('teachers: the last page (offset 5008, limit 3) holds the final 2 rows', tPage.status === 200 && tPage.body.data.length === 2, `${tPage.status} ${tPage.body.data?.length}`);
    for (const bad of ['limit=0', 'limit=5001', 'limit=abc', 'offset=-1', 'limit=1.5', 'offset=99999999999']) {
      const r = await get(`/api/subjects?${bad}`);
      check(`/api/subjects?${bad} is a 400`, r.status === 400, `${r.status}`);
    }
    for (const url of ['/api/teachers?limit=0', '/api/teachers?limit=5001', '/api/section-subject-teachers?limit=0', '/api/subject-requirements?limit=5001']) {
      const r = await get(url);
      check(`${url} is a 400`, r.status === 400, `${r.status}`);
    }

    section('3. section-subject-teachers and subject-requirements page too');
    const y = await seedYear(w, 'LB', { sections: 4, subjects: [5, 4, 3] });
    const all = await get(`/api/section-subject-teachers?academicYearId=${y.yearId}`);
    const p1 = await get(`/api/section-subject-teachers?academicYearId=${y.yearId}&limit=5`);
    const p2 = await get(`/api/section-subject-teachers?academicYearId=${y.yearId}&limit=5&offset=5`);
    const p3 = await get(`/api/section-subject-teachers?academicYearId=${y.yearId}&limit=5&offset=10`);
    const paged = [...p1.body.data, ...p2.body.data, ...p3.body.data].map((a: { id: string }) => a.id);
    check('assignments: 12 rows; pages of 5 return the same rows in the same order, once each', all.body.data.length === 12 && paged.length === 12 && paged.join() === all.body.data.map((a: { id: string }) => a.id).join(), `${all.body.data.length} ${paged.length}`);
    const r1 = await get(`/api/subject-requirements?academicYearId=${y.yearId}&limit=2`);
    const r2 = await get(`/api/subject-requirements?academicYearId=${y.yearId}&limit=2&offset=2`);
    check('requirements: 3 rows = a page of 2 + a page of 1', r1.body.data.length === 2 && r2.body.data.length === 1);

    section('4. The curriculum overview refuses a year too large to summarise instead of reading without bound');
    const big = await prisma.academicYear.create({ data: { schoolId: w.schoolId, name: 'BIGYEAR', startDate: new Date('2032-01-01'), endDate: new Date('2032-12-31') } });
    const bigGrade = await prisma.grade.create({ data: { academicYearId: big.id, name: 'G1', displayOrder: 1 } });
    await prisma.section.createMany({ data: Array.from({ length: MAX_LIST_ROWS + 1 }, (_, i) => ({ id: randomUUID(), gradeId: bigGrade.id, name: `S${i}`, code: `S${i}` })) });
    const refused = await get(`/api/curriculum?academicYearId=${big.id}`);
    check('an academic year with more than 5 000 sections: 413 with a clear message', refused.status === 413 && /too large/i.test(refused.body.message ?? ''), `${refused.status} ${JSON.stringify(refused.body).slice(0, 160)}`);
    const normal = await get(`/api/curriculum?academicYearId=${y.yearId}`);
    check('a normal year still returns its overview (200)', normal.status === 200, `${normal.status}`);

    section('5. includeStaleness: at most the 50 newest versions are assessed, and the opt-in mode is rate limited');
    await resetOperationLimits();
    const yv = await seedYear(w, 'LBV', { sections: 2, subjects: [5] });
    await prisma.timetableVersion.createMany({ data: Array.from({ length: 60 }, (_, i) => ({ id: randomUUID(), schoolId: w.schoolId, academicYearId: yv.yearId, versionNumber: i + 1, status: 'ARCHIVED' as const, solutionSource: 'CP_SAT' as const, solverStatus: 'OPTIMAL' as const, weightsVersion: 'V1', inputHash: `hash-${i}`, inputSnapshot: {}, metrics: {}, baselineMetrics: {}, publishedAt: new Date(), archivedAt: new Date() })) });
    const plain = await get(`/api/timetable-versions?academicYearId=${yv.yearId}`);
    check('the plain list returns all 60 versions, newest first, without staleness fields', plain.status === 200 && plain.body.data.length === 60 && plain.body.data[0].versionNumber === 60 && plain.body.data[0].isStale === undefined, `${plain.status}`);
    const st = await get(`/api/timetable-versions?academicYearId=${yv.yearId}&includeStaleness=true`);
    const rows: Array<{ versionNumber: number; staleReason: string; isStale: boolean | null }> = st.body.data ?? [];
    const notAssessed = rows.filter((r) => r.staleReason === 'NOT_ASSESSED');
    check('60 versions: the 50 newest are assessed (a real reason), the 10 oldest are NOT_ASSESSED with isStale null', st.status === 200 && rows.length === 60 && notAssessed.length === 10 && notAssessed.every((r) => r.isStale === null && r.versionNumber <= 10) && rows.slice(0, 50).every((r) => r.staleReason !== 'NOT_ASSESSED'), `${st.status} notAssessed=${notAssessed.length}`);
    let limited = 0;
    for (let i = 0; i < 70; i++) { const r = await get(`/api/timetable-versions?academicYearId=${yv.yearId}&includeStaleness=true`); if (r.status === 429) { limited++; if (!r.headers['retry-after']) check('429 carries Retry-After', false); } }
    check('includeStaleness=true is limited to 60 per school per 5 minutes (429 after that)', limited >= 9, `${limited} refused`);
    const stillPlain = await get(`/api/timetable-versions?academicYearId=${yv.yearId}`);
    check('the plain list is not affected by that limit (200)', stillPlain.status === 200, `${stillPlain.status}`);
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
