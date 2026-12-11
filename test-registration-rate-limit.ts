// The registration rate limit (security review V-1), the bounded failed-registration audit (L-1) and the operator rotation rule (L-2). NO DATABASE:
//
//   npx tsx test-registration-rate-limit.ts
//
//   A  per-school limit: enforcement, Retry-After, isolation between schools, many schools registering independently, the client address is NOT an identity
//   B  global ceiling: enforcement, no per-school counter row beyond it, a one-school flood does not drain it, recovery at the next window
//   C  concurrency: simultaneous requests against one school
//   D  no leakage: an existing and an unknown school id are treated identically; no raw id or address in any counter key
//   E  expiry and cleanup: windows end; the periodic cleanup deletes expired rows of every namespace
//   F  fail closed: store errors and a hung store answer 503 (the handler never runs)
//   G  the real POST /api/admin/register route uses this limiter (invalid codes count; malformed bodies are refused before it)
//   H  failed-registration audit: unknown schools write nothing, per-school and global caps, the suppression marker, not awaited, never throws, no secrets
//   I  operator rotation: a pending code needs the explicit flag; the command's argument parsing
//
// The shared store's atomicity across processes (one INSERT ... ON CONFLICT per hit) is unchanged and covered by the database suites
// (test-rate-limit-store.ts, test-login-throttle.ts); here an in-memory store with the same contract and a controllable clock is used.
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { buildApp } from './src/app.js';
import { counterKey, setDefaultRateLimitStore, setRateLimitKeySecret } from './src/middleware/rate-limit.distributed.js';
import {
  REGISTRATION_GLOBAL_LIMITER,
  REGISTRATION_GLOBAL_MAX,
  REGISTRATION_GLOBAL_WINDOW_MS,
  REGISTRATION_SCHOOL_LIMITER,
  REGISTRATION_SCHOOL_MAX,
  REGISTRATION_SCHOOL_WINDOW_MS,
  createRegistrationRateLimiter,
} from './src/middleware/registration-rate-limit.js';
import { AUDIT_GLOBAL_LIMITER, AUDIT_GLOBAL_MAX, AUDIT_PER_SCHOOL_MAX, AUDIT_WINDOW_MS, createRegistrationFailureAuditor, failureReason } from './src/modules/admin/registration-failure-audit.js';
import { rotationDecision } from './src/modules/school/setup-token-recovery.js';
import { AppError } from './src/utils/errors.js';
import { MemoryRateLimitStore } from './test-fixtures/memory-rate-limit-store.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
setRateLimitKeySecret(STRONG);
const TOO_MANY = JSON.stringify({ success: false, message: 'Too many requests. Please try again later.' });
let ipN = 0;
const nextIp = (): string => { ipN++; return `203.0.${(ipN >> 8) & 255}.${ipN & 255}`; };

/** A minimal app: the registration limiter in front of a stub handler that answers like an invalid code (401) without any database. */
async function limitedApp(store: MemoryRateLimitStore, extra: Parameters<typeof createRegistrationRateLimiter>[0] = {}): Promise<{ app: FastifyInstance; handled: () => number }> {
  const app = Fastify({ logger: false });
  let handled = 0;
  const limiter = createRegistrationRateLimiter({ store: () => store, ...extra });
  app.post('/register', { preHandler: limiter }, async (_request, reply) => { handled++; return reply.status(401).send({ success: false, message: 'Invalid or expired registration code' }); });
  await app.ready();
  return { app, handled: () => handled };
}
const send = (app: FastifyInstance, schoolId: string, ip = nextIp()) => app.inject({ method: 'POST', url: '/register', remoteAddress: ip, payload: { schoolId, registrationCode: `stk_${'A'.repeat(43)}`, email: 'x@test.local', password: 'Chosen#Pass-1' } });

