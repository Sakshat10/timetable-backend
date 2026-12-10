// Limits on expensive operations (shared PostgreSQL counters): generation 6/school + 3/admin per 10 min, feasibility 30/school per 5 min, auto-assign 20/school
// per 5 min, clone 10/school per 10 min, bulk and curriculum writes 30/school per 5 min. Reserve-then-refund, identity from the verified session, fail closed.
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-operation-limits.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import Fastify from 'fastify';
import { buildApp } from './src/app.js';
import { adminService } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { autoAssignLimiter, bulkWriteLimiter, cloneLimiter, createOperationLimiter, feasibilityLimiter, generationLimiter } from './src/middleware/operation-limits.js';
import { PostgresRateLimitStore, type RateLimitStore } from './src/middleware/rate-limit.store.js';
import { counterKey } from './src/middleware/rate-limit.distributed.js';
import { createWorld, destroyWorld, prisma, rawPrisma, seedYear, type World } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const PASSWORD = 'Ops#Test-Pass-2031';
const BODY429 = JSON.stringify({ success: false, message: 'Too many requests. Please try again later.' });

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const app = await buildApp({ env: { ...process.env, LOG_LEVEL: 'silent' } });
  await app.ready();
  const worlds: World[] = [];
  const mk = async (p: string): Promise<World> => { const w = await createWorld(p); worlds.push(w); await new Promise((r) => setTimeout(r, 5)); return w; };
  const A = await mk('OPSA');
  const B = await mk('OPSB');
  const A2 = await prisma.admin.create({ data: { schoolId: A.schoolId, name: 'Second admin', email: `second-${Date.now()}@test.local`, passwordHash: await hashPassword(PASSWORD) } });
  const session = async (schoolId: string, adminId: string): Promise<string> => {
    const admin = await prisma.admin.findUniqueOrThrow({ where: { id: adminId } });
    await prisma.admin.update({ where: { id: adminId }, data: { passwordHash: await hashPassword(PASSWORD) } });
    return (await adminService.loginAdmin({ schoolId, email: admin.email, password: PASSWORD })).sessionToken;
  };
  const clearCounters = (): Promise<unknown> => rawPrisma.$executeRaw`DELETE FROM "rate_limit_counters" WHERE "key" ~ '^(generation-school|generation-admin|feasibility|auto-assign|version-clone|bulk-write):'`;

  try {
    const tokA = await session(A.schoolId, A.adminId);
    const tokA2 = await session(A.schoolId, A2.id);
    const tokB = await session(B.schoolId, B.adminId);
    await clearCounters();
    const call = async (tok: string, method: string, url: string, payload?: unknown, ip = '203.0.113.77') => {
      const res = await app.inject({ method: method as 'GET', url, remoteAddress: ip, headers: { cookie: `session_token=${tok}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
      return { status: res.statusCode, text: res.body, headers: res.headers };
    };

    // ===========================================================================================================
    section('1. The limiter itself (a stub route behind the real session guard)');
    {
      const stub = Fastify({ logger: false });
      const ids = new Map<string, { id: string; schoolId: string }>([['a1', { id: A.adminId, schoolId: A.schoolId }], ['a2', { id: A2.id, schoolId: A.schoolId }], ['b1', { id: B.adminId, schoolId: B.schoolId }]]);
      stub.addHook('preValidation', async (req) => { const who = ids.get(String(req.headers['x-who'])); if (who) req.admin = { ...who, email: 'x', name: 'x' }; });
      let handled = 0;
      stub.post('/gen', { preHandler: generationLimiter.preHandler, onResponse: generationLimiter.onResponse }, async (req, reply) => { handled++; return reply.status(req.headers['x-fail'] ? 404 : 202).send({ ok: true }); });
      await stub.ready();
      const gen = (who: string, fail = false) => stub.inject({ method: 'POST', url: '/gen', headers: { 'x-who': who, ...(fail ? { 'x-fail': '1' } : {}) } });
      await clearCounters();
      const r = [await gen('a1'), await gen('a1'), await gen('a1'), await gen('a1')];
      check('generation: 3 per admin per 10 minutes (the 4th is 429 with the exact body and a Retry-After of about 10 minutes)', r.slice(0, 3).every((x) => x.statusCode === 202) && r[3]!.statusCode === 429 && r[3]!.body === BODY429 && Number(r[3]!.headers['retry-after']) > 590 && Number(r[3]!.headers['retry-after']) <= 600, `${r.map((x) => x.statusCode)} ${r[3]!.headers['retry-after']}`);
      check('...and the refused request never reached the handler', handled === 3, String(handled));
      const second = [await gen('a2'), await gen('a2'), await gen('a2')];
      check('a second admin of the SAME school has its own admin allowance (3 more) ...', second.every((x) => x.statusCode === 202), second.map((x) => x.statusCode).join());
      const sixth = await gen('b1');
      check('...but the SCHOOL allowance is shared: 6 accepted for school A in total, and school B is unaffected', sixth.statusCode === 202);
      const seventh = await gen('a2');
      check('the 7th run of school A is refused (the school allowance of 6 is used up)', seventh.statusCode === 429);
      await clearCounters();
      // failures refund
      for (let i = 0; i < 8; i++) await gen('a1', true);
      await new Promise((r2) => setTimeout(r2, 200));
      const afterFail = await gen('a1');
      check('8 FAILED requests (404) consume nothing: the next real request is accepted', afterFail.statusCode === 202, String(afterFail.statusCode));
      await clearCounters();
      // parallel: 12 simultaneous from one admin: exactly 3 accepted
      const burst = await Promise.all(Array.from({ length: 12 }, () => gen('a1')));
      check('12 PARALLEL requests from one admin: exactly 3 are accepted, 9 are 429 (cannot be bypassed by concurrency)', burst.filter((x) => x.statusCode === 202).length === 3 && burst.filter((x) => x.statusCode === 429).length === 9, burst.map((x) => x.statusCode).join());
      await new Promise((r2) => setTimeout(r2, 200));
      const rows = await rawPrisma.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM "rate_limit_counters" WHERE "key" LIKE 'generation-%'`;
      check('the counters are keyed "<limiter>:<32 hex>" and hold neither school id nor admin id', rows.length >= 2 && rows.every((x) => /^generation-(school|admin):[0-9a-f]{32}$/.test(x.key)) && !rows.some((x) => x.key.includes(A.schoolId) || x.key.includes(A.adminId)));
      const none = await stub.inject({ method: 'POST', url: '/gen' });
      check('without a verified session identity the limiter refuses (401), it never counts an anonymous bucket', none.statusCode === 401);
      // cross-instance: a second store object (another process would behave the same: the state is in the database)
      await clearCounters();
      const s2: RateLimitStore = new PostgresRateLimitStore(rawPrisma);
      const lim2 = createOperationLimiter([{ name: 'generation-admin', max: 3, windowMs: 600_000, by: 'admin' }], { store: () => s2 });
      const stub2 = Fastify({ logger: false });
      stub2.addHook('preValidation', async (req) => { req.admin = { id: A.adminId, schoolId: A.schoolId, email: 'x', name: 'x' }; });
      stub2.post('/gen', { preHandler: lim2.preHandler, onResponse: lim2.onResponse }, async (_req, reply) => reply.status(202).send({}));
      await stub2.ready();
      const viaFirst = [await gen('a1'), await gen('a1')];
      const viaSecond = [await stub2.inject({ method: 'POST', url: '/gen' }), await stub2.inject({ method: 'POST', url: '/gen' })];
      check('two independent limiter instances share one allowance: 2 + 2 requests give 202,202,202 then 429', [...viaFirst, viaSecond[0]!].every((x) => x.statusCode === 202) && viaSecond[1]!.statusCode === 429, `${viaFirst.map((x) => x.statusCode)} ${viaSecond.map((x) => x.statusCode)}`);
      await stub2.close();
      // fail closed
      const down = async (): Promise<never> => { throw new Error('boom ECONNREFUSED'); };
      const limDown = createOperationLimiter([{ name: 'generation-admin', max: 3, windowMs: 600_000, by: 'admin' }], { store: () => ({ hit: down, peek: down, release: down, clear: down, cleanupExpired: down }) });
      const stub3 = Fastify({ logger: false });
      stub3.addHook('preValidation', async (req) => { req.admin = { id: A.adminId, schoolId: A.schoolId, email: 'x', name: 'x' }; });
      let ran = 0;
      stub3.post('/gen', { preHandler: limDown.preHandler }, async (_req, reply) => { ran++; return reply.send({}); });
      await stub3.ready();
      const d = await stub3.inject({ method: 'POST', url: '/gen' });
      check('store unavailable: 503, generic body, Retry-After 5, the handler never runs (fail closed)', d.statusCode === 503 && ran === 0 && d.headers['retry-after'] === '5' && !/boom|ECONN/.test(d.body), `${d.statusCode} ${d.body}`);
      await stub3.close(); await stub.close();
    }

    // ===========================================================================================================
    section('2. The real routes');
    {
      await clearCounters();
      const year = await seedYear(A, 'OPS');
      // feasibility: 30 per school per 5 minutes
      const f: number[] = [];
      for (let i = 0; i < 31; i++) f.push((await call(tokA, 'GET', `/api/timetable-feasibility?academicYearId=${year.yearId}`)).status);
      check('feasibility: 30 requests are served, the 31st is 429', f.slice(0, 30).every((s) => s < 300) && f[30] === 429, f.join());
      const fb = await call(tokB, 'GET', `/api/timetable-feasibility?academicYearId=${year.yearId}`);
      check('...school B is not affected by school A\'s feasibility use (and still cannot see A\'s year: 4xx, not 429)', fb.status !== 429 && fb.status >= 400, String(fb.status));
      const fa2 = await call(tokA2, 'GET', `/api/timetable-feasibility?academicYearId=${year.yearId}`);
      check('...a second admin of school A shares the school\'s allowance (429)', fa2.status === 429);

      // auto-assign: 20 per school per 5 minutes, both endpoints share it
      const aa: number[] = [];
      for (let i = 0; i < 21; i++) aa.push((await call(tokA, 'POST', '/api/substitutions/auto-assign', {})).status);
      check('auto-assign: 20 runs are served, the 21st is 429', aa.slice(0, 20).every((s) => s === 200) && aa[20] === 429, aa.join());
      const clearedAA = await call(tokB, 'POST', '/api/substitutions/auto-assign', {});
      check('...another school is not affected', clearedAA.status === 200, String(clearedAA.status));

      // generation: failed requests (unknown year, 404) do not consume, and a school may retry
      await clearCounters();
      const gf: number[] = [];
      for (let i = 0; i < 9; i++) gf.push((await call(tokA, 'POST', '/api/timetable-generations', { academicYearId: '00000000-0000-4000-8000-0000000000aa' })).status);
      check('generation: 9 requests for an unknown year are all answered 404 (none was counted, none got 429)', gf.every((s) => s === 404), gf.join());
      const gb = await call(tokA, 'POST', '/api/timetable-generations', { academicYearId: 'not-a-uuid' });
      check('...an invalid body is 400 and is not counted either', gb.status === 400);

      // clone of an unknown version: 404 refunds; limit proven in section 1 on the limiter; the route is wired:
      const cl: number[] = [];
      for (let i = 0; i < 12; i++) cl.push((await call(tokA, 'POST', '/api/timetable-versions/00000000-0000-4000-8000-0000000000bb/clone', {})).status);
      check('clone: 12 clones of an unknown version are all 404 (refused work consumes nothing)', cl.every((s) => s === 404), cl.join());

      // bulk: 30 per school per 5 minutes
      const bk: number[] = [];
      for (let i = 0; i < 31; i++) bk.push((await call(tokB, 'POST', '/api/subjects/bulk', { subjects: [{ name: `Bulk ${i}`, code: `BK${i}X` }] })).status);
      check('bulk writes: 30 are served (201), the 31st is 429 and creates nothing', bk.slice(0, 30).every((s) => s === 201) && bk[30] === 429 && (await prisma.subject.count({ where: { schoolId: B.schoolId, code: 'BK30X' } })) === 0, bk.join());
      const bkBad = await call(tokA, 'POST', '/api/subjects/bulk', { subjects: [] });
      check('...and an invalid bulk body is 400 (never counted)', bkBad.status === 400);

      // WIRING: every limited route carries its limiter. With the counter pre-exhausted, the route must answer 429 (from the limiter, before its handler)
      const exhaust = async (name: string, identity: string, count: number): Promise<void> => {
        await rawPrisma.$executeRaw`INSERT INTO "rate_limit_counters" ("key", "count", "expiresAt") VALUES (${counterKey(name, identity)}, ${count}, now() + interval '5 minutes') ON CONFLICT ("key") DO UPDATE SET "count" = ${count}, "expiresAt" = now() + interval '5 minutes'`;
      };
      await clearCounters();
      const probes: Array<[string, string, string, unknown?, string?]> = [
        ['generation-school', 'POST', '/api/timetable-generations', { academicYearId: year.yearId }],
        ['generation-admin', 'POST', '/api/timetable-generations', { academicYearId: year.yearId }, `admin:${A.adminId}`],
        ['version-clone', 'POST', '/api/timetable-versions/00000000-0000-4000-8000-0000000000bb/clone', {}],
        ['bulk-write', 'POST', '/api/teachers/bulk', { teachers: [{ name: 'X' }] }],
        ['bulk-write', 'POST', '/api/subjects/bulk', { subjects: [{ name: 'X', code: 'WIRE' }] }],
        ['bulk-write', 'POST', '/api/grades/bulk', { academicYearId: year.yearId, grades: [{ name: 'X', level: 1 }] }],
        ['bulk-write', 'PUT', `/api/curriculum/grades/${year.gradeId}`, { requirements: [] }],
        ['bulk-write', 'POST', '/api/curriculum/copy', { fromGradeId: year.gradeId, toGradeId: year.gradeId }],
        ['auto-assign', 'POST', '/api/teacher-absences/00000000-0000-4000-8000-0000000000cc/auto-assign', {}],
        ['auto-assign', 'POST', '/api/substitutions/auto-assign', {}],
        ['feasibility', 'GET', `/api/timetable-feasibility?academicYearId=${year.yearId}`],
      ];
      const notWired: string[] = [];
      for (const [name, method, url, payload, identity] of probes) {
        await clearCounters();
        await exhaust(name, identity ?? `school:${A.schoolId}`, 1_000);
        const r = await call(tokA, method, url, payload);
        if (r.status !== 429 || r.text !== BODY429) notWired.push(`${method} ${url.split('?')[0]!.replace(/[0-9a-f-]{36}/g, ':id')} (${name}) -> ${r.status}`);
      }
      check(`all ${probes.length} limited routes are wired to their limiter (429 with the exact body when the counter is exhausted)`, notWired.length === 0, notWired.join(' | '));
    }

    // ===========================================================================================================
    section('3. Auto-assign date range');
    {
      await clearCounters();
      const ok = await call(tokA, 'POST', '/api/substitutions/auto-assign', { from: '2030-01-01', to: '2030-12-31' });
      check('a range of 365 days is accepted', ok.status === 200, `${ok.status} ${ok.text.slice(0, 200)}`);
      const edge = await call(tokA, 'POST', '/api/substitutions/auto-assign', { from: '2030-01-01', to: '2031-01-01' });
      check('a range of 366 days (the maximum of one absence) is accepted', edge.status === 200, String(edge.status));
      const big = await call(tokA, 'POST', '/api/substitutions/auto-assign', { from: '2030-01-01', to: '2031-01-02' });
      check('a range of 367 days is refused (400) before any work', big.status === 400 && /at most 366/.test(big.text), `${big.status} ${big.text}`);
      const huge = await call(tokA, 'POST', '/api/substitutions/auto-assign', { from: '1900-01-01', to: '9999-12-31' });
      check('1900..9999 is refused (400)', huge.status === 400);
      const counted = await call(tokA, 'POST', '/api/substitutions/auto-assign', {});
      check('refused ranges consumed nothing (the endpoint still works)', counted.status === 200);
    }
  } finally {
    await clearCounters().catch(() => undefined);
    await app.close();
    for (const w of worlds) await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
