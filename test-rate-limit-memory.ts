// Phase A of the rate-limit work: the hardened IN-MEMORY limiter. NO DATABASE is touched.
//
//   A  Retry-After: exact values from the real window reset, never 0, only that one header
//   B  the 429 body is unchanged, through a real Fastify app
//   C  windows expire and restart (fake clock, exact)
//   D  the store is bounded (cap, eviction order, expired entries dropped first, a flood of distinct clients)
//   E  cleanup: expired entries are removed, the timer does not keep the process alive
//   F  the startup settings (RATE_LIMIT_MAX_ENTRIES / RATE_LIMIT_CLEANUP_INTERVAL_SECONDS) are validated and never echoed
//   G  client identity is unchanged (IPv4, IPv4-mapped IPv6, IPv6 /64) and TRUST_PROXY spoofing still does not help
//
// Run with   NODE_ENV=production npx tsx test-rate-limit-memory.ts
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import Fastify from 'fastify';
import { buildApp } from './src/app.js';
import { resolveMemoryStoreSettings } from './src/config/rate-limit.js';
import { DEFAULT_MEMORY_STORE_SETTINGS, configureMemoryStore, createRateLimiter, memoryStoreSize, purgeExpiredRateLimits } from './src/middleware/rate-limit.middleware.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);
const throwsWith = (fn: () => unknown, re: RegExp): boolean => { try { fn(); return false; } catch (e) { return re.test((e as Error).message); } };

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const realNow = Date.now;
let clock = 1_800_000_000_000;
const freeze = (): void => { Date.now = () => clock; };
const unfreeze = (): void => { Date.now = realNow; };

interface Outcome { status: number; headers: Record<string, string>; body: unknown }
async function call(limiter: ReturnType<typeof createRateLimiter>, ip: string): Promise<Outcome> {
  const out: Outcome = { status: 200, headers: {}, body: undefined };
  const reply = {
    header(name: string, value: string) { out.headers[name] = value; return this; },
    status(code: number) { out.status = code; return this; },
    send(body: unknown) { out.body = body; return this; },
  };
  await limiter({ ip } as never, reply as never);
  return out;
}
let seq = 0;
const uniq = (): string => `mem-${Date.now().toString(36)}-${seq++}`;

