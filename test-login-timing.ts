// B-2: login for an UNKNOWN email must cost the same PBKDF2 work as a wrong password, and return the identical 401.
// Uses AdminService with a stub database (no queries). Run through e2e.sh exec (the service module imports the database config):
//   bash e2e/dashboard/e2e.sh exec npx tsx test-login-timing.ts
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import { type PrismaClient } from '@prisma/client';
import { AdminService } from './src/modules/admin/admin.service.js';
import { hashPassword, verifyAgainstDummyHash } from './src/utils/password.js';
import { AppError } from './src/utils/errors.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

async function timeLogin(service: AdminService, email: string, password: string): Promise<{ ms: number; status: number; message: string }> {
  const start = process.hrtime.bigint();
  try {
    await service.loginAdmin({ schoolId: '00000000-0000-4000-8000-000000000000', email, password });
    return { ms: 0, status: 200, message: '' };
  } catch (e) {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    return { ms, status: e instanceof AppError ? e.statusCode : 500, message: (e as Error).message };
  }
}

async function main(): Promise<void> {
  const realHash = await hashPassword('the-real-password');
  let lookups = 0;
  const stub = {
    admin: {
      findUnique: async (args: { where: { schoolId_email: { email: string } } }) => {
        lookups++;
        return args.where.schoolId_email.email === 'known@example.com'
          ? { id: 'a', schoolId: 's', name: 'N', email: 'known@example.com', passwordHash: realHash, school: { status: 'ACTIVE' } } // an ACTIVE school: access control fails closed for a school record without a status
          : null;
      },
    },
    adminSession: { create: async () => ({}) },
  } as unknown as PrismaClient;
  const service = new AdminService(stub);

  console.log('\n── behaviour ──');
  const warm = await timeLogin(service, 'known@example.com', 'wrong');
  check('warm-up: wrong password for a known email is 401', warm.status === 401);
  const unknown = await timeLogin(service, 'nobody@example.com', 'wrong');
  const wrong = await timeLogin(service, 'known@example.com', 'wrong');
  check('unknown email → 401 "Invalid email or password"', unknown.status === 401 && unknown.message === 'Invalid email or password', unknown.message);
  check('unknown email and wrong password return the IDENTICAL status and message', unknown.status === wrong.status && unknown.message === wrong.message);
  const ok = await service.loginAdmin({ schoolId: 's', email: 'known@example.com', password: 'the-real-password' });
  check('correct credentials still log in (a session token is returned)', typeof ok.sessionToken === 'string' && ok.sessionToken.length > 10);
  check('verifyAgainstDummyHash resolves without throwing', (await verifyAgainstDummyHash('x').then(() => true, () => false)));

  console.log('\n── timing (median of 7) ──');
  const unknownMs: number[] = [];
  const wrongMs: number[] = [];
  for (let i = 0; i < 7; i++) {
    unknownMs.push((await timeLogin(service, `nobody${i}@example.com`, 'wrong-password')).ms);
    wrongMs.push((await timeLogin(service, 'known@example.com', 'wrong-password')).ms);
  }
  const u = median(unknownMs);
  const w = median(wrongMs);
  console.log(`    unknown email: ${u.toFixed(1)} ms   wrong password: ${w.toFixed(1)} ms`);
  check('unknown-email login does the PBKDF2 work (at least 50% of a wrong-password login; was ~2%)', u >= w * 0.5, `${u.toFixed(1)} vs ${w.toFixed(1)}`);
  check('and is not wildly slower either (at most 2x)', u <= w * 2, `${u.toFixed(1)} vs ${w.toFixed(1)}`);
  check('every login looked the admin up exactly once', lookups === 1 + 1 + 1 + 1 + 14);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
