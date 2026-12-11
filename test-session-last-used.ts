// Session lastUsedAt is written at most once per minute (no database write per authenticated request), and a logout racing the lookup is still honoured
// once the interval has passed. Run: bash e2e/dashboard/e2e.sh exec npx tsx test-session-last-used.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { adminService, LAST_USED_WRITE_INTERVAL_MS } from './src/modules/admin/admin.service.js';
import { hashPassword } from './src/utils/password.js';
import { hashSessionToken } from './src/utils/crypto.js';
import { createWorld, destroyWorld, prisma } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const w = await createWorld('LASTUSED');
  try {
    const admin = await prisma.admin.findUniqueOrThrow({ where: { id: w.adminId } });
    await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: await hashPassword('Used#Test-Pass-2031') } });
    const { sessionToken } = await adminService.loginAdmin({ schoolId: w.schoolId, email: admin.email, password: 'Used#Test-Pass-2031' });
    const row = () => prisma.adminSession.findUniqueOrThrow({ where: { sessionToken: hashSessionToken(sessionToken) } });
    check('the interval is one minute', LAST_USED_WRITE_INTERVAL_MS === 60_000);
    const t0 = (await row()).lastUsedAt.getTime();
    for (let i = 0; i < 10; i++) check(`validation ${i + 1} inside the interval succeeds`, (await adminService.validateSession(sessionToken)) !== null);
    check('10 validations inside the interval wrote nothing (lastUsedAt unchanged)', (await row()).lastUsedAt.getTime() === t0);
    const old = new Date(Date.now() - 2 * LAST_USED_WRITE_INTERVAL_MS);
    await prisma.adminSession.updateMany({ where: { sessionToken: hashSessionToken(sessionToken) }, data: { lastUsedAt: old } });
    check('after the interval a validation succeeds and refreshes lastUsedAt', (await adminService.validateSession(sessionToken)) !== null && (await row()).lastUsedAt.getTime() > old.getTime() + LAST_USED_WRITE_INTERVAL_MS);
    const t1 = (await row()).lastUsedAt.getTime();
    await adminService.validateSession(sessionToken);
    check('...and the next validation does not write again', (await row()).lastUsedAt.getTime() === t1);
    // a logged-out session is invalid on the very next request (the lookup finds no row), interval or not
    await adminService.logoutAdmin(sessionToken);
    check('a logged-out session is invalid immediately', (await adminService.validateSession(sessionToken)) === null);
    // an EXPIRED session is still deleted and refused
    const second = await adminService.loginAdmin({ schoolId: w.schoolId, email: admin.email, password: 'Used#Test-Pass-2031' });
    await prisma.adminSession.updateMany({ where: { sessionToken: hashSessionToken(second.sessionToken) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    check('an expired session is refused and removed', (await adminService.validateSession(second.sessionToken)) === null && (await prisma.adminSession.count({ where: { sessionToken: hashSessionToken(second.sessionToken) } })) === 0);
  } finally {
    await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
