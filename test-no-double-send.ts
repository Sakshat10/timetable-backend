// Regression: every request is answered exactly ONCE.
//
// Before the fix, an async handler that called reply.send() and returned undefined was sent a second time by Fastify (wrapThenable saw reply.sent === false while
// the async preSerialization + onSend hooks were still running), which logged "Reply was already sent" and "Cannot write headers after they are sent".
// The client always got the correct first response, so only a log or a header-write count can show it: this test counts how many times each request's response
// head is written, over a real HTTP connection.
//
// Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-no-double-send.ts
// WRITES TO A DATABASE (a school, an administrator and owners): it refuses to run unless DATABASE_URL is the approved disposable local database.
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it runs before any database pool is created
import { type AddressInfo } from 'node:net';
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { PlatformOwnerService } from './src/modules/platform-auth/platform-owner.service.js';
import { hashPassword } from './src/utils/password.js';

process.env.NODE_ENV = 'production';
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const ADMIN_ORIGIN = 'https://admin.example.com';
const RUN = Date.now().toString(36);
const OWNER_PASSWORD = 'Owner#Pass-2031-xY';
const A = (Math.random() * 200 | 0) + 20;
const B = (Math.random() * 250 | 0) + 1;
let ipN = 0;
const nextIp = (): string => { ipN++; return `198.${A}.${B}.${ipN}`; };
const env = { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: 'https://school.example.com', PLATFORM_ADMIN_URL: ADMIN_ORIGIN, TRUST_PROXY: 'loopback' };

async function main(): Promise<void> {
  const service = new PlatformOwnerService(prisma);
  const emails: string[] = [];
  const newOwner = async (label: string, active = true): Promise<string> => {
    const email = `nds-${label}-${RUN}@test.local`;
    const r = await service.createOwner({ name: `Owner ${label}`, email, password: OWNER_PASSWORD });
    if (!r.ok) throw new Error('could not create test owner');
    emails.push(email);
    if (!active) await prisma.platformOwner.update({ where: { id: r.owner.id }, data: { isActive: false } });
    return email;
  };
  const school = await prisma.school.create({ data: { name: 'no double send school', code: `NDS_${RUN}` } });
  const schoolEmail = `nds-school-${RUN}@test.local`;
  await prisma.admin.create({ data: { schoolId: school.id, name: 'School Admin', email: schoolEmail, passwordHash: await hashPassword('Flow#Pass-2031') } });

  const app = await buildApp({ env });
  // Count every attempt to write a response head, per request. A second attempt (even one that throws) is a double send.
  const attempts = new Map<string, { writes: number; threw: number }>();
  app.addHook('onRequest', (request, reply, done) => {
    const record = { writes: 0, threw: 0 };
    attempts.set(request.id, record);
    const original = reply.raw.writeHead.bind(reply.raw);
    (reply.raw as unknown as { writeHead: (...a: unknown[]) => unknown }).writeHead = (...args: unknown[]) => {
      record.writes++;
      try { return (original as (...a: unknown[]) => unknown)(...args); } catch (e) { record.threw++; throw e; }
    };
    done();
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  const call = async (method: string, path: string, opts: { body?: unknown; ip?: string; cookie?: string; origin?: boolean } = {}) => {
    const headers: Record<string, string> = { 'x-forwarded-for': opts.ip ?? nextIp() };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.origin !== false && method !== 'GET') headers.origin = ADMIN_ORIGIN;
    const res = await fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await res.text();
    return { status: res.status, text, setCookie: res.headers.getSetCookie() };
  };
  // the count is complete only after the response has been written: give the event loop a moment, then read it
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 150));
  const only = (label: string, status: number, got: number): void => check(`${label} -> ${status}`, got === status, `got ${got}`);

  const login = '/api/platform/auth/login';
  const email = await newOwner('main');
  const inactive = await newOwner('inactive', false);

  try {
    console.log('\n── owner login: every outcome ──');
    only('unknown email', 401, (await call('POST', login, { body: { email: `nobody-${RUN}@test.local`, password: 'Wrong#Password-9-zz' } })).status);
    only('wrong password', 401, (await call('POST', login, { body: { email, password: 'Wrong#Password-9-zz' } })).status);
    only('inactive owner', 401, (await call('POST', login, { body: { email: inactive, password: OWNER_PASSWORD } })).status);
    only('invalid body', 400, (await call('POST', login, { body: { email: 'not-an-email', password: '' } })).status);
    const ok = await call('POST', login, { body: { email, password: OWNER_PASSWORD } });
    only('success', 200, ok.status);
    const cookie = ok.setCookie.map((c) => c.split(';')[0]).join('; ');

    const floodIp = nextIp();
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await call('POST', login, { ip: floodIp, body: { email: `flood-${i}-${RUN}@test.local`, password: 'Wrong#Password-9-zz' } })).status;
    only('rate-limited (12th failure from one address)', 429, last);

    console.log('\n── other owner routes ──');
    only('GET /me', 200, (await call('GET', '/api/platform/auth/me', { cookie })).status);
    only('GET /analytics (ownerHandler route)', 200, (await call('GET', '/api/platform/analytics', { cookie })).status);
    only('GET /health (ownerHandler route)', 200, (await call('GET', '/api/platform/health', { cookie })).status);
    only('GET /schools?limit=1', 200, (await call('GET', '/api/platform/schools?limit=1', { cookie })).status);
    only('POST /logout', 200, (await call('POST', '/api/platform/auth/logout', { cookie })).status);
    only('GET /me after logout', 401, (await call('GET', '/api/platform/auth/me', { cookie })).status);

    console.log('\n── school routes (same pattern, same bug) ──');
    only('school login, wrong password', 401, (await call('POST', '/api/admin/login', { origin: false, body: { schoolId: school.id, email: schoolEmail, password: 'Wrong#Password-9-zz' } })).status);
    only('school login, success', 200, (await call('POST', '/api/admin/login', { origin: false, body: { schoolId: school.id, email: schoolEmail, password: 'Flow#Pass-2031' } })).status);
    only('public GET /health', 200, (await call('GET', '/health')).status);

    await settle();
    console.log('\n── exactly one response head per request ──');
    const total = attempts.size;
    const multiple = [...attempts.values()].filter((r) => r.writes !== 1);
    const threw = [...attempts.values()].filter((r) => r.threw > 0);
    check(`${total} requests were observed`, total >= 16);
    check('every request wrote its response head exactly once', multiple.length === 0, `${multiple.length} request(s) wrote it ${multiple.map((r) => r.writes).join(',')} times`);
    check('no write of a response head failed (ERR_HTTP_HEADERS_SENT)', threw.length === 0, `${threw.length} failed`);
  } finally {
    await app.close();
    await prisma.platformOwnerSession.deleteMany({ where: { owner: { email: { in: emails } } } });
    await prisma.platformOwner.deleteMany({ where: { email: { in: emails } } });
    await prisma.admin.deleteMany({ where: { schoolId: school.id } });
    await prisma.school.delete({ where: { id: school.id } });
    await prisma.$disconnect();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
