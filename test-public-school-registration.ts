// The deprecated public POST /api/schools must FAIL CLOSED: outside development/test it is served only when PUBLIC_SCHOOL_REGISTRATION is explicitly enabled.
// Disposable e2e database only:   bash e2e/dashboard/e2e.sh exec npx tsx test-public-school-registration.ts
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { resolvePublicSchoolRegistration } from './src/config/security.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const RUN = Date.now().toString(36).toUpperCase();
const A = (Math.random() * 200 | 0) + 20;
const B = (Math.random() * 250 | 0) + 1;
let ipN = 0;
const nextIp = (): string => { ipN++; return `197.${A}.${B}.${ipN}`; };
const base = { COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: 'https://school.example.com', PLATFORM_ADMIN_URL: 'https://admin.example.com', TRUST_PROXY: 'loopback' };
const created: string[] = [];

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);
  const counters = async (): Promise<number> => Number((await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM rate_limit_counters WHERE "key" LIKE 'school-creation:%'`)[0]!.n);
  const schools = async (code: string): Promise<number> => prisma.school.count({ where: { code } });

  try {
    section('1. the resolver (pure)');
    const r = (settings: Record<string, string | undefined>) => resolvePublicSchoolRegistration(settings);
    check('production, variable UNSET: DISABLED (fail closed)', r({ NODE_ENV: 'production' }).enabled === false);
    check('production, variable blank or whitespace: DISABLED', r({ NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: '   ' }).enabled === false);
    check('NODE_ENV unset (and the variable unset): DISABLED (unknown environment is treated as production)', r({}).enabled === false);
    check('NODE_ENV=staging or any other value, variable unset: DISABLED', r({ NODE_ENV: 'staging' }).enabled === false);
    check('development and test, variable unset: enabled (local work and the school sign-up page keep working), with no warning', r({ NODE_ENV: 'development' }).enabled === true && r({ NODE_ENV: 'test' }).enabled === true && r({ NODE_ENV: 'test' }).warning === undefined);
    check('production, explicitly "disabled" (also false/0/no, any letter case): disabled', ['disabled', 'DISABLED', 'false', '0', 'no'].every((v) => r({ NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: v }).enabled === false));
    check('production, explicitly "enabled" (also true/1/yes): enabled, but with a startup warning', ['enabled', 'true', '1', 'yes'].every((v) => { const x = r({ NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: v }); return x.enabled === true && !!x.warning; }));
    check('development, explicitly "disabled": disabled', r({ NODE_ENV: 'development', PUBLIC_SCHOOL_REGISTRATION: 'disabled' }).enabled === false);
    check('an invalid value is a startup error in every environment (not silently open)', ['production', 'development', undefined].every((n) => { try { r({ NODE_ENV: n, PUBLIC_SCHOOL_REGISTRATION: 'maybe' }); return false; } catch { return true; } }));

    section('2. the running application, production, variable UNSET');
    const before = { counters: await counters(), schools: await prisma.school.count() };
    const unsetApp = await buildApp({ env: { ...base, NODE_ENV: 'production' } });
    const queried: string[] = [];
    const spied = ['$queryRaw', '$executeRaw', '$queryRawUnsafe', '$executeRawUnsafe', '$transaction'] as const;
    const originals = new Map<string, unknown>();
    for (const k of spied) {
      originals.set(k, (prisma as never)[k]);
      Object.defineProperty(prisma, k, { configurable: true, writable: true, value: (...a: unknown[]) => { queried.push(k); return (originals.get(k) as (...x: unknown[]) => unknown).apply(prisma, a); } });
    }
    const anon = await unsetApp.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), payload: { name: 'Closed A', code: `REG-${RUN}-A`, schoolType: 'PRIMARY' } });
    const burst = await Promise.all([1, 2, 3, 4, 5].map((i) => unsetApp.inject({ method: 'POST', url: '/api/schools', remoteAddress: '203.0.113.9', payload: { name: `Closed ${i}`, code: `REG-${RUN}-B${i}`, schoolType: 'PRIMARY' } })));
    const garbage = await unsetApp.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), headers: { 'content-type': 'application/json' }, payload: '{not json' });
    const quietCalls = queried.length;
    await unsetApp.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: nextIp(), payload: { schoolId: '00000000-0000-4000-8000-000000000001', email: 'nobody@test.local', password: 'Nobody#Pass-1234' } }); // control: a route that DOES query
    const controlQueried = queried.length > quietCalls;
    for (const k of spied) Object.defineProperty(prisma, k, { configurable: true, writable: true, value: originals.get(k) });
    check('control: the same spy DOES see queries from a route that uses the database (so "no database access" above is a real measurement)', controlQueried);
    const j = anon.json() as { success: boolean; code: string };
    check('the unset-variable production app answers POST /api/schools with 410 and the reason code PUBLIC_SCHOOL_REGISTRATION_DISABLED', anon.statusCode === 410 && j.code === 'PUBLIC_SCHOOL_REGISTRATION_DISABLED' && j.success === false);
    check('...for every request (a burst from one address is 410 each time, never a 429 and never a 201), even with an unparseable body', burst.every((x) => x.statusCode === 410) && garbage.statusCode === 410);
    check('...with NO database access at all (no query, no transaction) while answering', quietCalls === 0, queried.slice(0, quietCalls).join(','));
    check('...and no school was created and no registration rate-limit allowance was consumed', (await schools(`REG-${RUN}-A`)) === 0 && (await prisma.school.count()) === before.schools && (await counters()) === before.counters);
    check('the 410 carries no Deprecation/Set-Cookie header and no setup token', !anon.headers['set-cookie'] && !/setupToken|stk_/.test(anon.body));
    await unsetApp.close();

    section('3. production, explicitly configured');
    const offApp = await buildApp({ env: { ...base, NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: 'disabled' } });
    const off = await offApp.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), payload: { name: 'Closed C', code: `REG-${RUN}-C`, schoolType: 'PRIMARY' } });
    check('PUBLIC_SCHOOL_REGISTRATION=disabled: 410 and nothing created', off.statusCode === 410 && (await schools(`REG-${RUN}-C`)) === 0);
    await offApp.close();
    const onApp = await buildApp({ env: { ...base, NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: 'enabled' } });
    const on = await onApp.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), payload: { name: 'Open D', code: `REG-${RUN}-D`, schoolType: 'PRIMARY' } });
    const onData = (on.json() as { data?: { id: string } }).data;
    if (onData?.id) created.push(onData.id);
    check('an EXPLICIT "enabled" in production is honoured (an operator decision): 201, with the Deprecation header', on.statusCode === 201 && on.headers.deprecation === 'true');
    await onApp.close();

    section('4. development / test, variable unset: compatibility preserved');
    const devApp = await buildApp({ env: { ...base, NODE_ENV: 'development' } });
    const dev = await devApp.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), payload: { name: 'Open E', code: `REG-${RUN}-E`, schoolType: 'PRIMARY' } });
    const devData = (dev.json() as { data?: { id: string } }).data;
    if (devData?.id) created.push(devData.id);
    check('development, variable unset: the public route still works (201, Deprecation header)', dev.statusCode === 201 && dev.headers.deprecation === 'true');
    await devApp.close();

    section('5. no other way to create a school without the platform owner');
    const app = await buildApp({ env: { ...base, NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: 'enabled' } });
    await app.ready();
    const spec = app.swagger() as { paths: Record<string, Record<string, unknown>> };
    const writers = Object.entries(spec.paths).flatMap(([path, ops]) => Object.keys(ops).filter((m) => ['post', 'put', 'patch'].includes(m)).map((m) => `${m.toUpperCase()} ${path}`));
    check('the only routes whose purpose is creating a school are POST /api/schools (the deprecated public one) and POST /api/platform/schools (owner)', writers.filter((w) => /\/schools\b/.test(w) && !/\/schools\/\{/.test(w)).sort().join(',') === 'POST /api/platform/schools,POST /api/schools');
    const attempts = await Promise.all([
      app.inject({ method: 'POST', url: '/api/platform/schools', remoteAddress: nextIp(), headers: { origin: 'https://admin.example.com' }, payload: { schoolName: 'x', shortCode: `REG-${RUN}-F`, schoolType: 'PRIMARY', adminName: 'x', adminEmail: 'x@test.local', subscriptionPlan: 'S', subscriptionStartDate: '2030-01-01', subscriptionEndDate: '2030-12-31' } }),
      app.inject({ method: 'PUT', url: '/api/schools', remoteAddress: nextIp(), payload: { name: 'x', code: `REG-${RUN}-G`, schoolType: 'PRIMARY' } }),
      app.inject({ method: 'PATCH', url: '/api/schools', remoteAddress: nextIp(), payload: { name: 'x', code: `REG-${RUN}-G`, schoolType: 'PRIMARY' } }),
      app.inject({ method: 'POST', url: '/api/admin/register', remoteAddress: nextIp(), payload: { schoolId: '00000000-0000-4000-8000-000000000001', setupToken: `stk_${'A'.repeat(43)}`, name: 'x', email: 'y@test.local', password: 'Weak#Pass-12345' } }),
    ]);
    check('POST /api/platform/schools without an owner session is 401; other methods on /api/schools do not exist (404); admin/register needs a valid setup token (401): no school created',
      attempts[0]!.statusCode === 401 && attempts[1]!.statusCode === 404 && attempts[2]!.statusCode === 404 && attempts[3]!.statusCode === 401 && (await prisma.school.count({ where: { code: { in: [`REG-${RUN}-F`, `REG-${RUN}-G`] } } })) === 0);
    await app.close();
  } finally {
    if (created.length) await prisma.school.deleteMany({ where: { OR: [{ id: { in: created } }, { code: { startsWith: `REG-${RUN}` } }] } });
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect().catch(() => undefined); process.exit(1); });