async function main(): Promise<void> {
  const defaults = { ...DEFAULT_MEMORY_STORE_SETTINGS };

  try {
    // ===============================================================================================================
    section('A. Retry-After comes from the real window reset');
    freeze();
    {
      const limiter = createRateLimiter(uniq(), 2, 60_000);
      const ip = '198.51.100.1';
      clock += 1_000;
      const r1 = await call(limiter, ip); // window starts now: resets at +60 s
      const r2 = await call(limiter, ip);
      check('requests under the limit carry NO Retry-After and no rate-limit headers', r1.status === 200 && r2.status === 200 && Object.keys(r1.headers).length === 0);
      const r3 = await call(limiter, ip);
      check('the first request over the limit: 429 with Retry-After: 60 (the whole window)', r3.status === 429 && r3.headers['Retry-After'] === '60', JSON.stringify(r3.headers));
      check('the only header set is Retry-After (no X-RateLimit-*)', Object.keys(r3.headers).join() === 'Retry-After');
      clock += 12_000;
      check('12 s later: Retry-After: 48', (await call(limiter, ip)).headers['Retry-After'] === '48');
      clock += 47_300; // 59.3 s into the window: 0.7 s left
      check('0.7 s left rounds UP to 1, so a client that waits that long is allowed', (await call(limiter, ip)).headers['Retry-After'] === '1');
      clock += 600; // 59.9 s into the window: 100 ms left
      const r = await call(limiter, ip);
      check('with 100 ms left the value is 1, never 0', r.status === 429 && r.headers['Retry-After'] === '1', JSON.stringify(r.headers));
      clock += 100; // exactly at the reset
      check('exactly at the reset the request is allowed again', (await call(limiter, ip)).status === 200);
    }
    {
      const limiter = createRateLimiter(uniq(), 1, 90_500);
      await call(limiter, '198.51.100.2');
      const r = await call(limiter, '198.51.100.2');
      check('a window of 90.5 s gives Retry-After: 91 (rounded up)', r.headers['Retry-After'] === '91', JSON.stringify(r.headers));
      const header = Number(r.headers['Retry-After']);
      clock += header * 1000;
      check('a client that waits exactly the advertised Retry-After is allowed (the value is never too small)', (await call(limiter, '198.51.100.2')).status === 200);
    }
    {
      // the Retry-After is per CLIENT window: a client that started later gets a later reset
      const limiter = createRateLimiter(uniq(), 1, 10_000);
      await call(limiter, '198.51.100.3');
      clock += 4_000;
      await call(limiter, '198.51.100.4');
      const a = await call(limiter, '198.51.100.3');
      const b = await call(limiter, '198.51.100.4');
      check('each client\'s Retry-After follows its OWN window (6 and 10)', a.headers['Retry-After'] === '6' && b.headers['Retry-After'] === '10', `${a.headers['Retry-After']} ${b.headers['Retry-After']}`);
    }

    // ===============================================================================================================
    section('B. The 429 response through a real Fastify app (same status, same body)');
    unfreeze();
    {
      const app = Fastify();
      app.post('/limited', { config: { public: true }, preHandler: createRateLimiter(uniq(), 1, 60_000) }, async () => ({ ok: true }));
      const ok = await app.inject({ method: 'POST', url: '/limited', remoteAddress: '203.0.113.5' });
      const limited = await app.inject({ method: 'POST', url: '/limited', remoteAddress: '203.0.113.5' });
      check('under the limit the handler runs (200)', ok.statusCode === 200 && ok.headers['retry-after'] === undefined);
      check('over the limit: 429 and the body is exactly {success:false,message:"Too many requests. Please try again later."}', limited.statusCode === 429 && limited.body === JSON.stringify({ success: false, message: 'Too many requests. Please try again later.' }), limited.body);
      const ra = Number(limited.headers['retry-after']);
      check('Retry-After is a whole number of seconds within the window (1..60)', Number.isInteger(ra) && ra >= 1 && ra <= 60, String(limited.headers['retry-after']));
      check('no X-RateLimit-* or other rate-limit headers are sent', !Object.keys(limited.headers).some((h) => /ratelimit|rate-limit/i.test(h)));
      check('the body carries no count, window, key or identifier', !/\d/.test(limited.body));
      await app.close();
    }

    // ===============================================================================================================
    section('C. Window expiry and restart');
    freeze();
    {
      const limiter = createRateLimiter(uniq(), 2, 5_000);
      const ip = '198.51.100.10';
      const first = [(await call(limiter, ip)).status, (await call(limiter, ip)).status, (await call(limiter, ip)).status];
      clock += 4_999;
      const still = (await call(limiter, ip)).status;
      clock += 1;
      const after = [(await call(limiter, ip)).status, (await call(limiter, ip)).status, (await call(limiter, ip)).status];
      check('200,200,429, still blocked 1 ms before the end, then a FRESH window (200,200,429)', first.join() === '200,200,429' && still === 429 && after.join() === '200,200,429', `${first} ${still} ${after}`);
      const other = await call(limiter, '198.51.100.11');
      check('another client was never affected', other.status === 200);
    }

    // ===============================================================================================================
    section('D. The store is bounded');
    {
      purgeExpiredRateLimits(clock + 10 ** 12); // empty it (everything is "expired" in the far future)
      configureMemoryStore({ maxEntries: 100, cleanupIntervalMs: 60_000 });
      const limiter = createRateLimiter(uniq(), 5, 60_000);
      for (let i = 0; i < 1_000; i++) await call(limiter, `10.${Math.floor(i / 250)}.${i % 250}.1`);
      check('a flood of 1000 distinct clients never holds more than the cap (100)', memoryStoreSize() <= 100, String(memoryStoreSize()));
      check('...and the store is not empty (it keeps the most recent clients)', memoryStoreSize() === 100, String(memoryStoreSize()));
    }
    {
      purgeExpiredRateLimits(clock + 10 ** 12);
      configureMemoryStore({ maxEntries: 3, cleanupIntervalMs: 60_000 });
      const limiter = createRateLimiter(uniq(), 1, 60_000);
      await call(limiter, '198.51.100.21'); await call(limiter, '198.51.100.22'); await call(limiter, '198.51.100.23');
      const blocked = await call(limiter, '198.51.100.21'); // second request of .21 while it is still tracked
      check('below the cap, a client over its limit is blocked as normal', blocked.status === 429);
      await call(limiter, '198.51.100.24'); // the store is full: the OLDEST (.21) is evicted
      check('at the cap the oldest counter is evicted to make room (size stays 3)', memoryStoreSize() === 3);
      check('the evicted client starts a fresh window (documented, bounded-memory trade-off)', (await call(limiter, '198.51.100.21')).status === 200);
      check('a newer client that is still tracked keeps its counter', (await call(limiter, '198.51.100.24')).status === 429);
    }
    {
      purgeExpiredRateLimits(clock + 10 ** 12);
      configureMemoryStore({ maxEntries: 3, cleanupIntervalMs: 60_000 });
      const shortWin = createRateLimiter(uniq(), 1, 1_000);
      const longWin = createRateLimiter(uniq(), 1, 600_000);
      await call(longWin, '198.51.100.31');
      await call(shortWin, '198.51.100.32'); await call(shortWin, '198.51.100.33');
      clock += 5_000; // the two short windows are over
      await call(longWin, '198.51.100.34');
      check('when full, EXPIRED entries are dropped before live ones: the long-window client is still tracked', (await call(longWin, '198.51.100.31')).status === 429 && memoryStoreSize() <= 3);
    }
    {
      configureMemoryStore({ maxEntries: 5, cleanupIntervalMs: 60_000 });
      const limiter = createRateLimiter(uniq(), 1, 60_000);
      for (let i = 0; i < 5; i++) await call(limiter, `198.51.100.${40 + i}`);
      configureMemoryStore({ maxEntries: 2, cleanupIntervalMs: 60_000 });
      check('lowering the cap trims the store to the new cap', memoryStoreSize() === 2, String(memoryStoreSize()));
    }

    // ===============================================================================================================
    section('E. Cleanup');
    {
      purgeExpiredRateLimits(clock + 10 ** 12);
      configureMemoryStore({ maxEntries: 1_000, cleanupIntervalMs: 60_000 });
      const short = createRateLimiter(uniq(), 1, 1_000);
      const long = createRateLimiter(uniq(), 1, 600_000);
      for (let i = 0; i < 10; i++) await call(short, `198.51.100.${50 + i}`);
      for (let i = 0; i < 4; i++) await call(long, `198.51.100.${70 + i}`);
      check('14 counters are held', memoryStoreSize() === 14, String(memoryStoreSize()));
      clock += 2_000;
      check('purge removes exactly the 10 expired counters and keeps the 4 live ones', purgeExpiredRateLimits(clock) === 10 && memoryStoreSize() === 4);
      check('a second purge removes nothing', purgeExpiredRateLimits(clock) === 0);
    }
    unfreeze();
    {
      // the scheduled cleanup really runs (real timer, short interval)
      purgeExpiredRateLimits(Date.now() + 10 ** 12);
      configureMemoryStore({ maxEntries: 1_000, cleanupIntervalMs: 1_000 });
      const limiter = createRateLimiter(uniq(), 1, 300);
      for (let i = 0; i < 5; i++) await call(limiter, `198.51.100.${90 + i}`);
      const before = memoryStoreSize();
      await new Promise((r) => setTimeout(r, 1_700));
      check('the cleanup timer removes expired counters by itself', before === 5 && memoryStoreSize() === 0, `${before} -> ${memoryStoreSize()}`);
    }
    {
      // the timer is unref'd: a process whose only remaining work is the cleanup timer exits by itself
      const { spawnSync } = await import('node:child_process');
      const script = "import('./src/middleware/rate-limit.middleware.ts').then(() => console.log('LOADED'))";
      const started = Date.now();
      const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { cwd: process.cwd(), encoding: 'utf8', timeout: 20_000 });
      check('a process that only imported the limiter exits on its own (the cleanup timer is unref\'d)', r.status === 0 && /LOADED/.test(r.stdout) && r.signal === null && Date.now() - started < 19_000, `status=${r.status} signal=${r.signal} ${r.stderr.slice(0, 200)}`);
    }

    // ===============================================================================================================
    section('F. Startup settings');
    {
      const d = resolveMemoryStoreSettings({});
      check('defaults: 50000 entries, cleanup every 60 s', d.maxEntries === 50_000 && d.cleanupIntervalMs === 60_000 && defaults.maxEntries === 50_000);
      const c = resolveMemoryStoreSettings({ RATE_LIMIT_MAX_ENTRIES: '2000', RATE_LIMIT_CLEANUP_INTERVAL_SECONDS: '30' });
      check('valid values are used', c.maxEntries === 2_000 && c.cleanupIntervalMs === 30_000);
      check('empty values mean default', resolveMemoryStoreSettings({ RATE_LIMIT_MAX_ENTRIES: '  ', RATE_LIMIT_CLEANUP_INTERVAL_SECONDS: '' }).maxEntries === 50_000);
      const bad = ['abc', '-5', '1.5', '10 0', '999', '1000001', '99999999999999999999'];
      check('invalid RATE_LIMIT_MAX_ENTRIES is a startup error', bad.every((v) => throwsWith(() => resolveMemoryStoreSettings({ RATE_LIMIT_MAX_ENTRIES: v }), /RATE_LIMIT_MAX_ENTRIES/)));
      check('invalid RATE_LIMIT_CLEANUP_INTERVAL_SECONDS is a startup error', ['abc', '0', '3601', '2.5', '-1'].every((v) => throwsWith(() => resolveMemoryStoreSettings({ RATE_LIMIT_CLEANUP_INTERVAL_SECONDS: v }), /RATE_LIMIT_CLEANUP_INTERVAL_SECONDS/)));
      check('the error never contains the rejected value', !throwsWith(() => resolveMemoryStoreSettings({ RATE_LIMIT_MAX_ENTRIES: 'sentinel-value-7731' }), /sentinel-value-7731/));
      let startupError = '';
      try { await buildApp({ env: { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', RATE_LIMIT_MAX_ENTRIES: 'many' } }); } catch (e) { startupError = (e as Error).message; }
      check('through buildApp(): a bad value stops the app at startup', /RATE_LIMIT_MAX_ENTRIES/.test(startupError), startupError);
      const app = await buildApp({ env: { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', RATE_LIMIT_MAX_ENTRIES: '1234', RATE_LIMIT_CLEANUP_INTERVAL_SECONDS: '5' } });
      await app.close();
      configureMemoryStore({ ...DEFAULT_MEMORY_STORE_SETTINGS });
      check('through buildApp(): valid values are accepted', true);
    }

    // ===============================================================================================================
    section('G. Client identity and proxy trust are unchanged (the key function and the spoofing protections)');
    {
      const limiter = createRateLimiter(uniq(), 2, 60_000);
      check('IPv4-mapped IPv6 is the same client as the IPv4 address', (await call(limiter, '203.0.113.7')).status === 200 && (await call(limiter, '::ffff:203.0.113.7')).status === 200 && (await call(limiter, '203.0.113.7')).status === 429);
      const v6 = createRateLimiter(uniq(), 2, 60_000);
      check('an IPv6 client is limited as its whole /64', (await call(v6, '2001:db8:5:6::1')).status === 200 && (await call(v6, '2001:db8:5:6:ffff::2')).status === 200 && (await call(v6, '2001:db8:5:6:1:2:3:4')).status === 429 && (await call(v6, '2001:db8:5:7::1')).status === 200);
      const direct = await buildApp({ env: { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent' } });
      direct.post('/__limited', { config: { public: true }, preHandler: createRateLimiter(uniq(), 2, 60_000) }, async () => ({ ok: true }));
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await direct.inject({ method: 'POST', url: '/__limited', remoteAddress: '203.0.113.40', headers: { 'x-forwarded-for': `10.9.9.${i + 1}` } })).statusCode);
      check('spoofing X-Forwarded-For (no TRUST_PROXY) still does not help: 200,200,429,429', codes.join() === '200,200,429,429', codes.join());
      await direct.close();
    }
  } finally {
    unfreeze();
    configureMemoryStore({ ...DEFAULT_MEMORY_STORE_SETTINGS });
  }
}

main()
  .catch((error) => { fail++; console.error('UNEXPECTED ERROR', error); })
  .finally(() => {
    console.log(`\nRESULT: pass=${pass} fail=${fail}`);
    process.exit(fail === 0 ? 0 : 1);
  });
