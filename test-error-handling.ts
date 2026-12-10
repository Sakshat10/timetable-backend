// B-4: (1) 5xx errors never echo their message, in the standard envelope; the detail is logged server-side only.
//      (2) existing 404 and 4xx response shapes are UNCHANGED.
//      (3) a session deleted concurrently (logout racing validation) is an invalid session, not a P2025 500.
// No database queries: the app is built in memory and the session lookups use a stub. Run through e2e.sh exec:
//   bash e2e/dashboard/e2e.sh exec npx tsx test-error-handling.ts
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import { Prisma, type PrismaClient } from '@prisma/client';
import { buildApp } from './src/app.js';
import { AdminService, adminService } from './src/modules/admin/admin.service.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const GENERIC = '{"success":false,"message":"An unexpected error occurred"}';
const LEAK = /secret|invocation|\/src\/|\.ts:\d+|P\d{4}/i;

const p2025 = (): Error => new Prisma.PrismaClientKnownRequestError('No record was found for an update.', { code: 'P2025', clientVersion: 'test' });

async function main(): Promise<void> {
  const logLines: string[] = [];
  const app = await buildApp({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' } });
  // Record what the server logs for each request (pino writes to the file descriptor, so wrap the request logger instead).
  app.addHook('onRequest', async (request) => {
    const logError = request.log.error.bind(request.log) as (...a: unknown[]) => void;
    (request.log as unknown as { error: (...a: unknown[]) => void }).error = (...a: unknown[]) => {
      logLines.push(a.map((x) => (x && typeof x === 'object' && 'err' in x ? String((x as { err: Error }).err?.message) : String(x))).join(' '));
      logError(...a);
    };
  });

  app.get('/__boom', { config: { public: true } }, async () => { throw new Error('boom secret /src/x.ts:1'); });
  app.get('/__502', { config: { public: true } }, async () => { const e = new Error('upstream secret detail') as Error & { statusCode: number }; e.statusCode = 502; throw e; });
  app.get('/__422', { config: { public: true } }, async () => { const e = new Error('custom 4xx message') as Error & { statusCode: number; code: string }; e.statusCode = 422; e.code = 'CUSTOM'; throw e; });
  const original = adminService.validateSession.bind(adminService);
  (adminService as unknown as { validateSession: () => Promise<never> }).validateSession = async () => {
    throw new Error('Invalid `this.db.adminSession.findUnique()` invocation in /src/modules/admin/admin.service.ts:132:48');
  };

  const send = (opts: Parameters<typeof app.inject>[0]) => app.inject(opts);
  const json = { 'content-type': 'application/json' };

  try {
    console.log('\n── 5xx responses are sanitised ──');
    {
      const boom = await send({ method: 'GET', url: '/__boom' });
      check('a thrown Error → 500 with the standard generic envelope and nothing else', boom.statusCode === 500 && boom.body === GENERIC, boom.body);
      const bad = await send({ method: 'GET', url: '/__502' });
      check('a thrown error with statusCode 502 keeps its status, with the generic body', bad.statusCode === 502 && bad.body === GENERIC, bad.body);
      const me = await send({ method: 'GET', url: '/api/admin/me', headers: { cookie: 'session_token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } });
      check('session validation failing (database outage) on an authenticated route → generic 500, no Prisma message or file path', me.statusCode === 500 && me.body === GENERIC && !LEAK.test(me.body), me.body);
      const teachers = await send({ method: 'GET', url: '/api/teachers', headers: { cookie: 'session_token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } });
      check('the same on another authenticated route (/api/teachers)', teachers.statusCode === 500 && teachers.body === GENERIC, teachers.body);
      check('responses are JSON', String(me.headers['content-type']).startsWith('application/json'));
    }

    console.log('\n── existing 4xx and 404 shapes are unchanged ──');
    {
      const nf = await send({ method: 'GET', url: '/nope' });
      check('404 keeps Fastify\'s own shape', nf.statusCode === 404 && nf.body === '{"message":"Route GET:/nope not found","error":"Not Found","statusCode":404}', nf.body);
      const mal = await send({ method: 'POST', url: '/api/admin/login', headers: json, payload: '{bad' });
      check('malformed JSON → 400 with Fastify\'s shape', mal.statusCode === 400 && mal.body === `{"statusCode":400,"code":"FST_ERR_CTP_INVALID_JSON_BODY","error":"Bad Request","message":"Body is not valid JSON but content-type is set to 'application/json'"}`, mal.body);
      const big = await send({ method: 'POST', url: '/api/admin/login', headers: json, payload: JSON.stringify({ a: 'x'.repeat(1_100_000) }) });
      check('oversized body → 413 with Fastify\'s shape', big.statusCode === 413 && big.body === '{"statusCode":413,"code":"FST_ERR_CTP_BODY_TOO_LARGE","error":"Payload Too Large","message":"Request body is too large"}', big.body);
      const ct = await send({ method: 'POST', url: '/api/admin/login', headers: { 'content-type': 'text/weird' }, payload: 'x' });
      check('unsupported media type → 415 with Fastify\'s shape', ct.statusCode === 415 && ct.body === '{"statusCode":415,"code":"FST_ERR_CTP_INVALID_MEDIA_TYPE","error":"Unsupported Media Type","message":"Unsupported Media Type"}', ct.body);
      const c422 = await send({ method: 'GET', url: '/__422' });
      check('a thrown 4xx keeps its own message and shape', c422.statusCode === 422 && c422.body === '{"statusCode":422,"code":"CUSTOM","error":"Unprocessable Entity","message":"custom 4xx message"}', c422.body);
      const noCookie = await send({ method: 'GET', url: '/api/admin/me' });
      check('no cookie → the existing 401 envelope', noCookie.statusCode === 401 && noCookie.body === '{"success":false,"message":"Authentication required"}', noCookie.body);
    }

    console.log('\n── the real error stays in the server log ──');
    {
      logLines.length = 0;
      await send({ method: 'GET', url: '/__boom' });
      check('the original message is logged server-side', logLines.join('').includes('boom secret'));
    }
  } finally {
    (adminService as unknown as { validateSession: unknown }).validateSession = original;
    await app.close();
  }

  console.log('\n── session validation race ──');
  {
    const future = new Date(Date.now() + 3_600_000);
    const past = new Date(Date.now() - 3_600_000);
    const admin = { id: 'a', schoolId: 's', email: 'e@x.com', name: 'N', passwordHash: 'h', school: { status: 'ACTIVE' } }; // an ACTIVE school: access control fails closed for a school record without a status
    // Behaves like PostgreSQL: update/delete of a row that is already gone throw P2025; updateMany/deleteMany report count 0.
    const makeDb = (expiresAt: Date, rowStillThere: boolean): PrismaClient => ({
      adminSession: {
        findUnique: async () => ({ id: 'sess', adminId: 'a', expiresAt, lastUsedAt: new Date(0), admin }), // lastUsedAt long ago: the refresh (and its race with a logout) is exercised
        update: async () => { if (!rowStillThere) throw p2025(); return {}; },
        delete: async () => { if (!rowStillThere) throw p2025(); return {}; },
        updateMany: async () => ({ count: rowStillThere ? 1 : 0 }),
        deleteMany: async () => ({ count: rowStillThere ? 1 : 0 }),
      },
    }) as unknown as PrismaClient;

    const alive = await new AdminService(makeDb(future, true)).validateSession('tok');
    check('a live session still validates and returns the admin (no passwordHash)', alive !== null && alive.id === 'a' && !('passwordHash' in alive));
    const raced = await new AdminService(makeDb(future, false)).validateSession('tok').then((v) => ({ v }), (e: unknown) => ({ e }));
    check('session deleted by a concurrent logout between lookup and update → null (invalid session), not a P2025 error', 'v' in raced && raced.v === null, 'e' in raced ? String(raced.e) : '');
    const expiredRaced = await new AdminService(makeDb(past, false)).validateSession('tok').then((v) => ({ v }), (e: unknown) => ({ e }));
    check('expired session already deleted by another request → null, not a P2025 error', 'v' in expiredRaced && expiredRaced.v === null, 'e' in expiredRaced ? String(expiredRaced.e) : '');
    const expired = await new AdminService(makeDb(past, true)).validateSession('tok');
    check('an expired session is still rejected (null)', expired === null);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
