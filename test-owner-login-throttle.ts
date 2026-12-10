// H1 (Phase 5B): platform OWNER login brute-force protection. NO DATABASE: the counters live in an in-memory store with a controllable clock, password
// verification is a counted stub, and DATABASE_URL points at a closed port so that any accidental database use fails at once instead of reaching anything.
//   npx tsx test-owner-login-throttle.ts          (safe anywhere; it never connects to a database)
//
//   A  the throttle itself (fake sleep): delay schedule, delay BEFORE verification, parallel attempts, no enumeration, success clears, expiry, store failure,
//      timeout, invalid bodies give units back
//   B  the REAL routes (buildApp): rejected before verification, a correct password cannot bypass a blocked address, parallel requests, unknown email,
//      expiry of an address block, store outage, owner and school limits independent, keys are hashed and namespaced
process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:9/never_connect';
process.env.DOTENV_CONFIG_PATH = '/nonexistent/owner-throttle-test-no-dotenv';
process.env.NODE_ENV = 'production'; // the controllers read it when they answer

import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import Fastify from 'fastify';
import { MemoryRateLimitStore } from './test-fixtures/memory-rate-limit-store.js';

const { buildApp } = await import('./src/app.js');
const { createOwnerLoginThrottle, OWNER_LOGIN_IP_MAX_FAILURES } = await import('./src/middleware/owner-login-throttle.js');
const { LOGIN_DELAY_MAX_MS, LOGIN_IP_MAX_FAILURES } = await import('./src/middleware/login-throttle.js');
const { setDefaultRateLimitStore, setRateLimitKeySecret } = await import('./src/middleware/rate-limit.distributed.js');
const { platformOwnerService, invalidOwnerCredentials } = await import('./src/modules/platform-auth/platform-owner.service.js');
const { adminService } = await import('./src/modules/admin/admin.service.js');
const { AppError } = await import('./src/utils/errors.js');

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);
const tick = (ms = 30): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
setRateLimitKeySecret(STRONG);
const ADMIN_ORIGIN = 'https://admin.example.com';
const OWNER_EMAIL = 'owner@test.local';
const OWNER_PASSWORD = 'Owner#Pass-2031-xY';
const WRONG = 'Wrong#Password-9-zz';
const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const SCHOOL_PASSWORD = 'Flow#Pass-2031';
let ipN = 0;
const nextIp = (): string => { ipN++; return `198.51.${(ipN >> 8) & 255}.${ipN & 255}`; };
let mailN = 0;
const freshEmail = (): string => { mailN++; return `attacker-${mailN}@test.local`; };

// ===========================================================================================================================================================
section('A. the throttle itself');

interface Rig { app: ReturnType<typeof Fastify>; store: MemoryRateLimitStore; sleeps: number[]; verifications: Array<{ email: string; afterSleeps: number }>; releaseSleeps: () => void; hold: (on: boolean) => void }

/** A minimal route wired exactly like the real controller: gate, then beginAttempt BEFORE verification, then one outcome. */
function rig(options: { storeTimeoutMs?: number } = {}): Rig {
  const store = new MemoryRateLimitStore();
  const sleeps: number[] = [];
  const verifications: Rig['verifications'] = [];
  let held = false;
  let waiters: Array<() => void> = [];
  const throttle = createOwnerLoginThrottle({
    store: () => store,
    storeTimeoutMs: options.storeTimeoutMs,
    sleep: (ms) => { sleeps.push(ms); return held ? new Promise<void>((resolve) => { waiters.push(resolve); }) : Promise.resolve(); },
  });
  const app = Fastify({ logger: false, trustProxy: false });
  app.post('/login', { preHandler: (request, reply) => throttle.gate(request, reply) }, async (request, reply) => {
    let email: string | undefined;
    try {
      const body = request.body as { email?: unknown; password?: unknown } | null;
      if (typeof body?.email !== 'string' || typeof body.password !== 'string') throw new AppError(400, 'Validation failed');
      email = body.email.trim().toLowerCase();
      if (!(await throttle.beginAttempt(request, reply, email))) return reply;
      verifications.push({ email, afterSleeps: sleeps.length });
      if (!(email === OWNER_EMAIL && body.password === OWNER_PASSWORD)) throw invalidOwnerCredentials();
      await throttle.recordSuccess(request, email);
      return reply.status(200).send({ success: true });
    } catch (error) {
      if (email !== undefined && error instanceof AppError && error.statusCode === 401) throttle.recordFailure(request);
      else await throttle.recordNoVerdict(request);
      return reply.status(error instanceof AppError ? error.statusCode : 500).send({ success: false, message: error instanceof Error ? error.message : 'error' });
    }
  });
  return {
    app, store, sleeps, verifications,
    hold: (on) => { held = on; },
    releaseSleeps: () => { held = false; const w = waiters; waiters = []; w.forEach((resolve) => resolve()); },
  };
}
const post = (r: Rig, email: string, password: string, ip = nextIp()) => r.app.inject({ method: 'POST', url: '/login', remoteAddress: ip, payload: { email, password } });

