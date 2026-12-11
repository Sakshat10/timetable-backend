// Input bounds found by the audit (login field lengths, grade displayOrder beyond a 32-bit column) and the academic-year status race
// (the transition is decided on the locked row, so a stale request can never reopen a completed year).
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-input-bounds-and-year-race.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { createWorld, destroyWorld, prisma, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const PASSWORD = 'Bnd#Test-Pass-2031';

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const worlds: World[] = [];
  try {
    const w = await createWorld('BOUNDS'); worlds.push(w);
    const admin = await prisma.admin.findUniqueOrThrow({ where: { id: w.adminId } });
    await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
    const tok = (await adminService.loginAdmin({ schoolId: w.schoolId, email: admin.email, password: PASSWORD })).sessionToken;
    const call = async (method: string, url: string, payload?: unknown, cookie: string | null = tok, ip = '203.0.113.60') => {
      const res = await app.inject({ method: method as 'GET', url, remoteAddress: ip, ...(cookie ? { headers: { cookie: `session_token=${cookie}` } } : {}), ...(payload !== undefined ? { payload: payload as object } : {}) });
      let body: any = {}; try { body = JSON.parse(res.body); } catch { /* */ }
      return { status: res.statusCode, body, text: res.body };
    };

    section('1. Login field lengths');
    {
      const ip = `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
      const big = await call('POST', '/api/admin/login', { schoolId: w.schoolId, email: admin.email, password: 'x'.repeat(5_000) }, null, ip);
      check('a 5000-character password is refused at validation (400), before any hashing', big.status === 400, `${big.status}`);
      const longMail = await call('POST', '/api/admin/login', { schoolId: w.schoolId, email: `${'a'.repeat(250)}@x.test`, password: 'x' }, null, ip);
      check('an e-mail longer than 254 characters is refused (400)', longMail.status === 400, `${longMail.status}`);
      const ok = await call('POST', '/api/admin/login', { schoolId: w.schoolId, email: admin.email, password: PASSWORD }, null, ip);
      check('a normal login still works (200)', ok.status === 200, `${ok.status} ${ok.text}`);
      check('the 400 for a long password says nothing about the account', !/school|account|exist/i.test(big.text), big.text);
    }

    section('2. Grade displayOrder is bounded to the 32-bit column');
    {
      const year = await prisma.academicYear.create({ data: { schoolId: w.schoolId, name: `BY-${Date.now()}`, startDate: new Date('2030-01-01'), endDate: new Date('2030-12-31') } });
      const tooBig = await call('POST', '/api/grades', { academicYearId: year.id, name: 'Big', displayOrder: 3_000_000_000 });
      check('POST displayOrder 3 000 000 000 is a 400 (never a 500)', tooBig.status === 400, `${tooBig.status} ${tooBig.text}`);
      const okGrade = await call('POST', '/api/grades', { academicYearId: year.id, name: 'Ok', displayOrder: 2_147_483_647 });
      check('the largest valid value (2 147 483 647) is accepted', okGrade.status === 201, `${okGrade.status} ${okGrade.text}`);
      const patch = await call('PATCH', `/api/grades/${okGrade.body.data?.id}`, { displayOrder: 3_000_000_000 });
      check('PATCH with a value beyond the column is a 400', patch.status === 400, `${patch.status}`);
      const bulk = await call('POST', '/api/grades/bulk', { academicYearId: year.id, grades: [{ name: 'B1', displayOrder: 3_000_000_000 }] });
      check('bulk create with such a value is a 4xx (never a 500)', bulk.status >= 400 && bulk.status < 500, `${bulk.status} ${bulk.text}`);
    }

    section('3. Academic-year status transitions are decided on the locked row');
    {
      const mk = () => prisma.academicYear.create({ data: { schoolId: w.schoolId, name: `YR-${Math.random().toString(36).slice(2)}`, startDate: new Date('2031-01-01'), endDate: new Date('2031-12-31') } });
      const y = await mk();
      const par = await Promise.all(Array.from({ length: 6 }, () => call('PATCH', `/api/academic-years/${y.id}`, { status: 'ACTIVE' })));
      check('6 PARALLEL DRAFT->ACTIVE requests: all answer 200 (the repeats are idempotent) and the year is ACTIVE', par.every((r) => r.status === 200) && (await prisma.academicYear.findUniqueOrThrow({ where: { id: y.id } })).status === 'ACTIVE', par.map((r) => r.status).join());
      const done = await call('PATCH', `/api/academic-years/${y.id}`, { status: 'COMPLETED' });
      check('ACTIVE -> COMPLETED works', done.status === 200, `${done.status}`);
      const reopen = await call('PATCH', `/api/academic-years/${y.id}`, { status: 'ACTIVE' });
      check('a COMPLETED year cannot be set ACTIVE again (400) and stays COMPLETED', reopen.status === 400 && (await prisma.academicYear.findUniqueOrThrow({ where: { id: y.id } })).status === 'COMPLETED', `${reopen.status}`);
      // a stale request must never undo a completion: whenever DRAFT->ACTIVE->COMPLETED was acknowledged, the year ends COMPLETED
      let regress = 0;
      for (let i = 0; i < 15; i++) {
        const y2 = await mk();
        const [stale, chain] = await Promise.all([
          call('PATCH', `/api/academic-years/${y2.id}`, { status: 'ACTIVE' }),
          (async () => { const a1 = await call('PATCH', `/api/academic-years/${y2.id}`, { status: 'ACTIVE' }); const c1 = await call('PATCH', `/api/academic-years/${y2.id}`, { status: 'COMPLETED' }); return [a1, c1]; })(),
        ]);
        const final = (await prisma.academicYear.findUniqueOrThrow({ where: { id: y2.id } })).status;
        if (chain[1]!.status === 200 && final !== 'COMPLETED') regress++;
        if (stale.status >= 500) regress++;
      }
      check('15 rounds of a stale DRAFT->ACTIVE racing an acknowledged ACTIVE->COMPLETED: the year never ends un-completed', regress === 0, `${regress}`);
      // DETERMINISTIC interleaving: a request has read the year as DRAFT and is waiting for its row when another transaction completes the year
      const y3 = await mk();
      const holdStarted = { resolve: () => {}, promise: Promise.resolve() };
      let release!: () => void;
      const released = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const gotLock = new Promise<void>((r) => { locked = r; });
      void holdStarted;
      const other1 = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "academic_years" WHERE "id" = ${y3.id} FOR UPDATE`;
        locked();
        await released;
        await tx.academicYear.update({ where: { id: y3.id }, data: { status: 'COMPLETED' } }); // completed by "another request"
      }, { timeout: 30_000 });
      await gotLock;
      const stale = call('PATCH', `/api/academic-years/${y3.id}`, { status: 'ACTIVE' }); // reads DRAFT, then waits for the row
      await new Promise((r) => setTimeout(r, 700));
      release();
      await other1;
      const staleResult = await stale;
      const after = (await prisma.academicYear.findUniqueOrThrow({ where: { id: y3.id } })).status;
      check('a request that read DRAFT and waited for the row cannot reopen the year completed meanwhile: 400, and the year stays COMPLETED', staleResult.status === 400 && after === 'COMPLETED', `${staleResult.status} ${after}`);
      const other = await createWorld('BOUNDSB'); worlds.push(other);
      const foreign = await call('PATCH', `/api/academic-years/${y.id}`, { name: 'hijack' }, (await (async () => { const a = await prisma.admin.findUniqueOrThrow({ where: { id: other.adminId } }); await prisma.admin.update({ where: { id: a.id }, data: { passwordHash: await hashPassword(PASSWORD) } }); return (await adminService.loginAdmin({ schoolId: other.schoolId, email: a.email, password: PASSWORD })).sessionToken; })()));
      check('another school still cannot change this year (403/404, name unchanged)', (foreign.status === 403 || foreign.status === 404) && (await prisma.academicYear.findUniqueOrThrow({ where: { id: y.id } })).name !== 'hijack', `${foreign.status}`);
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
