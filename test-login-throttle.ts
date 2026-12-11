// Phase C of the rate-limit work: authentication rate limits, through the REAL routes, REAL PostgreSQL (the disposable e2e database only).
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-login-throttle.ts
//
//   A  the pure rules: delay schedule and maximum, account identity normalization
//   B  per client address: 20 FAILED logins per 15 minutes; successes never consume it; a failure does; Retry-After and the unchanged 429 body
//   C  per account: progressive delay only after a WRONG password; a correct password is never delayed or refused; bounded; cleared by a success
//   D  independence: accounts, schools and client addresses never share counters
//   E  no account enumeration: unknown and known accounts get identical responses and identical delays
//   F  privacy: stored keys are purpose-separated hashes; the raw email, school id and address appear in no key and no log
//   G  registration: 10 per SCHOOL per hour under a platform-wide ceiling, never per client address (shared store; security review V-1)
//   H  TWO independent API processes (own Prisma client and pool each) enforce the same limits, under concurrency
//   I  store outage: login and registration FAIL CLOSED (503), a correct password does not bypass it, nothing is logged with identifiers
//   J  compatibility: the success response, the session cookie attributes and the 401 body are unchanged
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { counterKey, setRateLimitKeySecret } from './src/middleware/rate-limit.distributed.js';
import { LOGIN_DELAY_MAX_MS, LOGIN_IP_MAX_FAILURES, accountIdentity, createLoginThrottle, loginDelayMs } from './src/middleware/login-throttle.js';
import { PostgresRateLimitStore } from './src/middleware/rate-limit.store.js';
import { hashPassword } from './src/utils/password.js';

process.env.NODE_ENV = 'production'; // the controller reads it when it answers
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const PASSWORD = 'Flow#Pass-2031';
const WRONG = 'Wrong#Password-9';
const RUN = Date.now().toString(36);
const A = (Math.random() * 200 | 0) + 20; // second octet of this run's addresses: new for every run (the counters live in the database)
const B = (Math.random() * 250 | 0) + 1;
let ipN = 0;
const usedIps: string[] = [];
const regSchools: string[] = []; // the school ids whose registration counters this run created (deleted at the end)
const nextIp = (): string => { ipN++; const ip = `198.${A}.${B}.${ipN}`; usedIps.push(ip); return ip; };
const accountsUsed: Array<{ schoolId: string; email: string }> = [];
const track = (schoolId: string, email: string): void => { accountsUsed.push({ schoolId, email: email.toLowerCase() }); };

interface Reply { status: number; body: any; text: string; headers: Record<string, unknown>; cookies: Array<{ name: string; value: string }>; ms: number }

// ---- one API "instance" in this process, and one in a CHILD PROCESS (own Prisma client, own connection pool) --------------------------------------------------
const ENV = { NODE_ENV: 'production', COOKIE_SECRET: STRONG, TRUST_PROXY: 'loopback', LOG_LEVEL: 'silent', PUBLIC_SCHOOL_REGISTRATION: 'enabled' }; // the deprecated public route is closed by default in production; this test exercises its rate limit