{
  // ---- the delay schedule, applied BEFORE verification, identical for a real and an unknown email
  const r = rig();
  const seq: number[] = [];
  for (let i = 0; i < 9; i++) { const before = r.sleeps.length; const res = await post(r, OWNER_EMAIL, WRONG); seq.push(r.sleeps.length > before ? r.sleeps[r.sleeps.length - 1]! : 0); if (res.statusCode !== 401) seq.push(-res.statusCode); }
  check('wrong passwords for one email: the first 3 attempts are free, then 1 s, 2 s, 4 s, then 8 s at most', seq.join() === '0,0,0,1000,2000,4000,8000,8000,8000', seq.join());
  check('the delay never exceeds the 8 s maximum, however many attempts', Math.max(...r.sleeps) === LOGIN_DELAY_MAX_MS);
  check('the delay is served BEFORE the password is verified (each delayed attempt slept, then verified)', r.verifications.slice(3).every((v, i) => v.afterSleeps === i + 1), JSON.stringify(r.verifications.map((v) => v.afterSleeps)));

  const g = rig();
  const ghost: number[] = [];
  for (let i = 0; i < 9; i++) { const before = g.sleeps.length; await post(g, `ghost@test.local`, WRONG); ghost.push(g.sleeps.length > before ? g.sleeps[g.sleeps.length - 1]! : 0); }
  check('an UNKNOWN email earns exactly the same delays as the real owner (no account enumeration through timing)', ghost.join() === seq.join(), ghost.join());
  const one = await post(g, 'someone-else@test.local', WRONG);
  const two = await post(rig(), OWNER_EMAIL, WRONG);
  check('an unknown email and a wrong password give the identical 401 body', one.statusCode === 401 && two.statusCode === 401 && one.body === two.body, `${one.body} / ${two.body}`);
}

{
  // ---- parallel attempts cannot bypass the account delay
  const r = rig();
  r.hold(true); // every delayed attempt waits until released
  const burst = Array.from({ length: 8 }, () => post(r, OWNER_EMAIL, WRONG));
  await tick(80);
  check('PARALLEL burst of 8 wrong guesses at one account: only the 3 free attempts have been verified while the others still wait', r.verifications.length === 3, `${r.verifications.length} verified`);
  check('...the other 5 each reserved a DIFFERENT delay before waiting: 1 s, 2 s, 4 s, 8 s, 8 s', [...r.sleeps].sort((a, b) => a - b).join() === '1000,2000,4000,8000,8000', r.sleeps.join());
  r.releaseSleeps();
  const done = await Promise.all(burst);
  check('...and after the waits all 8 are answered 401 (nothing is refused, nothing locked)', done.every((d) => d.statusCode === 401) && r.verifications.length === 8);
}

{
  // ---- success clears the account counter; a correct password is never delayed beyond the bounded wait and never refused
  const r = rig();
  for (let i = 0; i < 6; i++) await post(r, OWNER_EMAIL, WRONG);
  const delaysBefore = r.sleeps.length;
  const good = await post(r, OWNER_EMAIL, OWNER_PASSWORD);
  check('after 6 wrong guesses the correct password still signs in (only a bounded wait, never a refusal)', good.statusCode === 200 && r.sleeps.length === delaysBefore + 1 && r.sleeps[r.sleeps.length - 1]! <= LOGIN_DELAY_MAX_MS);
  const sleepsAfterGood = r.sleeps.length;
  await post(r, OWNER_EMAIL, WRONG);
  check('a successful login clears the account counter (the next wrong guess is free again)', r.sleeps.length === sleepsAfterGood);

  // ---- no permanent lockout: the account counter expires with its fixed window
  const e = rig();
  for (let i = 0; i < 12; i++) await post(e, OWNER_EMAIL, WRONG, nextIp());
  e.store.advance(15 * 60_000 + 1_000);
  const before = e.sleeps.length;
  const late = await post(e, OWNER_EMAIL, WRONG);
  check('NO PERMANENT LOCKOUT: after the 15-minute window the account counter is gone and the delay with it', late.statusCode === 401 && e.sleeps.length === before);
}