async function main(): Promise<void> {
  // ===================================================================================================================================================
  section('A. per-school limit');
  {
    const store = new MemoryRateLimitStore();
    const { app, handled } = await limitedApp(store);
    const school = randomUUID();
    const statuses: number[] = [];
    for (let i = 0; i < REGISTRATION_SCHOOL_MAX; i++) statuses.push((await send(app, school)).statusCode); // a different address every time
    const over = await send(app, school);
    check(`the limits are ${REGISTRATION_SCHOOL_MAX} per school per ${REGISTRATION_SCHOOL_WINDOW_MS / 60_000} minutes and ${REGISTRATION_GLOBAL_MAX} per ${REGISTRATION_GLOBAL_WINDOW_MS / 1000} s globally`, REGISTRATION_SCHOOL_MAX === 10 && REGISTRATION_SCHOOL_WINDOW_MS === 3_600_000 && REGISTRATION_GLOBAL_MAX === 60 && REGISTRATION_GLOBAL_WINDOW_MS === 60_000);
    check('10 attempts against one school reach the handler (401), the 11th is 429 although every request came from a DIFFERENT address', statuses.every((s) => s === 401) && over.statusCode === 429 && handled() === 10, `${statuses.join()} ${over.statusCode}`);
    check('...with the generic 429 body and a Retry-After of about one hour', over.body === TOO_MANY && Number(over.headers['retry-after']) > 3_500 && Number(over.headers['retry-after']) <= 3_600);
    check('THREE invalid requests no longer close registration: another school still registers (it was one global bucket before)', (await send(app, randomUUID())).statusCode === 401);
    const sameAddress = nextIp();
    const other = randomUUID();
    check('the client address is not an identity: the limited school stays limited from a new address, another school passes from the same one', (await send(app, school, sameAddress)).statusCode === 429 && (await send(app, other, sameAddress)).statusCode === 401);
    check('the school id is matched without regard to letter case (one school, one bucket)', (await send(app, school.toUpperCase())).statusCode === 429);
    const many: number[] = [];
    const schools = Array.from({ length: 5 }, () => randomUUID());
    for (const s of schools) for (let i = 0; i < 3; i++) many.push((await send(app, s)).statusCode);
    check('five schools registering at the same time (3 attempts each) are all independent: none is limited', many.every((s) => s === 401), many.join());
    await app.close();
  }

  // ===================================================================================================================================================
  section('B. global ceiling');
  {
    const store = new MemoryRateLimitStore();
    const { app, handled } = await limitedApp(store);
    const statuses: number[] = [];
    for (let i = 0; i < REGISTRATION_GLOBAL_MAX; i++) statuses.push((await send(app, randomUUID())).statusCode);
    const schoolKeysBefore = store.hitKeys.filter((k) => k.startsWith(`${REGISTRATION_SCHOOL_LIMITER}:`)).length;
    const over = await send(app, randomUUID());
    check(`${REGISTRATION_GLOBAL_MAX} attempts against ${REGISTRATION_GLOBAL_MAX} different schools in one minute pass; the next (another new school) is 429 with Retry-After at most 60 s`, statuses.every((s) => s === 401) && over.statusCode === 429 && Number(over.headers['retry-after']) <= 60 && handled() === REGISTRATION_GLOBAL_MAX);
    check('a request refused by the global ceiling creates NO per-school counter (the rows are bounded by the ceiling, whatever ids are sent)', store.hitKeys.filter((k) => k.startsWith(`${REGISTRATION_SCHOOL_LIMITER}:`)).length === schoolKeysBefore);
    store.advance(REGISTRATION_GLOBAL_WINDOW_MS + 1);
    check('capacity returns at the next minute', (await send(app, randomUUID())).statusCode === 401);
    await app.close();

    const store2 = new MemoryRateLimitStore();
    const { app: app2 } = await limitedApp(store2);
    const target = randomUUID();
    const flood: number[] = [];
    for (let i = 0; i < 200; i++) flood.push((await send(app2, target)).statusCode);
    const globalNow = await store2.peek(counterKey(REGISTRATION_GLOBAL_LIMITER, 'all'));
    check('a flood of 200 requests at ONE school: 10 reach the handler, 190 are 429, and the platform-wide counter holds only those 10 (refused units are given back)', flood.filter((s) => s === 401).length === 10 && flood.filter((s) => s === 429).length === 190 && globalNow?.count === 10, `global=${globalNow?.count}`);
    const others: number[] = [];
    for (let i = 0; i < REGISTRATION_GLOBAL_MAX - 10; i++) others.push((await send(app2, randomUUID())).statusCode);
    check('...so every other school still has the rest of the minute\'s capacity', others.every((s) => s === 401));
    await app2.close();
  }

  // ===================================================================================================================================================
  section('C. concurrency');
  {
    const store = new MemoryRateLimitStore();
    const { app, handled } = await limitedApp(store);
    const school = randomUUID();
    const burst = await Promise.all(Array.from({ length: 25 }, () => send(app, school)));
    const codes = burst.map((r) => r.statusCode);
    check('25 simultaneous requests against one school: exactly 10 reach the handler, 15 are 429', codes.filter((c) => c === 401).length === 10 && codes.filter((c) => c === 429).length === 15 && handled() === 10, codes.join());
    const spread = await Promise.all(Array.from({ length: 30 }, (_, i) => send(app, `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)));
    check('30 simultaneous requests against 30 schools: all pass (within the global ceiling)', spread.every((r) => r.statusCode === 401));
    await app.close();
  }

  // ===================================================================================================================================================
  section('D. no school-existence leakage, no raw identifiers');
  {
    const store = new MemoryRateLimitStore();
    const { app } = await limitedApp(store);
    const existing = '11111111-1111-4111-8111-111111111111'; // the limiter cannot know whether a school exists: it never looks
    const unknown = randomUUID();
    const a: string[] = [];
    const b: string[] = [];
    for (let i = 0; i < 11; i++) { const ra = await send(app, existing); const rb = await send(app, unknown); a.push(`${ra.statusCode}|${ra.body}|${ra.headers['retry-after'] ?? ''}`); b.push(`${rb.statusCode}|${rb.body}|${rb.headers['retry-after'] ?? ''}`); }
    check('an "existing" and an unknown school id get the identical sequence of statuses, bodies and Retry-After', JSON.stringify(a) === JSON.stringify(b));
    const keys = store.hitKeys.join(' ');
    check('no counter key contains a school id or a client address (keys are "<limiter>:<keyed hash>")', !keys.includes(existing) && !keys.includes(unknown) && !/203\.0\./.test(keys) && store.hitKeys.every((k) => /^registration-(global|school):[0-9a-f]{32}$/.test(k)));
    const src = (await import('node:fs')).readFileSync('src/middleware/registration-rate-limit.ts', 'utf8').replace(/\/\/.*$/gm, '');
    check('the limiter reads no client address and no forwarded header, and has no database access of its own (only the counter store)', !/request\.ip|ipIdentity|x-forwarded|headers\[/i.test(src) && !/config\/database|@prisma\/client/.test(src));
    await app.close();
  }

  // ===================================================================================================================================================
  section('E. expiry and cleanup');
  {
    const store = new MemoryRateLimitStore();
    const { app } = await limitedApp(store);
    const school = randomUUID();
    for (let i = 0; i < 11; i++) await send(app, school);
    store.advance(REGISTRATION_SCHOOL_WINDOW_MS - 1_000);
    const stillLimited = (await send(app, school)).statusCode;
    store.advance(2_000);
    check('the per-school window is fixed: still 429 just before it ends, open again right after', stillLimited === 429 && (await send(app, school)).statusCode === 401);
    await app.close();

    const storeSrc = (await import('node:fs')).readFileSync('src/middleware/rate-limit.store.ts', 'utf8');
    const cleanup = /\n {2}cleanupExpired\(limit: number =[\s\S]*?\n {2}\}/.exec(storeSrc)?.[0] ?? '';
    check('the periodic cleanup deletes EXPIRED rows of every namespace (no key filter), in bounded batches, skipping locked rows',
      /DELETE FROM "rate_limit_counters"/.test(cleanup) && /"expiresAt" <= now\(\)/.test(cleanup) && /LIMIT/.test(cleanup) && /SKIP LOCKED/.test(cleanup) && !/LIKE|registration|owner-/.test(cleanup), cleanup.slice(0, 120));
    const server = (await import('node:fs')).readFileSync('src/server.ts', 'utf8');
    check('the server starts that cleanup on the shared store', /startRateLimitCleanup\(getDefaultRateLimitStore\(\)/.test(server));
  }

  // ===================================================================================================================================================
  section('F. fail closed');
  {
    for (const [label, which] of [['the global counter', REGISTRATION_GLOBAL_LIMITER], ['the per-school counter', REGISTRATION_SCHOOL_LIMITER]] as const) {
      const store = new MemoryRateLimitStore();
      store.failWhen = (operation, key) => operation === 'hit' && key.startsWith(`${which}:`);
      const { app, handled } = await limitedApp(store);
      const r = await send(app, randomUUID());
      check(`${label} unavailable: 503 with a generic body and Retry-After 5, the handler never runs`, r.statusCode === 503 && handled() === 0 && r.headers['retry-after'] === '5' && !/ECONN|store|database/i.test(r.body), `${r.statusCode} ${r.body}`);
      await app.close();
    }
    const hung = new MemoryRateLimitStore();
    hung.hangWhen = (operation) => operation === 'hit';
    const { app, handled } = await limitedApp(hung, { timeoutMs: 100 });
    // the store timeout's timer is unref'd (it must never keep a server alive); here nothing else would keep this script alive while it waits
    const keepAlive = setInterval(() => undefined, 1_000);
    const r = await send(app, randomUUID());
    clearInterval(keepAlive);
    check('a hung store: 503 after the timeout, the handler never runs', r.statusCode === 503 && handled() === 0);
    await app.close();
    const releaseFails = new MemoryRateLimitStore();
    releaseFails.failWhen = (operation) => operation === 'release';
    const { app: app3 } = await limitedApp(releaseFails);
    const s = randomUUID();
    for (let i = 0; i < 10; i++) await send(app3, s);
    check('if giving a global unit back fails, the over-limit request is still refused (429), never let through', (await send(app3, s)).statusCode === 429);
    await app3.close();
  }

  // ===================================================================================================================================================
  section('G. the real route');
  {
    const store = new MemoryRateLimitStore();
    setDefaultRateLimitStore(store);
    const app = await buildApp({ env: { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: 'https://school.example.com', PLATFORM_ADMIN_URL: 'https://admin.example.com' } });
    try {
      const school = randomUUID();
      const body = (code: string) => ({ schoolId: school, registrationCode: code, email: 'x@test.local', password: 'Chosen#Pass-1' });
      const malformed = await app.inject({ method: 'POST', url: '/api/admin/register', remoteAddress: nextIp(), payload: { schoolId: 'not-a-uuid', registrationCode: 'x', email: 'x', password: 'x' } });
      check('a malformed body is refused by schema validation (400) BEFORE the limiter: it costs nothing and counts nothing', malformed.statusCode === 400 && store.hitKeys.length === 0);
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) statuses.push((await app.inject({ method: 'POST', url: '/api/admin/register', remoteAddress: nextIp(), payload: body(`stk_${'B'.repeat(43)}`) })).statusCode);
      const eleventh = await app.inject({ method: 'POST', url: '/api/admin/register', remoteAddress: nextIp(), payload: body(`stk_${'B'.repeat(43)}`) });
      // past the limiter the handler needs the database, which this test does not have: it fails (not 429) without reaching anything
      check('POST /api/admin/register: 10 well-formed attempts with an invalid code pass the limiter (they reach the handler), the 11th is 429', statuses.every((s) => s !== 429) && eleventh.statusCode === 429 && eleventh.body === TOO_MANY, `${statuses.join()} ${eleventh.statusCode}`);
      check('...the route counts on the registration namespaces only', store.hitKeys.every((k) => k.startsWith('registration-global:') || k.startsWith('registration-school:')) && store.hitKeys.length > 0);
    } finally {
      await app.close();
      setDefaultRateLimitStore(undefined);
    }
  }

  // ===================================================================================================================================================
  section('H. failed-registration audit');
  {
    const SCHOOL = '22222222-2222-4222-8222-222222222222';
    const code = `stk_${'C'.repeat(43)}`;
    const hash = 'f'.repeat(64);
    const written: Array<Record<string, unknown>> = [];
    let lookups = 0;
    let slowInsert = false;
    const fakeDb = {
      school: {
        findUnique: async ({ where }: { where: { id: string } }) => {
          lookups++;
          return where.id.startsWith('2222') || where.id.startsWith('3333') ? { id: where.id, setupToken: null } : null;
        },
      },
      platformAuditEvent: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          if (slowInsert) await new Promise((r) => setTimeout(r, 150));
          written.push(data);
          return data;
        },
      },
    } as never;
    const store = new MemoryRateLimitStore();
    const logged: string[] = [];
    const auditor = createRegistrationFailureAuditor({ db: fakeDb, store: () => store, log: { error: (obj) => logged.push(JSON.stringify(obj)) } });
    const invalid = new AppError(401, 'Invalid or expired registration code');

    auditor.record(randomUUID(), hash, invalid);
    await auditor.settle();
    check('an UNKNOWN school id writes nothing and creates no audit counter', written.length === 0 && store.hitKeys.length === 0);
    auditor.record(SCHOOL, hash, new Error('boom'));
    auditor.record(SCHOOL, hash, new AppError(400, 'Validation failed'));
    await auditor.settle();
    check('only refusals (401/403/409) are audited: an unexpected error or a validation error writes nothing', written.length === 0 && lookups === 1);

    slowInsert = true;
    const t0 = Date.now();
    auditor.record(SCHOOL, hash, invalid);
    const returnedIn = Date.now() - t0;
    await auditor.settle();
    slowInsert = false;
    check('record() returns at once (the request does not wait for the audit, so timing reveals nothing about the school)', returnedIn < 50 && written.length === 1, `${returnedIn} ms`);
    for (let i = 0; i < 40; i++) auditor.record(SCHOOL, hash, invalid);
    await auditor.settle();
    const forSchool = written.filter((w) => w.targetId === SCHOOL);
    check(`per-school cap: at most ${AUDIT_PER_SCHOOL_MAX} events per school per hour, then ONE marked suppressedFurther, then nothing`, forSchool.length === AUDIT_PER_SCHOOL_MAX + 1 && (forSchool.at(-1)!.metadata as { suppressedFurther?: boolean }).suppressedFurther === true && forSchool.slice(0, -1).every((w) => !(w.metadata as { suppressedFurther?: boolean }).suppressedFurther), `${forSchool.length}`);
    // every audited refusal of an existing school takes a global unit, including those past their school's own cap (conservative): read how many are used
    const usedBefore = (await store.peek(counterKey(AUDIT_GLOBAL_LIMITER, 'all')))?.count ?? 0;
    for (let i = 0; i < 400; i++) auditor.record(`33333333-3333-4333-8333-${String(i).padStart(12, '0')}`, hash, invalid);
    await auditor.settle();
    const spread = written.filter((w) => String(w.targetId).startsWith('33333333')).length;
    check(`global cap: at most ${AUDIT_GLOBAL_MAX} events per hour across all schools (400 refusals at 400 schools added only the ${AUDIT_GLOBAL_MAX - usedBefore} units left)`, written.length <= AUDIT_GLOBAL_MAX && spread === AUDIT_GLOBAL_MAX - usedBefore, `written=${written.length} spread=${spread} usedBefore=${usedBefore}`);
    store.advance(AUDIT_WINDOW_MS + 1);
    auditor.record(SCHOOL, hash, new AppError(403, 'suspended', undefined, 'SCHOOL_SUSPENDED'));
    await auditor.settle();
    const last = written.at(-1)!;
    check('after the window the audit resumes; metadata is a reason category (and the access code) only', (last.metadata as Record<string, unknown>).reason === 'SCHOOL_ACCESS_REFUSED' && (last.metadata as Record<string, unknown>).accessCode === 'SCHOOL_SUSPENDED' && last.actorType === 'SYSTEM' && last.actorId === null);
    check('no audit row contains a code, a code hash, an email or a password', !JSON.stringify(written).includes(code) && !JSON.stringify(written).includes(hash) && !/@|Pass/.test(JSON.stringify(written.map((w) => w.metadata))));
    const before = written.length;
    store.failWhen = () => true;
    auditor.record(SCHOOL, hash, invalid);
    await auditor.settle();
    check('counter store unavailable: NOTHING is written (the cap cannot be enforced), record() does not throw, and the failure is logged without identifiers', written.length === before && logged.length === 1 && /registration_failure_audit_failed/.test(logged[0]!) && !logged[0]!.includes(SCHOOL));
    store.failWhen = null;
    const row = (consumedAt: Date | null, revokedAt: Date | null, expiresAt: Date) => ({ tokenHash: hash, createdAt: new Date(Date.now() - 3_600_000), expiresAt, consumedAt, revokedAt });
    const later = new Date(Date.now() + 3_600_000);
    check('reason categories: INVALID_CODE (another hash), CODE_CONSUMED, CODE_REVOKED, CODE_EXPIRED, SCHOOL_HAS_ADMIN',
      failureReason(invalid, row(null, null, later), '0'.repeat(64)) === 'INVALID_CODE' && failureReason(invalid, row(new Date(), null, later), hash) === 'CODE_CONSUMED'
      && failureReason(invalid, row(null, new Date(), later), hash) === 'CODE_REVOKED' && failureReason(invalid, row(null, null, new Date(Date.now() - 1_000)), hash) === 'CODE_EXPIRED'
      && failureReason(new AppError(409, 'x', undefined, 'SCHOOL_HAS_ADMIN'), null, hash) === 'SCHOOL_HAS_ADMIN' && failureReason(invalid, null, hash) === 'INVALID_CODE');
  }

  // ===================================================================================================================================================
  section('I. operator rotation');
  {
    check('a PENDING code is refused without the explicit flag, and replaced (marked) with it', JSON.stringify(rotationDecision('PENDING', false)) === JSON.stringify({ allowed: false, replacesPending: false }) && JSON.stringify(rotationDecision('PENDING', true)) === JSON.stringify({ allowed: true, replacesPending: true }));
    check('NONE, EXPIRED, REVOKED and CONSUMED rows may be rotated without the flag (and are never marked as a pending replacement)', (['NONE', 'EXPIRED', 'REVOKED', 'CONSUMED'] as const).every((s) => rotationDecision(s, false).allowed && !rotationDecision(s, true).replacesPending));
    const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/issue-setup-token.ts', ...args], { cwd: path.resolve('.'), encoding: 'utf8', env: process.env, timeout: 90_000 });
    const id = randomUUID();
    const twice = run(['--school-id', id, '--confirm-code', 'X', '--replace-pending', '--replace-pending']);
    const withValue = run(['--school-id', id, '--confirm-code', 'X', '--replace-pending', 'yes']);
    check('--replace-pending is a switch: given twice, or followed by a value, is a usage error (exit 2, nothing on stdout)', twice.status === 2 && /given twice/.test(twice.stderr) && withValue.status === 2 && /Unknown or misplaced argument "yes"/.test(withValue.stderr) && twice.stdout === '' && withValue.stdout === '');
    const usage = run(['--school-id', id]);
    check('the usage line documents the flag', usage.status === 2 && /\[--replace-pending\]/.test(usage.stderr));
    const accepted = run(['--replace-pending', '--school-id', id, '--confirm-code', 'X']);
    check('the flag is accepted in any position (the command then needs the database, which this test does not have: exit 1, no token printed)', accepted.status === 1 && accepted.stdout === '' && /No token was issued/.test(accepted.stderr), `${accepted.status} ${accepted.stderr.slice(0, 160)}`);
  }

  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
