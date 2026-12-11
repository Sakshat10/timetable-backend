// General ceiling on authenticated traffic: 600 requests per school per minute (in memory, per process, no database write per request).
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-school-ceiling.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { resolveSchoolCeiling } from './src/config/rate-limit.js';
import { createSchoolCeiling, DEFAULT_SCHOOL_CEILING } from './src/middleware/school-ceiling.js';
import { createWorld, destroyWorld, prisma, rawPrisma, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const PASSWORD = 'Ceil#Test-Pass-2031';
const BODY429 = JSON.stringify({ success: false, message: 'Too many requests. Please try again later.' });

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');

  section('1. The counter');
  {
    check('default: 600 per school per minute, bounded to 10 000 schools', DEFAULT_SCHOOL_CEILING.max === 600 && DEFAULT_SCHOOL_CEILING.windowMs === 60_000 && DEFAULT_SCHOOL_CEILING.maxEntries === 10_000);
    const c = createSchoolCeiling({ max: 5, windowMs: 1_000, maxEntries: 3 });
    const t0 = 1_000_000;
    const first = Array.from({ length: 6 }, () => c.hit('a', t0));
    check('the 6th request in the window is refused with a Retry-After of at least 1 second', first.slice(0, 5).every((x) => x === 0) && first[5]! >= 1, first.join());
    check('another school has its own counter', c.hit('b', t0) === 0);
    check('the window ends: a request after it starts a new count', c.hit('a', t0 + 1_001) === 0);
    for (let i = 0; i < 20; i++) c.hit(`s${i}`, t0 + 2_000);
    check('memory is bounded: never more than maxEntries counters, however many schools appear', c.size <= 3, String(c.size));
    check('settings: invalid values are rejected at startup without echoing them', (() => { try { resolveSchoolCeiling({ RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE: 'secret-9' }); return false; } catch (e) { return !/secret-9/.test((e as Error).message); } })() && (() => { try { resolveSchoolCeiling({ RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE: '5' }); return false; } catch { return true; } })() && resolveSchoolCeiling({}).max === 600 && resolveSchoolCeiling({ RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE: '1200' }).max === 1200);
  }

  section('2. Through the real application');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent', RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE: '60' } });
  await app.ready();
  const worlds: World[] = [];
  try {
    const A = await createWorld('CEILA'); worlds.push(A);
    await new Promise((r) => setTimeout(r, 5));
    const B = await createWorld('CEILB'); worlds.push(B);
    const session = async (w: World): Promise<string> => {
      const admin = await prisma.admin.findUniqueOrThrow({ where: { id: w.adminId } });
      await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
      return (await adminService.loginAdmin({ schoolId: w.schoolId, email: admin.email, password: PASSWORD })).sessionToken;
    };
    const tokA = await session(A);
    const tokB = await session(B);
    const me = (tok: string) => app.inject({ method: 'GET', url: '/api/admin/me', remoteAddress: '203.0.113.31', headers: { cookie: `session_token=${tok}` } });
    const writesBefore = (await rawPrisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "rate_limit_counters"`)[0]!.n;
    const statuses: number[] = [];
    for (let i = 0; i < 65; i++) statuses.push((await me(tokA)).statusCode);
    check('with the ceiling set to 60: 60 authenticated requests are served, then 429', statuses.slice(0, 60).every((s) => s === 200) && statuses.slice(60).every((s) => s === 429), [...new Set(statuses)].join());
    const refused = await me(tokA);
    check('...the 429 has the exact existing body and a Retry-After of 1..60 seconds', refused.body === BODY429 && Number(refused.headers['retry-after']) >= 1 && Number(refused.headers['retry-after']) <= 60, `${refused.body} ${refused.headers['retry-after']}`);
    check('school B is not affected by school A', (await me(tokB)).statusCode === 200);
    check('/health is excluded (never counted, never refused)', (await app.inject({ method: 'GET', url: '/health' })).statusCode === 200);
    const noSession = await app.inject({ method: 'GET', url: '/api/admin/me', remoteAddress: '203.0.113.32' });
    check('requests without a session are 401 (they are not counted against any school)', noSession.statusCode === 401);
    const writesAfter = (await rawPrisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "rate_limit_counters"`)[0]!.n;
    check('the ceiling writes NOTHING to the database: no counter row was added by 66 requests', writesAfter === writesBefore, `${writesBefore} -> ${writesAfter}`);
  } finally {
    await app.close();
    for (const w of worlds) await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