{
  // ---- the address gate in isolation, and what rejected requests do to the counters
  const r = rig();
  const ip = nextIp();
  const codes: number[] = [];
  for (let i = 0; i < OWNER_LOGIN_IP_MAX_FAILURES + 3; i++) codes.push((await post(r, freshEmail(), WRONG, ip)).statusCode);
  check(`${OWNER_LOGIN_IP_MAX_FAILURES} failures from one address are answered 401, every further request 429`, codes.slice(0, 10).every((c) => c === 401) && codes.slice(10).every((c) => c === 429), codes.join());
  check('rejected requests are never verified and never touch an account counter', r.verifications.length === 10 && r.store.countsByPrefix('owner-login-account:').length === 10 && r.store.countsByPrefix('owner-login-account:').every((n) => n === 1));
  const blocked = await post(r, OWNER_EMAIL, OWNER_PASSWORD, ip);
  check('the CORRECT password from the blocked address is refused too (429, nothing verified, no session)', blocked.statusCode === 429 && r.verifications.length === 10 && blocked.headers['set-cookie'] === undefined && Number(blocked.headers['retry-after']) >= 1);
  const retry = Number(blocked.headers['retry-after']);
  r.store.advance(5 * 60_000);
  const later = await post(r, OWNER_EMAIL, OWNER_PASSWORD, ip);
  check('rejected requests do NOT extend the fixed window: 5 minutes later Retry-After has shrunk by 5 minutes', Number(later.headers['retry-after']) === retry - 300, `${retry} -> ${later.headers['retry-after']}`);
  r.store.advance(10 * 60_000 + 1_000);
  const after = await post(r, OWNER_EMAIL, OWNER_PASSWORD, ip);
  check('after the window the correct password signs in again from that address', after.statusCode === 200);
}

{
  // ---- invalid bodies are not authentication failures: they give both units back
  const r = rig();
  const ip = nextIp();
  for (let i = 0; i < 30; i++) await r.app.inject({ method: 'POST', url: '/login', remoteAddress: ip, payload: { email: 42 } });
  check('30 invalid requests do not consume the address allowance', r.store.countsByPrefix('owner-login-ip:').every((n) => n === 0));
  const ok = await post(r, OWNER_EMAIL, OWNER_PASSWORD, ip);
  check('...so the owner can still sign in from that address', ok.statusCode === 200);
}

{
  // ---- the shared store failing: fail CLOSED before any verification, at either step; a hung store times out
  const r = rig();
  r.store.failWhen = () => true;
  const down = await post(r, OWNER_EMAIL, OWNER_PASSWORD);
  check('store outage at the address gate: 503 with Retry-After, the CORRECT password is not verified and gets no session', down.statusCode === 503 && r.verifications.length === 0 && down.headers['set-cookie'] === undefined && Number(down.headers['retry-after']) >= 1);
  check('...the 503 body is generic (no store, key or limiter detail)', !/store|econnrefused|owner-login|key/i.test(down.body), down.body);

  const s = rig();
  s.store.failWhen = (_op, key) => key.startsWith('owner-login-account:');
  const ip = nextIp();
  const half = await post(s, OWNER_EMAIL, OWNER_PASSWORD, ip);
  check('store outage at the account step: 503 and nothing verified', half.statusCode === 503 && s.verifications.length === 0 && half.headers['set-cookie'] === undefined);
  check('...and the address unit that was already reserved is given back (an outage does not eat the allowance)', s.store.countsByPrefix('owner-login-ip:').every((n) => n === 0));
  s.store.failWhen = null;
  check('...when the store recovers the owner signs in', (await post(s, OWNER_EMAIL, OWNER_PASSWORD, ip)).statusCode === 200);

  const h = rig({ storeTimeoutMs: 60 });
  h.store.hangWhen = () => true;
  const t0 = Date.now();
  // withStoreTimeout's timer is unref'd (it must never keep a server alive); a real server always has its listening socket, this test needs a stand-in
  const keepAlive = setInterval(() => undefined, 100);
  const hung = await post(h, OWNER_EMAIL, OWNER_PASSWORD);
  clearInterval(keepAlive);
  check('a HUNG store does not hang the login: 503 after the timeout, nothing verified', hung.statusCode === 503 && Date.now() - t0 < 2_000 && h.verifications.length === 0, `${hung.statusCode} ${Date.now() - t0} ms`);
}

// ===========================================================================================================================================================
section('B. the real routes');

