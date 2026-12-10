// B-6 end to end: a REAL login and a REAL logout (database sessions) through the real app, under three environments:
//   relaxed (development / test), production, and an UNSET NODE_ENV (must behave as production).
// Checks Secure, SameSite, HttpOnly and Path on the cookie that login SETS and the cookie that logout CLEARS, and that logout really ends the session.
// Database: only the disposable e2e database, only through e2e.sh exec. Creates one school + admin and deletes it again.
//   bash e2e/dashboard/e2e.sh exec npx tsx test-session-cookie-flow.ts
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { hashPassword } from './src/utils/password.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const PASSWORD = 'Flow#Pass-2031';

const cookieLine = (h: unknown): string => (Array.isArray(h) ? h.join('|') : String(h ?? ''));
const has = (line: string, re: RegExp): boolean => re.test(line);

async function flow(label: string, nodeEnv: string | undefined, ip: string, schoolId: string, email: string, expect: { secure: boolean; sameSite: 'Strict' | 'Lax' }): Promise<void> {
  const saved = process.env.NODE_ENV; // the controller reads NODE_ENV when it answers
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
  const app = await buildApp({ env: { NODE_ENV: nodeEnv, COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent' } });
  try {
    console.log(`\n── ${label} ──`);
    const login = await app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: ip, payload: { schoolId, email, password: PASSWORD } });
    const set = cookieLine(login.headers['set-cookie']);
    check('login succeeds (200) and sets the session cookie', login.statusCode === 200 && /^session_token=[^;]+;/.test(set), `${login.statusCode} ${login.body.slice(0, 120)}`);
    check('login cookie: HttpOnly, Path=/ and a Max-Age', has(set, /HttpOnly/i) && has(set, /Path=\//) && has(set, /Max-Age=\d+/i), set.replace(/session_token=[^;]+/, 'session_token=…'));
    check(`login cookie: ${expect.secure ? 'Secure' : 'NOT Secure'}, SameSite=${expect.sameSite}`, has(set, /;\s*Secure/i) === expect.secure && has(set, new RegExp(`SameSite=${expect.sameSite}`, 'i')), set.replace(/session_token=[^;]+/, 'session_token=…'));
    const token = /session_token=([^;]+)/.exec(set)?.[1] ?? '';

    const me = await app.inject({ method: 'GET', url: '/api/admin/me', remoteAddress: ip, headers: { cookie: `session_token=${token}` } });
    check('the cookie authenticates (/api/admin/me is 200)', me.statusCode === 200, `${me.statusCode}`);

    const logout = await app.inject({ method: 'POST', url: '/api/admin/logout', remoteAddress: ip, headers: { cookie: `session_token=${token}` } });
    const cleared = cookieLine(logout.headers['set-cookie']);
    check('logout succeeds (200) and clears the cookie (empty value, expired)', logout.statusCode === 200 && /^session_token=;/.test(cleared) && (has(cleared, /Max-Age=0/i) || has(cleared, /Expires=Thu, 01 Jan 1970/i)), cleared);
    check(`logout cookie: Path=/, HttpOnly, ${expect.secure ? 'Secure' : 'NOT Secure'}, SameSite=${expect.sameSite}  (identical attributes to login)`, has(cleared, /Path=\//) && has(cleared, /HttpOnly/i) && has(cleared, /;\s*Secure/i) === expect.secure && has(cleared, new RegExp(`SameSite=${expect.sameSite}`, 'i')), cleared);

    const after = await app.inject({ method: 'GET', url: '/api/admin/me', remoteAddress: ip, headers: { cookie: `session_token=${token}` } });
    check('after logout the old session is dead (401), because the server-side session was deleted', after.statusCode === 401, `${after.statusCode}`);
  } finally {
    await app.close();
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
}

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);
  const stamp = Date.now();
  const school = await prisma.school.create({ data: { name: 'cookie flow test school', code: `CKFLOW_${stamp}` } });
  const email = `ckflow-${stamp}@test.local`;
  await prisma.admin.create({ data: { schoolId: school.id, name: 'Cookie Flow', email, passwordHash: await hashPassword(PASSWORD) } });
  try {
    await flow('development (relaxed)', 'development', '198.51.100.11', school.id, email, { secure: false, sameSite: 'Lax' });
    await flow('test (relaxed)', 'test', '198.51.100.12', school.id, email, { secure: false, sameSite: 'Lax' });
    await flow('production (HTTPS expected)', 'production', '198.51.100.13', school.id, email, { secure: true, sameSite: 'Strict' });
    await flow('NODE_ENV unset (treated as production)', undefined, '198.51.100.14', school.id, email, { secure: true, sameSite: 'Strict' });
    await flow('NODE_ENV=staging (not relaxed, so production-like)', 'staging', '198.51.100.15', school.id, email, { secure: true, sameSite: 'Strict' });
  } finally {
    await prisma.school.deleteMany({ where: { id: school.id, code: `CKFLOW_${stamp}` } });
    const left = await prisma.school.count({ where: { code: `CKFLOW_${stamp}` } });
    console.log(`\n  cleanup: test school removed (remaining: ${left})`);
    if (left !== 0) fail++;
    await prisma.$disconnect();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
