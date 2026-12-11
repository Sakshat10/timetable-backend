// Phase 5D: rate limits of the platform owner's own operations. Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-owner-rate-limits.ts
//
//   A  the thresholds are the documented constants (a change must be deliberate and shows up here)
//   B  every limiter, under a CONCURRENT burst against the real PostgreSQL counters: exactly `max` requests pass and the rest are 429 with Retry-After
//   C  isolation: per owner, per namespace, unauthenticated requests consume nothing, school login / owner login counters are never touched, two API instances share counters
//   D  a refused request never runs its handler; a store outage fails CLOSED (503) and the handler does not run; the window ends
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { setDefaultRateLimitStore } from './src/middleware/rate-limit.distributed.js';
import { OWNER_LIMITS } from './src/middleware/owner-rate-limits.js';
import { hashPassword } from './src/utils/password.js';
import { MemoryRateLimitStore } from './test-fixtures/memory-rate-limit-store.js';
import { OWNER_OPERATION_LIMITERS, resetOwnerOperationLimits } from './test-fixtures/owner-limit-reset.js';
import { ADMIN_ORIGIN, NEW_OWNER_PASSWORD, OWNER_PASSWORD, appEnv, makeOwner, makeSession, ownerHeaders, runId } from './test-fixtures/owner-test-kit.js';

process.env.NODE_ENV = 'production';
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const RUN = runId();
const UUID0 = '00000000-0000-4000-8000-000000000000';
const WRONG = 'Wrong#Password-9-zz';

type App = Awaited<ReturnType<typeof buildApp>>;
interface Probe { key: keyof typeof OWNER_LIMITS; limit: { name: string; max: number; windowMs: number }; send: (app: App, token: string) => ReturnType<App['inject']>; expect: number }

/** One CHEAP request per limiter: it passes the limiter and is then refused by validation or as "not found", so a burst of hundreds does no real work. */
const probes: Probe[] = [
  { key: 'schoolCreate', limit: OWNER_LIMITS.schoolCreate, expect: 400, send: (app, t) => app.inject({ method: 'POST', url: '/api/platform/schools', headers: ownerHeaders(t), payload: {} }) },
  { key: 'schoolState', limit: OWNER_LIMITS.schoolState, expect: 404, send: (app, t) => app.inject({ method: 'PATCH', url: `/api/platform/schools/${UUID0}/suspend`, headers: ownerHeaders(t) }) },
  { key: 'subscriptionChange', limit: OWNER_LIMITS.subscriptionChange, expect: 404, send: (app, t) => app.inject({ method: 'PATCH', url: `/api/platform/schools/${UUID0}/subscription`, headers: ownerHeaders(t), payload: { plan: 'STANDARD' } }) },
  { key: 'adminState', limit: OWNER_LIMITS.adminState, expect: 404, send: (app, t) => app.inject({ method: 'PATCH', url: `/api/platform/schools/${UUID0}/admins/${UUID0}/deactivate`, headers: ownerHeaders(t) }) },
  { key: 'adminReset', limit: OWNER_LIMITS.adminReset, expect: 404, send: (app, t) => app.inject({ method: 'POST', url: `/api/platform/schools/${UUID0}/admins/${UUID0}/reset-password`, headers: ownerHeaders(t) }) },
  { key: 'invitation', limit: OWNER_LIMITS.invitation, expect: 404, send: (app, t) => app.inject({ method: 'POST', url: `/api/platform/schools/${UUID0}/registration-invitation`, headers: ownerHeaders(t) }) },
  { key: 'passwordChange', limit: OWNER_LIMITS.passwordChange, expect: 400, send: (app, t) => app.inject({ method: 'POST', url: '/api/platform/auth/change-password', headers: ownerHeaders(t), payload: { currentPassword: WRONG, newPassword: NEW_OWNER_PASSWORD } }) },
  { key: 'read', limit: OWNER_LIMITS.read, expect: 404, send: (app, t) => app.inject({ method: 'GET', url: `/api/platform/schools/${UUID0}`, headers: ownerHeaders(t) }) },
];