const store = new MemoryRateLimitStore();
setDefaultRateLimitStore(store);
let verifyCalls = 0;
const realLogin = platformOwnerService.login.bind(platformOwnerService);
(platformOwnerService as unknown as { login: unknown }).login = async (email: string, password: string) => {
  verifyCalls++;
  if (email === OWNER_EMAIL && password === OWNER_PASSWORD) {
    return { owner: { id: '22222222-2222-4222-8222-222222222222', email, name: 'Owner', lastLoginAt: null }, sessionToken: 'a'.repeat(64), expiresAt: new Date(Date.now() + 3_600_000) };
  }
  throw invalidOwnerCredentials();
};
let schoolVerifyCalls = 0;
const realLoginAdmin = adminService.loginAdmin.bind(adminService);
(adminService as unknown as { loginAdmin: unknown }).loginAdmin = async (data: { email: string; password: string }) => {
  schoolVerifyCalls++;
  if (data.email === 'admin@school.test' && data.password === SCHOOL_PASSWORD) return { admin: { id: 'a', schoolId: SCHOOL_ID, email: data.email, name: 'Admin' }, sessionToken: 'b'.repeat(64) };
  throw new AppError(401, 'Invalid credentials');
};

const app = await buildApp({ env: { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: 'https://school.example.com', PLATFORM_ADMIN_URL: ADMIN_ORIGIN, TRUST_PROXY: 'loopback' } });
const ownerLogin = (email: string, password: string, ip: string) => app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: ip, headers: { origin: ADMIN_ORIGIN }, payload: { email, password } });
const schoolLogin = (email: string, password: string, ip: string) => app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: ip, payload: { schoolId: SCHOOL_ID, email, password } });