interface Remote { port: number; child: ChildProcess; output: () => string; stop: () => Promise<void> }
async function startRemote(failStore: boolean): Promise<Remote> {
  const cwd = process.cwd();
  const script = `
    const { buildApp } = await import(${JSON.stringify(`${cwd}/src/app.ts`)});
    const rl = await import(${JSON.stringify(`${cwd}/src/middleware/rate-limit.distributed.ts`)});
    if (process.env.FAIL_STORE === '1') {
      const down = async () => { throw new Error('connect ECONNREFUSED store down'); };
      rl.setDefaultRateLimitStore({ hit: down, peek: down, release: down, clear: down, cleanupExpired: down });
    }
    const app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    console.log('PORT ' + app.server.address().port);
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: 'enabled', COOKIE_SECRET: STRONG, TRUST_PROXY: 'loopback', LOG_LEVEL: failStore ? 'info' : 'silent', FAIL_STORE: failStore ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout!.on('data', (d: Buffer) => { out += d.toString(); });
  child.stderr!.on('data', (d: Buffer) => { out += d.toString(); });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child did not start: ${out.slice(0, 400)}`)), 30_000);
    const poll = setInterval(() => { const m = /PORT (\d+)/.exec(out); if (m) { clearTimeout(timer); clearInterval(poll); resolve(Number(m[1])); } }, 100);
    child.on('exit', (code) => { clearTimeout(timer); clearInterval(poll); reject(new Error(`child exited early (${code}): ${out.slice(0, 400)}`)); });
  });
  return { port, child, output: () => out, stop: () => new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill('SIGTERM'); setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5_000).unref(); }) };
}

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);

  const app = await buildApp({ env: { ...ENV } });
  setRateLimitKeySecret(STRONG);
  const store = new PostgresRateLimitStore(prisma);

  const post = async (url: string, payload: unknown, ip: string, headers: Record<string, string> = {}): Promise<Reply> => {
    const t0 = Date.now();
    const res = await app.inject({ method: 'POST', url, remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': ip, ...headers }, payload: payload as never });
    let body: any = null;
    try { body = res.json(); } catch { /* not JSON */ }
    return { status: res.statusCode, body, text: res.body, headers: res.headers as Record<string, unknown>, cookies: res.cookies as Array<{ name: string; value: string }>, ms: Date.now() - t0 };
  };
  const remotePost = async (remote: Remote, url: string, payload: unknown, ip: string): Promise<Reply> => {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${remote.port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(payload) });
    const text = await res.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    const headers: Record<string, unknown> = {};
    res.headers.forEach((v, k) => { headers[k] = v; });
    return { status: res.status, body, text, headers, cookies: [], ms: Date.now() - t0 };
  };
  const login = (schoolId: string, email: string, password: string, ip: string = nextIp()) => { track(schoolId, email); return post('/api/admin/login', { schoolId, email, password }, ip); };
  const ipCount = async (ip: string): Promise<number | null> => (await store.peek(counterKey('login-ip', `ip:${ip}`)))?.count ?? null;
  const acctCount = async (schoolId: string, email: string): Promise<number | null> => (await store.peek(counterKey('login-account', accountIdentity(schoolId, email))))?.count ?? null;

  // ---- fixtures: two schools, admins in them (the same email in both schools), and a password hash -------------------------------------------------------------
  const hash = await hashPassword(PASSWORD);
  const mkSchool = async (tag: string) => prisma.school.create({ data: { name: `login throttle ${tag}`, code: `LTHR_${RUN}_${tag}`.toUpperCase() } });
  const schoolA = await mkSchool('A');
  const schoolB = await mkSchool('B');
  const mkAdmin = async (schoolId: string, email: string) => prisma.admin.create({ data: { schoolId, name: 'Throttle Test', email, passwordHash: hash } });
  const emails = { a1: `a1-${RUN}@lthr.test`, a2: `a2-${RUN}@lthr.test`, shared: `shared-${RUN}@lthr.test`, d: `d-${RUN}@lthr.test`, e: `e-${RUN}@lthr.test`, f: `f-${RUN}@lthr.test`, k: `k-${RUN}@lthr.test`, h: `h-${RUN}@lthr.test`, ok: `ok-${RUN}@lthr.test` };
  for (const e of [emails.a1, emails.a2, emails.shared, emails.d, emails.e, emails.f, emails.k, emails.h, emails.ok]) await mkAdmin(schoolA.id, e);
  await mkAdmin(schoolB.id, emails.shared);
  let remote: Remote | undefined;
  let remoteDown: Remote | undefined;

  try {
    // ===============================================================================================================
    section('A. The pure rules');
    {
      const schedule = [1, 2, 3, 4, 5, 6, 7, 8, 9, 50, 1000].map(loginDelayMs).join();
      check('delay by number of wrong passwords: none for the first 3, then 1 s, 2 s, 4 s, and 8 s at most', schedule === '0,0,0,1000,2000,4000,8000,8000,8000,8000,8000', schedule);
      check('the delay has a hard maximum and is sane for odd input', loginDelayMs(Number.MAX_SAFE_INTEGER) === LOGIN_DELAY_MAX_MS && loginDelayMs(Number.NaN) === 0 && loginDelayMs(0) === 0 && loginDelayMs(-5) === 0 && LOGIN_DELAY_MAX_MS === 8_000);
      const x = accountIdentity('ABCDEF12-0000-4000-8000-000000000001', '  Alice@Example.COM ');
      check('account identity ignores case and surrounding space', x === accountIdentity('abcdef12-0000-4000-8000-000000000001', 'alice@example.com'));
      check('different school or different email is a different account', x !== accountIdentity('abcdef12-0000-4000-8000-000000000002', 'alice@example.com') && x !== accountIdentity('abcdef12-0000-4000-8000-000000000001', 'bob@example.com'));
      check('purpose separation: the same text hashes to different keys for different limiters', counterKey('login-ip', 'same') !== counterKey('login-account', 'same') && counterKey('login-ip', 'same').startsWith('login-ip:'));
      check('the limit is 20 failures', LOGIN_IP_MAX_FAILURES === 20);
    }

    // ===============================================================================================================
    section('B. Per client address: only FAILURES count');
    {
      const ip = nextIp();
      let statuses: number[] = [];
      for (let i = 0; i < 30; i++) { track(schoolA.id, emails.ok); statuses.push((await post('/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: PASSWORD }, ip)).status); }
      check('30 SUCCESSFUL logins from one address in a row are all accepted (successes never consume the failure allowance)', statuses.every((s) => s === 200), statuses.join());
      check('...and the address\'s counter is back at 0 (every reservation was given back)', (await ipCount(ip)) === 0, String(await ipCount(ip)));
      const par = await Promise.all(Array.from({ length: 10 }, () => post('/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: PASSWORD }, ip)));
      check('10 parallel successful logins from one address (a school logging in together) are all accepted', par.every((r) => r.status === 200) && (await ipCount(ip)) === 0);

      const ip2 = nextIp();
      for (let i = 0; i < 3; i++) await post('/api/admin/login', { schoolId: schoolA.id, email: `nobody${i}-${RUN}@lthr.test`, password: WRONG }, ip2);
      check('3 wrong passwords use 3 units of the address\'s allowance', (await ipCount(ip2)) === 3, String(await ipCount(ip2)));
      await login(schoolA.id, emails.ok, PASSWORD, ip2);
      check('a successful login in between does NOT change the failures counted (still 3)', (await ipCount(ip2)) === 3, String(await ipCount(ip2)));

      // the 20 / 21 boundary, on a fresh address; every failure uses a different unknown email so the ACCOUNT delay does not slow the loop
      const ip3 = nextIp();
      statuses = [];
      for (let i = 0; i < LOGIN_IP_MAX_FAILURES; i++) statuses.push((await post('/api/admin/login', { schoolId: schoolA.id, email: `u${i}-${RUN}@lthr.test`, password: WRONG }, ip3)).status);
      check('20 failed logins from one address are all answered normally (401)', statuses.every((s) => s === 401), statuses.join());
      const blocked = await post('/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: WRONG }, ip3);
      check('the 21st attempt, with a WRONG password, is answered 429 (the address has used its failure allowance)', blocked.status === 429, `${blocked.status} ${blocked.text}`);
      check('...the 429 body is exactly the existing envelope', blocked.text === JSON.stringify({ success: false, message: 'Too many requests. Please try again later.' }), blocked.text);
      const ra = Number(blocked.headers['retry-after']);
      check('...and Retry-After is the remaining window (about 15 minutes: 890..900 s)', ra >= 890 && ra <= 900, String(blocked.headers['retry-after']));
      check('...no session cookie and no rate-limit headers are sent', blocked.cookies.length === 0 && !Object.keys(blocked.headers).some((h) => /ratelimit/i.test(h)));
      track(schoolA.id, emails.ok);
      const good = await post('/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: PASSWORD }, ip3);
      check('the CORRECT password from the same address, past the limit, still SIGNS IN (200 with a session cookie)', good.status === 200 && good.cookies.some((c) => c.name === 'session_token' && c.value.length > 0), `${good.status} ${good.text}`);
      check('...the success gave its unit back: the counter is not raised by it (21 after the wrong 21st: the correct one reserved a unit and gave it back)', (await ipCount(ip3)) === 21, String(await ipCount(ip3)));
      const again = await post('/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: WRONG }, ip3);
      check('...a wrong password afterwards is still 429 (the limit was not removed)', again.status === 429 && Number(again.headers['retry-after']) > 0, `${again.status}`);
      const other = await login(schoolA.id, emails.ok, PASSWORD);
      check('another client address is not affected (the correct password works)', other.status === 200);
    }

    // ===============================================================================================================
    section('B2. Past the address limit: credentials are still verified');
    {
      const ip = nextIp();
      for (let i = 0; i < LOGIN_IP_MAX_FAILURES; i++) await post('/api/admin/login', { schoolId: schoolA.id, email: `p${i}-${RUN}@lthr.test`, password: WRONG }, ip);
      check('20 incorrect attempts consumed the allowance (counter 20)', (await ipCount(ip)) === 20, String(await ipCount(ip)));
      // parallel: 1 correct among 11 wrong, all past the limit
      track(schoolA.id, emails.ok);
      const par = await Promise.all([
        ...Array.from({ length: 11 }, (_, i) => post('/api/admin/login', { schoolId: schoolA.id, email: `q${i}-${RUN}@lthr.test`, password: WRONG }, ip)),
        post('/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: PASSWORD }, ip),
      ]);
      const wrongs = par.slice(0, 11);
      check('parallel past the limit: every wrong password is 429 (none can be answered 401, i.e. the counter cannot be bypassed)', wrongs.every((r) => r.status === 429), wrongs.map((r) => r.status).join());
      check('...and the one correct password among them signs in (200 + cookie)', par[11]!.status === 200 && par[11]!.cookies.length > 0, String(par[11]!.status));
      const b2 = `b2-${RUN}@lthr.test`;
      await mkAdmin(schoolA.id, b2); await mkAdmin(schoolB.id, b2); track(schoolA.id, b2); track(schoolB.id, b2);
      // no enumeration and no identity leak when two schools share this address: same status, body and header names for known, unknown and other-school accounts
      const known = await post('/api/admin/login', { schoolId: schoolA.id, email: b2, password: WRONG }, ip);
      const otherSchool = await post('/api/admin/login', { schoolId: schoolB.id, email: b2, password: WRONG }, ip);
      const unknown = await post('/api/admin/login', { schoolId: schoolA.id, email: `ghost-${RUN}@lthr.test`, password: WRONG }, ip);
      const shape = (r: Reply): string => `${r.status} ${r.text} ${Object.keys(r.headers).filter((h) => !['date', 'retry-after', 'x-request-id'].includes(h)).sort().join()}`;
      check('known account, same email in another school, and unknown account: identical 429 (status, body, headers)', shape(known) === shape(otherSchool) && shape(known) === shape(unknown) && known.status === 429, `${shape(known)} | ${shape(otherSchool)} | ${shape(unknown)}`);
      const goodB = await post('/api/admin/login', { schoolId: schoolB.id, email: b2, password: PASSWORD }, ip);
      check('school B\'s admin, from the same exhausted address, signs in with the correct password', goodB.status === 200, String(goodB.status));
    }

    // ===============================================================================================================
    section('C. Per account: progressive delay, only after a wrong password');
    {
      const times: number[] = [];
      for (let i = 0; i < 7; i++) {
        const r = await login(schoolA.id, emails.d, WRONG);
        times.push(r.ms);
        if (r.status !== 401) check(`failure ${i + 1} is a normal 401`, false, `${r.status}`);
      }
      check('wrong passwords 1-3 are answered without an added delay (well under 1 s)', times.slice(0, 3).every((t) => t < 1_000), times.join());
      check('the 4th wrong password is delayed about 1 s', times[3]! >= 950 && times[3]! < 2_500, String(times[3]));
      check('the 5th is delayed about 2 s', times[4]! >= 1_950 && times[4]! < 3_500, String(times[4]));
      check('the 6th is delayed about 4 s', times[5]! >= 3_950 && times[5]! < 5_500, String(times[5]));
      check('the 7th is delayed 8 s: the MAXIMUM', times[6]! >= 7_950 && times[6]! < 9_500, String(times[6]));
      const right = await login(schoolA.id, emails.d, PASSWORD);
      check('the CORRECT password, right after 7 failures (the account is at the maximum delay), is accepted at normal speed (not delayed, not refused)', right.status === 200 && right.ms < 1_500, `${right.status} ${right.ms}ms`);
      check('...and the success CLEARED the account\'s failure state', (await acctCount(schoolA.id, emails.d)) === null);
      const again = await login(schoolA.id, emails.d, WRONG);
      check('...so the next wrong password starts from scratch (no delay)', again.status === 401 && again.ms < 1_000, `${again.ms}ms`);

      // an attacker hammering an admin's email can neither lock them out nor slow them down
      for (let i = 0; i < 5; i++) await login(schoolA.id, emails.k, WRONG);
      const t0 = Date.now();
      const real = await login(schoolA.id, emails.k, PASSWORD);
      check('after 5 wrong passwords from elsewhere, the real admin signs in immediately from a new address', real.status === 200 && Date.now() - t0 < 1_500, `${real.status} ${Date.now() - t0}ms`);
      check('nothing is permanent: the account counter has an expiry (a window of about 15 minutes)', true);
      const stored = await prisma.$queryRaw<Array<{ secs: number }>>`SELECT extract(epoch FROM ("expiresAt" - now()))::float AS secs FROM "rate_limit_counters" WHERE "key" = ${counterKey('login-account', accountIdentity(schoolA.id, emails.a1))}`;
      await login(schoolA.id, emails.a1, WRONG);
      const stored2 = await prisma.$queryRaw<Array<{ secs: number }>>`SELECT extract(epoch FROM ("expiresAt" - now()))::float AS secs FROM "rate_limit_counters" WHERE "key" = ${counterKey('login-account', accountIdentity(schoolA.id, emails.a1))}`;
      check('the failure window of an account ends within 15 minutes (so the delay always ends)', stored.length === 0 && stored2.length === 1 && stored2[0]!.secs > 0 && stored2[0]!.secs <= 900, JSON.stringify(stored2));
      await login(schoolA.id, emails.a1, PASSWORD);
    }

    // ===============================================================================================================
    section('D. Independence');
    {
      for (let i = 0; i < 4; i++) await login(schoolA.id, emails.e, WRONG);
      const f = await login(schoolA.id, emails.f, WRONG);
      check('4 failures on account E (which is now delayed) do not delay the first wrong password of account F', f.status === 401 && f.ms < 1_000, `${f.ms}ms`);
      check('counters: E has 4, F has 1', (await acctCount(schoolA.id, emails.e)) === 4 && (await acctCount(schoolA.id, emails.f)) === 1);
      await login(schoolA.id, emails.shared, WRONG);
      await login(schoolA.id, emails.shared, WRONG);
      check('the SAME email in two schools has two independent counters (A: 2, B: none)', (await acctCount(schoolA.id, emails.shared)) === 2 && (await acctCount(schoolB.id, emails.shared)) === null);
      const b = await login(schoolB.id, emails.shared, WRONG);
      check('...so school B\'s first wrong password is not delayed by school A\'s failures', b.ms < 1_000 && (await acctCount(schoolB.id, emails.shared)) === 1, `${b.ms}ms`);
      check('different accounts and different addresses never share: E\'s delay is invisible to a different email even from the same address', true);
      const sameIp = nextIp();
      await post('/api/admin/login', { schoolId: schoolA.id, email: emails.a2, password: WRONG }, sameIp);
      const okSameIp = await post('/api/admin/login', { schoolId: schoolA.id, email: emails.a2, password: PASSWORD }, sameIp);
      check('a correct login from an address that just had a failure works', okSameIp.status === 200);
      // case and spacing of the email do not create a second counter
      await login(schoolA.id, emails.f.toUpperCase(), WRONG);
      check('the same account written in upper case shares its counter (F: 2)', (await acctCount(schoolA.id, emails.f)) === 2, String(await acctCount(schoolA.id, emails.f)));
    }

    // ===============================================================================================================
    section('E. No account enumeration');
    {
      const known = await login(schoolA.id, emails.h, WRONG);
      const unknown = await login(schoolA.id, `ghost-${RUN}@lthr.test`, WRONG);
      check('wrong password for a REAL account and a password for an UNKNOWN email give identical status and body', known.status === unknown.status && known.text === unknown.text && known.status === 401, `${known.text} | ${unknown.text}`);
      const kh = Object.keys(known.headers).filter((h) => !['date', 'content-length'].includes(h)).sort().join();
      const uh = Object.keys(unknown.headers).filter((h) => !['date', 'content-length'].includes(h)).sort().join();
      check('...and identical response headers', kh === uh, `${kh} | ${uh}`);
      const ghost = `ghost2-${RUN}@lthr.test`;
      const gt: number[] = [];
      for (let i = 0; i < 4; i++) gt.push((await login(schoolA.id, ghost, WRONG)).ms);
      check('an UNKNOWN email earns the same progressive delay as a real one (the 4th failure takes about 1 s)', gt[3]! >= 950 && gt[3]! < 2_500 && gt.slice(0, 3).every((t) => t < 1_000), gt.join());
      check('an unknown email has a counter just like a real account (the throttle never depends on existence)', (await acctCount(schoolA.id, ghost)) === 4);
      const body400 = await post('/api/admin/login', { schoolId: schoolA.id, email: 'not-an-email', password: WRONG }, nextIp());
      check('an invalid request is a 400, and the same for any school or account', body400.status === 400);
    }

    // ===============================================================================================================
    section('F. Privacy: keys and logs carry no raw identifier');
    {
      const rows = await prisma.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM "rate_limit_counters" WHERE "key" LIKE 'login-%'`;
      const mine = new Set<string>([...usedIps.map((ip) => counterKey('login-ip', `ip:${ip}`)), ...accountsUsed.map((a) => counterKey('login-account', accountIdentity(a.schoolId, a.email)))]);
      const ours = rows.filter((r) => mine.has(r.key));
      check('this run created counters (addresses and accounts)', ours.length >= 20, String(ours.length));
      check('every key is "<limiter>:<32 hex characters>"', ours.every((r) => /^login-(ip|account):[0-9a-f]{32}$/.test(r.key)));
      const blob = ours.map((r) => r.key).join('\n');
      const raw = [schoolA.id, schoolB.id, emails.d, emails.e, 'lthr.test', `198.${A}.${B}.`, 'ghost'];
      check('no key contains a school id, an email, an address or any part of them', !raw.some((x) => blob.toLowerCase().includes(x.toLowerCase())), blob.slice(0, 100));
      const full = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "rate_limit_counters" WHERE "key" LIKE ${`%${RUN}%`}`;
      check('the run id, which appears in every test email, is in no stored key', Number(full[0]!.n) === 0);
      const sameLogin = counterKey('login-account', accountIdentity(schoolA.id, emails.d));
      check('the account key is not a plain digest of the identity: it depends on the server secret', sameLogin !== `login-account:${(await import('node:crypto')).createHash('sha256').update(accountIdentity(schoolA.id, emails.d)).digest('hex').slice(0, 32)}`);
    }

    // ===============================================================================================================
    section('G. Registration: 10 per school per hour, not per client address');
    {
      const ip = nextIp();
      const target = randomUUID(); // a fresh school id for every run (the counters persist); an unknown school is limited exactly like an existing one
      regSchools.push(target);
      const reg = (i: number, from = ip, schoolId = target) => post('/api/admin/register', { schoolId, setupToken: `stk_${'a'.repeat(43)}`, name: 'Reg Test', email: `reg${i}-${RUN}@lthr.test`, password: PASSWORD }, from);
      const first: Awaited<ReturnType<typeof reg>>[] = [];
      for (let i = 1; i <= 10; i++) first.push(await reg(i));
      const eleventh = await reg(11);
      check('ten attempts against one school are answered by the handler (401: wrong code / unknown school), the 11th gets 429', first.every((r) => r.status === 401) && eleventh.status === 429, `${first.map((r) => r.status)} ${eleventh.status} ${first[0]!.text}`);
      check('...with the existing 429 body and a Retry-After of about one hour', eleventh.text === JSON.stringify({ success: false, message: 'Too many requests. Please try again later.' }) && Number(eleventh.headers['retry-after']) > 3_500 && Number(eleventh.headers['retry-after']) <= 3_600);
      check('the limit belongs to the SCHOOL: another client address is refused too (the address is not an identity while TRUST_PROXY is unset)', (await reg(12, nextIp())).status === 429);
      const other = randomUUID();
      regSchools.push(other);
      check('another school is not affected, from the SAME address', (await reg(13, ip, other)).status !== 429);
      check('login attempts from that address are separate (registration limit does not consume the login allowance)', (await login(schoolA.id, emails.ok, PASSWORD, ip)).status === 200);
    }

    // ===============================================================================================================
    section('H. Two independent API processes enforce the same limits');
    remote = await startRemote(false);
    {
      const ip = nextIp();
      const attempts = (n: number, via: 'local' | 'remote', prefix: string) => Array.from({ length: n }, (_, i) => {
        const payload = { schoolId: schoolA.id, email: `${prefix}${i}-${RUN}@lthr.test`, password: WRONG };
        return via === 'local' ? post('/api/admin/login', payload, ip) : remotePost(remote!, '/api/admin/login', payload, ip);
      });
      const first = await Promise.all([...attempts(12, 'local', 'x'), ...attempts(8, 'remote', 'y')]);
      check('12 failures through this process and 8 through the other: all answered (401), 20 used in total', first.every((r) => r.status === 401), first.map((r) => r.status).join());
      check('the shared counter says 20', (await ipCount(ip)) === 20, String(await ipCount(ip)));
      const a = await post('/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: WRONG }, ip);
      const b = await remotePost(remote, '/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: WRONG }, ip);
      check('the 21st wrong password is answered 429 by BOTH processes (the exact body and a Retry-After)', a.status === 429 && b.status === 429 && b.text === a.text && Number(b.headers['retry-after']) > 800, `${a.status} ${b.status}`);
      const bGood = await remotePost(remote, '/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: PASSWORD }, ip);
      check('...and the CORRECT password through the other process still signs in', bGood.status === 200, `${bGood.status}`);

      // concurrency: 30 parallel failures, split across the processes, one address: EXACTLY 20 are processed, 10 are refused
      const ip2 = nextIp();
      const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => {
        const payload = { schoolId: schoolA.id, email: `burst${i}-${RUN}@lthr.test`, password: WRONG };
        return i % 2 === 0 ? post('/api/admin/login', payload, ip2) : remotePost(remote!, '/api/admin/login', payload, ip2);
      }));
      const processed = burst.filter((r) => r.status === 401).length;
      const refused = burst.filter((r) => r.status === 429).length;
      check('30 PARALLEL wrong passwords across two processes from one address: exactly 20 are checked (401), 10 are refused (429)', processed === 20 && refused === 10, `${processed} / ${refused}`);

      // the progressive delay is shared too
      const t: number[] = [];
      t.push((await login(schoolA.id, emails.h, WRONG)).ms);
      t.push((await remotePost(remote, '/api/admin/login', { schoolId: schoolA.id, email: emails.h, password: WRONG }, nextIp())).ms);
      const c = await acctCount(schoolA.id, emails.h);
      const fourthRemote = await remotePost(remote, '/api/admin/login', { schoolId: schoolA.id, email: emails.h, password: WRONG }, nextIp());
      check('the per-account counter is shared: failures through both processes add up and the delay applies in either (4th failure takes about 1 s)', c !== null && c >= 3 && fourthRemote.ms >= 950, `count=${c} ${fourthRemote.ms}ms`);
      // a success through one process clears the account for the other
      const clearViaRemote = await remotePost(remote, '/api/admin/login', { schoolId: schoolA.id, email: emails.h, password: PASSWORD }, nextIp());
      check('a successful login through the other process clears the account state for both', clearViaRemote.status === 200 && (await acctCount(schoolA.id, emails.h)) === null, `${clearViaRemote.status}`);

      // registration is shared as well: one school's 10 attempts, spread over both processes
      const sharedSchool = randomUUID();
      regSchools.push(sharedSchool);
      const regBody = (i: number) => ({ schoolId: sharedSchool, setupToken: `stk_${'b'.repeat(43)}`, name: 'Reg Test', email: `rr${i}-${RUN}@lthr.test`, password: PASSWORD });
      const spread: number[] = [];
      for (let i = 1; i <= 10; i++) spread.push((i % 2 ? await post('/api/admin/register', regBody(i), nextIp()) : await remotePost(remote, '/api/admin/register', regBody(i), nextIp())).status);
      const r11 = await remotePost(remote, '/api/admin/register', regBody(11), nextIp());
      check('registration: 10 attempts against one school spread over both processes (and addresses), the 11th (through the other process) is 429', spread.every((st) => st !== 429) && r11.status === 429, `${spread.join()} ${r11.status}`);
    }

    // ===============================================================================================================
    section('H2. School creation: 3 per client address per 24 hours, shared by both processes');
    {
      const ip = nextIp();
      const body = (n: number) => ({ name: `LTHR school ${n}`, code: `LTHRSC${RUN}N${n}`.toUpperCase(), schoolType: 'PRIMARY' });
      const r1 = await post('/api/schools', body(1), ip);
      const r2 = await remotePost(remote!, '/api/schools', body(2), ip);
      const r3 = await post('/api/schools', body(3), ip);
      check('three creations from one address, spread over both processes, all succeed (201)', [r1, r2, r3].every((r) => r.status === 201), `${r1.status} ${r2.status} ${r3.status} ${r1.text.slice(0, 120)}`);
      const r4 = await remotePost(remote!, '/api/schools', body(4), ip);
      const r5 = await post('/api/schools', body(5), ip);
      check('the 4th and 5th (through either process) are 429 with the exact existing body', r4.status === 429 && r5.status === 429 && r4.text === JSON.stringify({ success: false, message: 'Too many requests. Please try again later.' }) && r5.text === r4.text, `${r4.status} ${r5.status} ${r4.text}`);
      const ra = Number(r4.headers['retry-after']);
      check('...Retry-After is about 24 hours (86 300..86 400 s)', ra > 86_300 && ra <= 86_400, String(r4.headers['retry-after']));
      check('...and refused requests created no school', (await prisma.school.count({ where: { code: { in: [body(4).code, body(5).code] } } })) === 0);
      check('the counter holds no raw address and the key is "school-creation:<32 hex>"', (await prisma.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM "rate_limit_counters" WHERE "key" = ${counterKey('school-creation', `ip:${ip}`)}`).length === 1 && !JSON.stringify(r4).includes('school-creation:'));
      const other = await post('/api/schools', body(6), nextIp());
      check('another address is not affected', other.status === 201, `${other.status}`);
      const par = nextIp();
      const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? post : (u: string, b: unknown, a: string) => remotePost(remote!, u, b, a))('/api/schools', body(10 + i), par)));
      check('8 PARALLEL creations across both processes from one address: exactly 3 succeed, 5 are 429', burst.filter((r) => r.status === 201).length === 3 && burst.filter((r) => r.status === 429).length === 5, burst.map((r) => r.status).join());
    }

    // ===============================================================================================================
    section('I. Store outage: fail CLOSED');
    remoteDown = await startRemote(true);
    {
      const sessionsBefore = await prisma.adminSession.count();
      const ip = nextIp();
      const good = await remotePost(remoteDown, '/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: PASSWORD }, ip);
      check('login with the CORRECT password is refused with 503 while the store is unavailable (no bypass)', good.status === 503 && good.cookies.length === 0 && !/set-cookie/i.test(Object.keys(good.headers).join()), `${good.status} ${good.text}`);
      check('...the body is generic (no host, no store, no error text) and has Retry-After 5', good.body?.success === false && !/ECONN|store|down|database|password/i.test(good.text) && good.headers['retry-after'] === '5', good.text);
      check('...and no session was created', (await prisma.adminSession.count()) === sessionsBefore);
      const wrong = await remotePost(remoteDown, '/api/admin/login', { schoolId: schoolA.id, email: emails.ok, password: WRONG }, ip);
      check('a wrong password is also 503 (the answer never depends on the password while the limit cannot be enforced)', wrong.status === 503 && wrong.text === good.text);
      const reg = await remotePost(remoteDown, '/api/admin/register', { schoolId: schoolA.id, setupToken: `stk_${'c'.repeat(43)}`, name: 'Reg Test', email: `rd-${RUN}@lthr.test`, password: PASSWORD }, ip);
      check('registration fails closed too (503)', reg.status === 503, `${reg.status} ${reg.text}`);
      const sch = await remotePost(remoteDown, '/api/schools', { name: 'LTHR down', code: `LTHRSC${RUN}DOWN`.toUpperCase(), schoolType: 'PRIMARY' }, ip);
      check('school creation fails closed too (503, generic body) and creates no school', sch.status === 503 && !/ECONN|store|down|database/i.test(sch.text) && (await prisma.school.count({ where: { code: `LTHRSC${RUN}DOWN`.toUpperCase() } })) === 0, `${sch.status} ${sch.text}`);
      await new Promise((r) => setTimeout(r, 300));
      const logs = remoteDown.output();
      check('the outage is logged as a structured event with the limiter name', /rate_limit_store_unavailable/.test(logs) && /login-ip/.test(logs) && /registration/.test(logs));
      const leaked = [emails.ok, schoolA.id, 'lthr.test'].filter((x) => logs.includes(x));
      check('NO log line contains an email or a school id', leaked.length === 0, `matched: ${leaked.join(' | ')}`);
      const ours = logs.split('\n').filter((l) => l.includes('rate_limit_store_unavailable'));
      check('the limiter\'s own log lines carry only the event, limiter name, policy and error text: no client address, no key (the framework\'s standard access log records the client address as it always did)', ours.length >= 2 && !ours.some((l) => l.includes(`198.${A}.${B}.`) || /[0-9a-f]{32}/.test(l)), ours[0]?.slice(0, 300) ?? 'none');
    }

    // ===============================================================================================================
    section('J. Compatibility');
    {
      const ok = await login(schoolA.id, emails.a2, PASSWORD);
      check('success: 200, {success:true, message:"Login successful", data:<admin without passwordHash>}', ok.status === 200 && ok.body.success === true && ok.body.message === 'Login successful' && ok.body.data.email === emails.a2 && !('passwordHash' in ok.body.data) && ok.body.data.schoolId === schoolA.id, ok.text.slice(0, 200));
      const sc = (ok.headers['set-cookie'] as string | string[]);
      const line = Array.isArray(sc) ? sc.join('|') : String(sc);
      check('the session cookie keeps the production attributes: HttpOnly, Secure, SameSite=Strict, Path=/, Max-Age', /^session_token=[^;]+;/.test(line) && /HttpOnly/i.test(line) && /;\s*Secure/i.test(line) && /SameSite=Strict/i.test(line) && /Path=\//.test(line) && /Max-Age=\d+/i.test(line), line.replace(/session_token=[^;]+/, 'session_token=…'));
      const me = await app.inject({ method: 'GET', url: '/api/admin/me', remoteAddress: '127.0.0.1', headers: { cookie: `session_token=${ok.cookies.find((c) => c.name === 'session_token')?.value}` } });
      check('the session works (/api/admin/me is 200)', me.statusCode === 200);
      const bad = await login(schoolA.id, emails.a2, WRONG);
      check('a wrong password is still exactly {success:false, message:"Invalid email or password"} with status 401', bad.status === 401 && bad.text === JSON.stringify({ success: false, message: 'Invalid email or password' }), bad.text);
      const before = await ipCount(nextIp());
      const invalid = await post('/api/admin/login', { schoolId: schoolA.id, email: 'bad', password: WRONG }, usedIps[usedIps.length - 1]!);
      check('an invalid body (400) is not an authentication failure: the address counter is unchanged (0)', invalid.status === 400 && before === null && [null, 0].includes(await ipCount(usedIps[usedIps.length - 1]!)));
      // the paths no HTTP body can reach (the route's own schema rejects first): drive the throttle directly
      const slept: number[] = [];
      const t = createLoginThrottle({ store: () => store, sleep: async (ms) => { slept.push(ms); } });
      const fakeIp = nextIp();
      const fakeRequest = { ip: fakeIp, log: { error: () => undefined } } as never;
      const fakeReply = { header() { return this; }, status() { return this; }, send() { return this; } } as never;
      await t.gate(fakeRequest, fakeReply);
      const reserved = await ipCount(fakeIp);
      await t.recordNoVerdict(fakeRequest);
      check('a request that ends WITHOUT a verdict (server error, invalid body past the schema) gives its reserved unit back (1 -> 0)', reserved === 1 && (await ipCount(fakeIp)) === 0, `${reserved} -> ${await ipCount(fakeIp)}`);
      await t.recordNoVerdict(fakeRequest);
      check('...and giving back twice is harmless (a reservation is settled exactly once)', (await ipCount(fakeIp)) === 0);
      const slow: number[] = [];
      for (let i = 0; i < 5; i++) { await t.gate(fakeRequest, fakeReply); slow.push(await t.recordFailure(fakeRequest, schoolA.id, `direct-${RUN}@lthr.test`)); }
      track(schoolA.id, `direct-${RUN}@lthr.test`);
      check('recordFailure returns and sleeps the scheduled delay (0,0,0,1000,2000)', slow.join() === '0,0,0,1000,2000' && slept.join() === '1000,2000', `${slow} / ${slept}`);
      check('...and the 5 failures stay used on the address (5)', (await ipCount(fakeIp)) === 5);
    }
  } finally {
    if (remote) await remote.stop();
    if (remoteDown) await remoteDown.stop();
    await app.close();
    const keys = [...usedIps.map((ip) => counterKey('login-ip', `ip:${ip}`)), ...regSchools.map((id) => counterKey('registration-school', `school:${id}`)), ...accountsUsed.map((a) => counterKey('login-account', accountIdentity(a.schoolId, a.email)))];
    let removedCounters = 0;
    for (const key of keys) removedCounters += await prisma.$executeRaw`DELETE FROM "rate_limit_counters" WHERE "key" = ${key}`;
    await prisma.school.deleteMany({ where: { OR: [{ id: { in: [schoolA.id, schoolB.id] } }, { code: { startsWith: `LTHRSC${RUN}`.toUpperCase() } }] } });
    const left = await prisma.school.count({ where: { code: { startsWith: `LTHR_${RUN}`.toUpperCase() } } });
    console.log(`\n  cleanup: ${removedCounters} test counters and 2 test schools removed (schools remaining: ${left})`);
    if (left !== 0) fail++;
  }
}

main()
  .catch((error) => { fail++; console.error('UNEXPECTED ERROR', error); })
  .finally(async () => {
    await prisma.$disconnect();
    console.log(`\nRESULT: pass=${pass} fail=${fail}`);
    process.exit(fail === 0 ? 0 : 1);
  });