async function main(): Promise<void> {
  const dbName = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!dbName.includes('e2e_test')) throw new Error(`Refusing to run: database "${dbName}" is not the disposable e2e database`);

  const app = await buildApp({ env: appEnv });
  const app2 = await buildApp({ env: appEnv }); // a second API instance over the same database
  const ownerIds: string[] = [];
  const schoolIds: string[] = [];
  const newOwner = async (label: string) => {
    const o = await makeOwner(prisma, label, RUN);
    ownerIds.push(o.id);
    return { ...o, token: await makeSession(prisma, o.id) };
  };
  const nonOwnerKeys = async () => (await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM rate_limit_counters WHERE "key" !~ '^owner-'`)[0]!.n;

  const nonOwnerBefore = await nonOwnerKeys();
  try {
    // ===================================================================================================================
    section('A. the thresholds');
    check('the namespaces are exactly the eight documented ones, each distinct', JSON.stringify(Object.values(OWNER_LIMITS).map((l) => l.name).sort()) === JSON.stringify([...OWNER_OPERATION_LIMITERS].sort()) && new Set(Object.values(OWNER_LIMITS).map((l) => l.name)).size === 8);
    check('school create 10/hour, school state 30/hour, subscription change 60/hour, admin state 30/hour, admin reset 10/hour, password change 5/15 min, reads 300/min',
      OWNER_LIMITS.schoolCreate.max === 10 && OWNER_LIMITS.schoolCreate.windowMs === 3_600_000 && OWNER_LIMITS.schoolState.max === 30 && OWNER_LIMITS.schoolState.windowMs === 3_600_000
      && OWNER_LIMITS.subscriptionChange.max === 60 && OWNER_LIMITS.subscriptionChange.windowMs === 3_600_000 && OWNER_LIMITS.adminState.max === 30 && OWNER_LIMITS.adminState.windowMs === 3_600_000
      && OWNER_LIMITS.adminReset.max === 10 && OWNER_LIMITS.adminReset.windowMs === 3_600_000 && OWNER_LIMITS.passwordChange.max === 5 && OWNER_LIMITS.passwordChange.windowMs === 900_000
      && OWNER_LIMITS.read.max === 300 && OWNER_LIMITS.read.windowMs === 60_000);

    // ===================================================================================================================
    section('B. every limiter under a concurrent burst (real PostgreSQL counters)');
    for (const p of probes) {
      const owner = await newOwner(`b-${p.key}`);
      const extra = 7;
      // The counter store admits 8 operations at a time and queues at most 256 more (rate-limit.store.ts); beyond that it sheds load with a 503 (fail closed, by design). The
      // 300-a-minute read limit is therefore driven in concurrent WAVES of 60 so that the test measures the limit and not the load-shedding (which has its own test).
      const total = p.limit.max + extra;
      const wave = 60;
      const results: Awaited<ReturnType<Probe['send']>>[] = [];
      for (let sent = 0; sent < total; sent += wave) results.push(...await Promise.all(Array.from({ length: Math.min(wave, total - sent) }, () => p.send(app, owner.token))));
      const limited = results.filter((r) => r.statusCode === 429);
      const passed = results.filter((r) => r.statusCode !== 429);
      const retry = Number(limited[0]?.headers['retry-after']);
      check(`${p.limit.name}: ${total} ${total > wave ? 'requests (concurrent waves)' : 'CONCURRENT requests'} → exactly ${p.limit.max} reach the handler (all ${p.expect}), ${extra} are 429`,
        passed.length === p.limit.max && limited.length === extra && passed.every((r) => r.statusCode === p.expect), `passed=${passed.length} limited=${limited.length} statuses=${[...new Set(results.map((r) => r.statusCode))].join()}`);
      check(`...every 429 carries Retry-After within the window (1..${p.limit.windowMs / 1000} s) and the standard error envelope, and no 503 appeared`,
        limited.every((r) => { const n = Number(r.headers['retry-after']); return Number.isInteger(n) && n >= 1 && n <= p.limit.windowMs / 1000 && r.json().success === false; }) && retry >= 1 && !results.some((r) => r.statusCode === 503));
      const again = await p.send(app, owner.token);
      check('...and the next request in the same window is STILL 429 (the allowance does not leak back)', again.statusCode === 429);
    }

    // ===================================================================================================================
    section('C. isolation');
    {
      const a = await newOwner('c-a');
      const b = await newOwner('c-b');
      const state = probes.find((p) => p.key === 'schoolState')!;
      const read = probes.find((p) => p.key === 'read')!;
      for (let i = 0; i < state.limit.max; i++) await state.send(app, a.token);
      check('owner A has used up school-state changes: the next one is 429', (await state.send(app, a.token)).statusCode === 429);
      check('...owner B is unaffected (the limit is per OWNER, not shared)', (await state.send(app, b.token)).statusCode === 404);
      check('...and owner A\'s other namespaces are unaffected (reads and subscription changes still pass)', (await read.send(app, a.token)).statusCode === 404 && (await probes.find((p) => p.key === 'subscriptionChange')!.send(app, a.token)).statusCode === 404);

      // two instances share the SAME counters: alternate the burst between them
      const c = await newOwner('c-shared');
      const burst = await Promise.all(Array.from({ length: state.limit.max + 6 }, (_, i) => state.send(i % 2 === 0 ? app : app2, c.token)));
      check('TWO API INSTANCES share the counters: a burst split across both still lets exactly `max` through', burst.filter((r) => r.statusCode !== 429).length === state.limit.max && burst.filter((r) => r.statusCode === 429).length === 6);

      // namespaces touched, with a recording store
      const mem = new MemoryRateLimitStore();
      setDefaultRateLimitStore(mem);
      const d = await newOwner('c-keys');
      for (const p of probes) await p.send(app, d.token);
      const keys = [...new Set(mem.hitKeys.map((k) => k.split(':')[0]))].sort();
      check('every owner request touches ONLY its own owner-* namespace (never the school login, school registration or owner login counters)', JSON.stringify(keys) === JSON.stringify([...OWNER_OPERATION_LIMITERS].sort()), keys.join());
      check('...and the stored key is a keyed hash of the owner id (neither the id nor anything else readable)', mem.hitKeys.every((k) => /^owner-[a-z-]+:[0-9a-f]{32,}$/.test(k) && !k.includes(d.id)));

      // unauthenticated requests consume nothing
      const before = mem.hitKeys.length;
      const anon = await Promise.all(probes.map((p) => p.send(app, 'not-a-session-token')));
      const noCookie = await app.inject({ method: 'PATCH', url: `/api/platform/schools/${UUID0}/suspend`, headers: { origin: ADMIN_ORIGIN } });
      check('unauthenticated and bad-session requests are 401 and consume NO allowance (nobody can use up an owner\'s allowance without being that owner)', anon.every((r) => r.statusCode === 401) && noCookie.statusCode === 401 && mem.hitKeys.length === before);
      setDefaultRateLimitStore(undefined);
    }

    // ===================================================================================================================
    section('D. refusals never run the handler; fail closed; the window ends');
    {
      // a real school and administrator, to prove the handler did not run
      const school = await prisma.school.create({ data: { name: `Rate School ${RUN}`, code: `RATE-${RUN}` } });
      schoolIds.push(school.id);
      const passwordHash = await hashPassword('Admin#Pass-4410-kL');
      const admin = await prisma.admin.create({ data: { schoolId: school.id, name: 'Rate Admin', email: `rate-admin-${RUN}@test.local`.toLowerCase(), passwordHash } });
      const adminSession = await prisma.adminSession.create({ data: { adminId: admin.id, sessionToken: `rate-${RUN}`, expiresAt: new Date(Date.now() + 3_600_000) } });
      const resetUrl = `/api/platform/schools/${school.id}/admins/${admin.id}/reset-password`;
      const state = async () => { const r = await prisma.admin.findUnique({ where: { id: admin.id } }); const s = await prisma.adminSession.count({ where: { id: adminSession.id } }); return `${r!.passwordHash}|${r!.mustChangePassword}|${s}`; };
      const before = await state();

      // 429: exhaust the reset allowance with requests that do not touch this admin, then ask for THIS one
      const o = await newOwner('d-reset');
      const reset = probes.find((p) => p.key === 'adminReset')!;
      for (let i = 0; i < reset.limit.max; i++) await reset.send(app, o.token);
      const refused = await app.inject({ method: 'POST', url: resetUrl, headers: ownerHeaders(o.token) });
      check('over the limit, reset-password is 429 with Retry-After and does NOT run: the administrator\'s password hash, flag and session are untouched', refused.statusCode === 429 && !!refused.headers['retry-after'] && (await state()) === before && !refused.body.includes('temporaryPassword'));

      // the same call within the allowance does run (control: the check above is not vacuous)
      const o2 = await newOwner('d-reset-ok');
      const ok = await app.inject({ method: 'POST', url: resetUrl, headers: ownerHeaders(o2.token) });
      check('control: within the allowance the same request DOES run (200, new temporary password, session revoked)', ok.statusCode === 200 && typeof ok.json().data.temporaryPassword === 'string' && (await state()) !== before);

      // 503: store outage fails closed and the handler does not run
      const o3 = await newOwner('d-outage');
      const mem = new MemoryRateLimitStore();
      setDefaultRateLimitStore(mem);
      mem.failWhen = (_op, key) => key.startsWith('owner-');
      const stateBeforeOutage = await state();
      const down = await app.inject({ method: 'POST', url: resetUrl, headers: ownerHeaders(o3.token) });
      const downCreate = await app.inject({ method: 'POST', url: '/api/platform/schools', headers: ownerHeaders(o3.token), payload: { schoolName: `Outage ${RUN}`, shortCode: `OUT-${RUN}`, schoolType: 'SECONDARY', subscriptionPlan: 'STANDARD', subscriptionStartDate: '2020-01-01', subscriptionEndDate: '2099-01-01' } });
      const downRead = await app.inject({ method: 'GET', url: `/api/platform/schools/${UUID0}`, headers: ownerHeaders(o3.token) });
      const downPw = await app.inject({ method: 'POST', url: '/api/platform/auth/change-password', headers: ownerHeaders(o3.token), payload: { currentPassword: OWNER_PASSWORD, newPassword: NEW_OWNER_PASSWORD } });
      const created = await prisma.school.count({ where: { code: { startsWith: `OUT-${RUN}`, mode: 'insensitive' } } });
      const stillOwner = await prisma.platformOwner.findUnique({ where: { id: o3.id } });
      check('STORE OUTAGE FAILS CLOSED: reset-password, school creation, a read and the owner password change are all 503 with Retry-After (never waved through)', [down, downCreate, downRead, downPw].every((r) => r.statusCode === 503 && !!r.headers['retry-after']), [down, downCreate, downRead, downPw].map((r) => r.statusCode).join());
      check('...none of the handlers ran: the administrator is unchanged, no school was created, the owner\'s password did not change and its sessions are intact',
        (await state()) === stateBeforeOutage && created === 0 && stillOwner!.passwordChangedAt === null && (await prisma.platformOwnerSession.count({ where: { ownerId: o3.id, revokedAt: null } })) === 1);
      check('...the 503 body is generic (no connection details, no key, no internals)', !/ECONNREFUSED|owner-|postgres|rate_limit/i.test(down.body + downRead.body));
      mem.failWhen = null;
      check('...and service resumes as soon as the store is back', (await app.inject({ method: 'GET', url: `/api/platform/schools/${UUID0}`, headers: ownerHeaders(o3.token) })).statusCode === 404);

      // the window ends (injected clock)
      const o4 = await newOwner('d-window');
      const pw = probes.find((p) => p.key === 'passwordChange')!;
      for (let i = 0; i < pw.limit.max; i++) await pw.send(app, o4.token);
      const blocked = await pw.send(app, o4.token);
      mem.advance(pw.limit.windowMs - 1_000);
      const stillBlocked = await pw.send(app, o4.token);
      mem.advance(2_000);
      const reopened = await pw.send(app, o4.token);
      check('the password-change window is FIXED at 15 minutes: blocked until it ends (Retry-After shrinks), allowed again after', blocked.statusCode === 429 && stillBlocked.statusCode === 429 && Number(stillBlocked.headers['retry-after']) <= 1 && Number(blocked.headers['retry-after']) > 800 && reopened.statusCode === 400);
      setDefaultRateLimitStore(undefined);

      // the school-side limiters are untouched by everything above
      check('nothing in this whole run created or changed a non-owner counter row (school login and registration throttles are not affected by the owner limiters)', (await nonOwnerKeys()) === nonOwnerBefore);
    }
  } finally {
    setDefaultRateLimitStore(undefined);
    await app.close().catch(() => undefined);
    await app2.close().catch(() => undefined);
    await resetOwnerOperationLimits(prisma).catch(() => undefined);
    await prisma.platformOwner.deleteMany({ where: { id: { in: ownerIds } } }).catch(() => undefined);
    await prisma.school.deleteMany({ where: { id: { in: schoolIds } } }).catch(() => undefined);
  }
}

main()
  .catch((error) => { fail++; console.log(`  ✗ FAIL unexpected error — ${error instanceof Error ? error.stack ?? error.message : String(error)}`); })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
    console.log(`\nRESULT: pass=${pass} fail=${fail}`);
    process.exit(fail === 0 ? 0 : 1);
  });