try {
  // ---- repeated incorrect attempts and rejection BEFORE verification
  const ip = nextIp();
  const first: number[] = [];
  for (let i = 0; i < 10; i++) first.push((await ownerLogin(freshEmail(), WRONG, ip)).statusCode);
  check('repeated incorrect attempts: 10 from one address are answered 401', first.every((c) => c === 401) && verifyCalls === 10, first.join());
  const eleventh = await ownerLogin(freshEmail(), WRONG, ip);
  check('the 11th is answered 429 with Retry-After and the generic envelope', eleventh.statusCode === 429 && Number(eleventh.headers['retry-after']) >= 1 && JSON.parse(eleventh.body).success === false && JSON.parse(eleventh.body).message === 'Too many requests. Please try again later.', eleventh.body);
  check('REJECTED BEFORE VERIFICATION: the 11th request never reached password verification', verifyCalls === 10);

  // ---- a correct password cannot bypass an active address block
  const correct = await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, ip);
  check('the CORRECT password from the blocked address is refused (429), verification never ran, no cookie', correct.statusCode === 429 && verifyCalls === 10 && correct.headers['set-cookie'] === undefined);
  const unknown = await ownerLogin('nobody@test.local', WRONG, ip);
  const known = await ownerLogin(OWNER_EMAIL, WRONG, ip);
  check('a blocked address gets the SAME 429 for the real owner, an unknown email and a correct password (nothing about any account leaks)', unknown.body === known.body && known.body === correct.body && unknown.statusCode === 429);
  const other = await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, nextIp());
  check('a DIFFERENT address is unaffected by that block: the owner signs in', other.statusCode === 200 && String(other.headers['set-cookie']).includes('__Host-owner_session=') && verifyCalls === 11);

  // ---- expiry of the address block
  store.advance(15 * 60_000 + 1_000);
  const afterExpiry = await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, ip);
  check('CORRECT password after the address block expired: signs in', afterExpiry.statusCode === 200);

  // ---- parallel requests: exactly `max` reach verification
  verifyCalls = 0;
  const pip = nextIp();
  const burst = await Promise.all(Array.from({ length: 25 }, () => ownerLogin(freshEmail(), WRONG, pip)));
  const codes = burst.map((b) => b.statusCode);
  check('PARALLEL: 25 simultaneous wrong guesses from one address -> exactly 10 are verified (401), the other 15 are refused (429)', codes.filter((c) => c === 401).length === 10 && codes.filter((c) => c === 429).length === 15 && verifyCalls === 10, `${codes.filter((c) => c === 401).length}/${codes.filter((c) => c === 429).length}, verified ${verifyCalls}`);
  verifyCalls = 0;
  const mixIp = nextIp();
  const mixed = await Promise.all([...Array.from({ length: 12 }, () => ownerLogin(freshEmail(), WRONG, mixIp)), ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, mixIp)]);
  check('PARALLEL with a correct password in the burst: still at most 10 requests are ever verified', verifyCalls <= 10 && mixed.filter((m) => m.statusCode === 429).length >= 3, `verified ${verifyCalls}`);

  // ---- normal traffic: successes never consume the allowance
  const okIp = nextIp();
  const successes: number[] = [];
  for (let i = 0; i < 15; i++) successes.push((await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, okIp)).statusCode);
  check('legitimate traffic: 15 successful sign-ins from one address are never limited (a success gives its unit back)', successes.every((c) => c === 200), successes.join());
  const typos = [(await ownerLogin(OWNER_EMAIL, WRONG, okIp)).statusCode, (await ownerLogin(OWNER_EMAIL, WRONG, okIp)).statusCode, (await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, okIp)).statusCode];
  check('...and two typos followed by the right password are fast and succeed', typos.join() === '401,401,200');

  // ---- the real 4th-attempt delay through the real route (the one place real time is spent)
  const dEmail = 'delay-probe@test.local';
  const dIp = nextIp();
  const timings: number[] = [];
  for (let i = 0; i < 4; i++) { const t0 = Date.now(); await ownerLogin(dEmail, WRONG, dIp); timings.push(Date.now() - t0); }
  check('through the real route the 4th wrong attempt for one email waits about 1 s before it is verified (the first three do not)', timings.slice(0, 3).every((t) => t < 500) && timings[3]! >= 900, timings.join());

  // ---- independence of owner and school limits
  const xIp = nextIp();
  for (let i = 0; i < 10; i++) await ownerLogin(freshEmail(), WRONG, xIp);
  const ownerBlocked = await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, xIp);
  const schoolOk = await schoolLogin('admin@school.test', SCHOOL_PASSWORD, xIp);
  check('an address that exhausted its OWNER allowance can still use the school login', ownerBlocked.statusCode === 429 && schoolOk.statusCode === 200);
  const schoolKeysBefore = store.countsByPrefix('login-ip:').length;
  await ownerLogin(freshEmail(), WRONG, nextIp());
  check('an owner failure never touches a school login counter', store.countsByPrefix('login-ip:').length === schoolKeysBefore);

  const yIp = nextIp();
  const schoolFails: number[] = [];
  for (let i = 0; i < LOGIN_IP_MAX_FAILURES + 1; i++) schoolFails.push((await schoolLogin(`nobody-${i}@school.test`, WRONG, yIp)).statusCode);
  check('the school login keeps its own limit (20 failures, then 429 for a wrong password)', schoolFails.slice(0, 20).every((c) => c === 401) && schoolFails[20] === 429, schoolFails.join());
  const schoolCorrect = await schoolLogin('admin@school.test', SCHOOL_PASSWORD, yIp);
  check('school behaviour is UNCHANGED: a correct school password still signs in from an over-limit address (a NAT-sharing attacker cannot lock a school out)', schoolCorrect.statusCode === 200);
  const ownerFromSchoolBlocked = await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, yIp);
  check('an address that exhausted its SCHOOL allowance can still sign the owner in', ownerFromSchoolBlocked.statusCode === 200);

  // ---- the shared store failing on the real route
  verifyCalls = 0;
  store.failWhen = () => true;
  const outage = await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, nextIp());
  store.failWhen = null;
  check('store outage on the real route: 503 even with the correct password; nothing verified; no cookie', outage.statusCode === 503 && verifyCalls === 0 && outage.headers['set-cookie'] === undefined);
  check('...and the owner can sign in again as soon as the store recovers', (await ownerLogin(OWNER_EMAIL, OWNER_PASSWORD, nextIp())).statusCode === 200);

  // ---- privacy: namespaces and hashed keys
  const keys = store.keys();
  const namespaces = new Set(keys.map((k) => k.split(':')[0]));
  // (owner-audit-failed-* are the bounded failed-login AUDIT counters, Phase 5D: still owner-prefixed, still separate from the school namespaces)
  check('only the owner and school namespaces were used', [...namespaces].every((n) => ['owner-login-ip', 'owner-login-account', 'owner-audit-failed-account', 'owner-audit-failed-global', 'login-ip', 'login-account'].includes(n!)), [...namespaces].join());
  check('stored keys are keyed hashes: no raw email, school id or address in any key', keys.every((k) => !k.includes('@') && !k.includes(OWNER_EMAIL) && !k.includes(SCHOOL_ID) && !k.includes('198.51.') && /^[a-z-]+:[0-9a-f]{32}$/.test(k)));
} finally {
  (platformOwnerService as unknown as { login: unknown }).login = realLogin;
  (adminService as unknown as { loginAdmin: unknown }).loginAdmin = realLoginAdmin;
  setDefaultRateLimitStore(undefined);
  await app.close().catch(() => undefined);
}

console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
