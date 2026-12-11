// Phase B of the rate-limit work: the PostgreSQL-backed shared store and the distributed limiter. REAL PostgreSQL (the disposable e2e database only).
//   bash e2e/dashboard/e2e.sh exec npx tsx test-rate-limit-store.ts
//
//   A  the table: columns, primary key, index, CHECK constraints
//   B  atomic counting: parallel hits get the counts 1..N exactly once each; peek writes nothing; parameters are bound (hostile keys are inert)
//   C  windows: Retry-After from the database clock, expiry and restart, independent keys
//   D  cleanup: expired rows only, in batches, safe next to concurrent hits
//   E  the limiter through real Fastify apps: 429 + Retry-After + the unchanged body, keys are hashed, identities are independent
//   F  TWO independent API instances (separate Prisma clients and pools) enforce ONE limit, under concurrency
//   G  store outage: fail CLOSED (503, logged, sanitised), a hung store times out, fail OPEN only when explicitly configured, never silent
//   H  nothing leaks: no key, hash, count or identifier in any response
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import pg from 'pg';
import Fastify, { type FastifyInstance } from 'fastify';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { counterKey, createDistributedRateLimiter, hashIdentifier, setRateLimitKeySecret, withStoreTimeout } from './src/middleware/rate-limit.distributed.js';
import { PostgresRateLimitStore, startRateLimitCleanup, type RateLimitStore } from './src/middleware/rate-limit.store.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const PREFIX = `trl${Date.now().toString(36)}`; // every key this test creates starts with it, so cleanup removes only its own rows
const k = (n: string): string => `${PREFIX}-${n}`;

async function rowCount(like = `${PREFIX}%`): Promise<number> {
  return Number((await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "rate_limit_counters" WHERE "key" LIKE ${like}`)[0]!.n);
}

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);

  // a second, completely independent "API instance": its own Prisma client and its own connection pool
  const pool2 = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
  const prisma2 = new PrismaClient({ adapter: new PrismaPg(pool2), log: ['error'] });
  const store1 = new PostgresRateLimitStore(prisma);
  const store2 = new PostgresRateLimitStore(prisma2);
  const apps: FastifyInstance[] = [];

  try {
    // ===============================================================================================================
    section('A. The table');
    {
      const cols = await prisma.$queryRaw<Array<{ column_name: string; data_type: string; is_nullable: string }>>`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'rate_limit_counters' ORDER BY ordinal_position`;
      check('columns: key text, count integer, expiresAt timestamptz, all NOT NULL', cols.map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}`).join() === 'key:text:NO,count:integer:NO,expiresAt:timestamp with time zone:NO', JSON.stringify(cols));
      const cons = await prisma.$queryRaw<Array<{ conname: string }>>`SELECT conname FROM pg_constraint WHERE conrelid = 'rate_limit_counters'::regclass ORDER BY conname`;
      check('primary key and both CHECK constraints exist', cons.map((c) => c.conname).join() === 'rate_limit_counters_count_check,rate_limit_counters_key_length_check,rate_limit_counters_pkey', cons.map((c) => c.conname).join());
      const idx = await prisma.$queryRaw<Array<{ indexname: string }>>`SELECT indexname FROM pg_indexes WHERE tablename = 'rate_limit_counters' ORDER BY indexname`;
      check('indexes: the primary key and the expiry index (for cleanup)', idx.map((i) => i.indexname).join() === 'rate_limit_counters_expiresAt_idx,rate_limit_counters_pkey', idx.map((i) => i.indexname).join());
      let rejected = 0;
      try { await prisma.$executeRaw`INSERT INTO "rate_limit_counters" ("key","count","expiresAt") VALUES (${k('neg')}, -1, now())`; } catch { rejected++; }
      try { await prisma.$executeRaw`INSERT INTO "rate_limit_counters" ("key","count","expiresAt") VALUES (${'x'.repeat(201)}, 1, now())`; } catch { rejected++; }
      check('the database rejects a negative count and an over-long key', rejected === 2 && (await rowCount(`${PREFIX}-neg`)) === 0);
    }

    // ===============================================================================================================
    section('B. Atomic counting');
    {
      const key = k('atomic');
      const results = await Promise.all(Array.from({ length: 60 }, () => store1.hit(key, 60_000)));
      const counts = results.map((r) => r.count).sort((a, b) => a - b);
      check('60 PARALLEL hits receive exactly the counts 1..60, each once (no lost update, no duplicate)', counts.join() === Array.from({ length: 60 }, (_, i) => i + 1).join());
      const peeked = await store1.peek(key);
      check('peek reads the live counter (60) without changing it', peeked?.count === 60 && (await store1.peek(key))?.count === 60);
      check('peek of a key that was never hit is null and creates no row', (await store1.peek(k('never'))) === null && (await rowCount(k('never'))) === 0);
      const hostile = [`${PREFIX}-a'; DROP TABLE rate_limit_counters; --`, `${PREFIX}-"quoted"`, `${PREFIX}-%_like`, `${PREFIX}-\\backslash`, `${PREFIX}-ünïcode-✓`];
      for (const h of hostile) await store1.hit(h, 60_000);
      check('hostile keys (quotes, SQL, wildcards, unicode) are bound parameters: stored literally, nothing executed', (await rowCount()) >= 1 && (await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "rate_limit_counters"`)[0]!.n >= BigInt(hostile.length) && (await store1.peek(hostile[0]!))?.count === 1);
      const bad: string[] = [];
      for (const [label, fn] of [['empty key', () => store1.hit('', 1000)], ['long key', () => store1.hit('x'.repeat(201), 1000)], ['window 0', () => store1.hit(k('w'), 0)], ['window NaN', () => store1.hit(k('w'), Number.NaN)], ['bad batch', () => store1.cleanupExpired(0)]] as const) {
        try { await fn(); bad.push(label); } catch { /* expected */ }
      }
      check('invalid input is refused before any SQL runs', bad.length === 0, bad.join());
    }

    // ===============================================================================================================
    section('C. Windows, Retry-After and independence');
    {
      const key = k('window');
      const first = await store1.hit(key, 30_000);
      check('a new counter starts at 1 and its Retry-After is the whole window (30)', first.count === 1 && first.retryAfterSeconds === 30, JSON.stringify(first));
      await sleep(1_100);
      const second = await store1.hit(key, 30_000);
      check('the window does NOT restart on later hits: count 2, Retry-After shrank (29)', second.count === 2 && second.retryAfterSeconds === 29, JSON.stringify(second));
      const short = k('short');
      await store1.hit(short, 1_000);
      const s2 = await store1.hit(short, 1_000);
      check('a 1 s window: the second hit counts 2 and Retry-After is 1 (never 0)', s2.count === 2 && s2.retryAfterSeconds === 1, JSON.stringify(s2));
      await sleep(1_100);
      check('peek ignores an expired counter', (await store1.peek(short)) === null);
      const s3 = await store1.hit(short, 1_000);
      check('after the window ended the counter RESTARTS at 1 with a new window', s3.count === 1 && s3.retryAfterSeconds === 1, JSON.stringify(s3));
      check('other keys are untouched by all of this', (await store1.peek(key))?.count === 2 && (await store1.hit(k('other'), 5_000)).count === 1);
      const halfSecond = await store1.hit(k('ceil'), 1_500);
      check('a 1.5 s window rounds up to 2', halfSecond.retryAfterSeconds === 2, JSON.stringify(halfSecond));
    }

    // ===============================================================================================================
    section('D. Cleanup');
    {
      while ((await store1.cleanupExpired(1000)) > 0) { /* start from a table with no expired rows left by other tests */ }
      const live = k('cl-live');
      await store1.hit(live, 600_000);
      for (let i = 0; i < 25; i++) await prisma.$executeRaw`INSERT INTO "rate_limit_counters" ("key","count","expiresAt") VALUES (${k(`cl-old-${i}`)}, 3, now() - interval '1 minute')`;
      check('25 expired rows were inserted', (await rowCount(k('cl-old-%'))) === 25);
      const deleted = [await store1.cleanupExpired(10), await store1.cleanupExpired(10)];
      check('cleanup deletes in batches (10, then 10)', deleted.join() === '10,10' && (await rowCount(k('cl-old-%'))) === 5, `${deleted} ${await rowCount(k('cl-old-%'))}`);
      check('a live counter is never deleted', (await store1.peek(live))?.count === 1);
      // two instances cleaning at once: together they delete exactly the 5 remaining (SKIP LOCKED: no double count, no error)
      const expiredBefore = Number((await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "rate_limit_counters" WHERE "expiresAt" <= now()`)[0]!.n);
      const both = await Promise.all([store1.cleanupExpired(100), store2.cleanupExpired(100)]);
      check('two instances cleaning at the same time delete every expired row exactly once between them (the 5 left, plus any other test row that expired meanwhile)', expiredBefore >= 5 && both[0]! + both[1]! >= expiredBefore && both[0]! + both[1]! <= expiredBefore + 2 && (await rowCount(k('cl-old-%'))) === 0, `${both.join()} of ${expiredBefore}`);
      // a hit racing with the cleanup of the same expired row: always a clean restart at 1, never an error or a stale count
      const race = k('cl-race');
      let racesOk = true;
      for (let i = 0; i < 20; i++) {
        await prisma.$executeRaw`INSERT INTO "rate_limit_counters" ("key","count","expiresAt") VALUES (${race}, 9, now() - interval '1 second') ON CONFLICT ("key") DO UPDATE SET "count" = 9, "expiresAt" = now() - interval '1 second'`;
        const [, hit] = await Promise.all([store2.cleanupExpired(100), store1.hit(race, 60_000)]);
        if (hit.count !== 1) racesOk = false;
      }
      check('a hit racing the cleanup of its own expired row always restarts cleanly at 1 (20 rounds)', racesOk);
      // the scheduled cleanup
      await prisma.$executeRaw`INSERT INTO "rate_limit_counters" ("key","count","expiresAt") VALUES (${k('cl-timer')}, 1, now() - interval '1 minute')`;
      const errors: unknown[] = [];
      const handle = startRateLimitCleanup(store1, { intervalMs: 200, onError: (e) => errors.push(e) });
      await sleep(900);
      handle.stop();
      check('the scheduled cleanup deletes expired rows by itself and reports no error', (await rowCount(k('cl-timer'))) === 0 && errors.length === 0);
      const broken: RateLimitStore = { hit: async () => { throw new Error('x'); }, peek: async () => null, release: async () => undefined, clear: async () => undefined, cleanupExpired: async () => { throw new Error('db down'); } };
      const seen: unknown[] = [];
      const h2 = startRateLimitCleanup(broken, { intervalMs: 100, onError: (e) => seen.push(e) });
      await sleep(450);
      h2.stop();
      check('a failing cleanup is reported to the callback and never throws out of the timer', seen.length >= 1);
    }

    // ===============================================================================================================
    section('E. The distributed limiter through real Fastify apps');
    setRateLimitKeySecret(STRONG);
    {
      const app = Fastify({ logger: false });
      apps.push(app);
      app.post('/by-ip', { config: { public: true }, preHandler: createDistributedRateLimiter({ name: k('ip'), max: 3, windowMs: 60_000, identify: (r) => `ip:${r.ip}`, store: store1 }) }, async () => ({ ok: true }));
      app.post('/by-header', { config: { public: true }, preHandler: createDistributedRateLimiter({ name: k('hdr'), max: 2, windowMs: 60_000, identify: (r) => `school:${r.headers['x-test-school']}`, store: store1 }) }, async () => ({ ok: true }));
      const hit = (url: string, ip: string, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url, remoteAddress: ip, headers });
      const codes: number[] = [];
      let last = await hit('/by-ip', '203.0.113.1');
      codes.push(last.statusCode);
      for (let i = 0; i < 3; i++) { last = await hit('/by-ip', '203.0.113.1'); codes.push(last.statusCode); }
      check('3 requests pass, the 4th and later get 429', codes.join() === '200,200,200,429', codes.join());
      check('the 429 body is exactly the existing envelope', last.body === JSON.stringify({ success: false, message: 'Too many requests. Please try again later.' }), last.body);
      const ra = Number(last.headers['retry-after']);
      check('Retry-After is the database window (60 s, just started)', ra >= 59 && ra <= 60, String(last.headers['retry-after']));
      check('another client address has its own allowance', (await hit('/by-ip', '203.0.113.2')).statusCode === 200);
      check('two different identities (schools) are independent', (await hit('/by-header', '1.1.1.1', { 'x-test-school': 'A' })).statusCode === 200 && (await hit('/by-header', '1.1.1.1', { 'x-test-school': 'A' })).statusCode === 200 && (await hit('/by-header', '1.1.1.1', { 'x-test-school': 'A' })).statusCode === 429 && (await hit('/by-header', '1.1.1.1', { 'x-test-school': 'B' })).statusCode === 200);
      const rows = await prisma.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM "rate_limit_counters" WHERE "key" LIKE ${`${PREFIX}-ip:%`} OR "key" LIKE ${`${PREFIX}-hdr:%`}`;
      const text = rows.map((r) => r.key).join('\n');
      check('keys are "<limiter>:<32 hex>" and contain NO raw IP address, school id or identifier', rows.length >= 4 && rows.every((r) => /^trl[a-z0-9]+-(ip|hdr):[0-9a-f]{32}$/.test(r.key)) && !/203\.0\.113|school|:A|:B/.test(text), text.slice(0, 200));
      check('the hash is deterministic, keyed and identifier-specific', hashIdentifier('x') === hashIdentifier('x') && hashIdentifier('x') !== hashIdentifier('y') && counterKey('n', 'x').startsWith('n:'));
      setRateLimitKeySecret('another-secret-value-with-enough-length-1234567');
      const other = hashIdentifier('x');
      setRateLimitKeySecret(STRONG);
      check('a different secret gives different keys (the hash is keyed, not a plain digest)', other !== hashIdentifier('x'));
    }

    // ===============================================================================================================
    section('F. Two independent API instances enforce ONE limit');
    {
      const name = k('multi');
      const limiter = (store: RateLimitStore) => createDistributedRateLimiter({ name, max: 10, windowMs: 60_000, identify: () => 'ip:198.51.100.77', store });
      const mk = async (store: RateLimitStore): Promise<FastifyInstance> => {
        const app = Fastify({ logger: false });
        app.post('/x', { config: { public: true }, preHandler: limiter(store) }, async () => ({ ok: true }));
        await app.ready();
        apps.push(app);
        return app;
      };
      const [a, b] = [await mk(store1), await mk(store2)];
      const requests = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? a : b).inject({ method: 'POST', url: '/x' }));
      const results = await Promise.all(requests);
      const ok = results.filter((r) => r.statusCode === 200).length;
      const limited = results.filter((r) => r.statusCode === 429).length;
      check('60 concurrent requests split across the two instances: EXACTLY 10 are allowed, 50 get 429', ok === 10 && limited === 50, `${ok} ok, ${limited} limited`);
      const count = (await store1.peek(counterKey(name, 'ip:198.51.100.77')))?.count;
      check('both instances share one counter (60)', count === 60, String(count));
      check('after the burst each instance still refuses (a request sent to either gets 429)', (await a.inject({ method: 'POST', url: '/x' })).statusCode === 429 && (await b.inject({ method: 'POST', url: '/x' })).statusCode === 429);
    }
    {
      // the same through the REAL buildApp(), twice: the key secret comes from the shared COOKIE_SECRET
      const env = { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent' };
      const i1 = await buildApp({ env });
      const i2 = await buildApp({ env });
      apps.push(i1, i2);
      const name = k('app');
      const mkLimited = (app: FastifyInstance, store: RateLimitStore): void => { app.post('/__d', { config: { public: true }, preHandler: createDistributedRateLimiter({ name, max: 4, windowMs: 60_000, identify: (r) => `ip:${r.ip}`, store }) }, async () => ({ ok: true })); };
      mkLimited(i1, store1); mkLimited(i2, store2);
      const codes: number[] = [];
      for (let n = 0; n < 6; n++) codes.push((await (n % 2 ? i2 : i1).inject({ method: 'POST', url: '/__d', remoteAddress: '203.0.113.90' })).statusCode);
      check('through buildApp(): alternating requests between two apps give 200,200,200,200,429,429', codes.join() === '200,200,200,200,429,429', codes.join());
    }

    // ===============================================================================================================
    section('G. Store outage');
    {
      const logged: Array<Record<string, unknown>> = [];
      const make = (store: RateLimitStore, policy?: 'closed' | 'open', timeoutMs?: number): FastifyInstance => {
        const app = Fastify({ logger: false });
        app.addHook('onRequest', async (request) => { (request.log as unknown as { error: (o: Record<string, unknown>) => void }).error = (o) => { logged.push(o); }; });
        app.post('/x', { config: { public: true }, preHandler: createDistributedRateLimiter({ name: k('out'), max: 5, windowMs: 60_000, identify: (r) => `ip:${r.ip}`, store, onStoreError: policy, timeoutMs }) }, async () => ({ ok: true }));
        apps.push(app);
        return app;
      };
      const failing: RateLimitStore = { hit: async () => { throw new Error('connect ECONNREFUSED 10.1.2.3:5432 password=hunter2'); }, peek: async () => null, release: async () => undefined, clear: async () => undefined, cleanupExpired: async () => 0 };
      const closed = await make(failing).inject({ method: 'POST', url: '/x', remoteAddress: '203.0.113.5' });
      check('DEFAULT: a store failure FAILS CLOSED with 503 and the standard envelope', closed.statusCode === 503 && JSON.parse(closed.body).success === false, `${closed.statusCode} ${closed.body}`);
      check('...with Retry-After and a generic message (no host, port, password or error text)', closed.headers['retry-after'] === '5' && !/ECONNREFUSED|10\.1\.2\.3|hunter2|5432|password/i.test(closed.body), closed.body);
      check('...and the handler never ran (the request was refused)', !closed.body.includes('"ok"'));
      check('the failure is logged server-side with a structured event, the limiter name and the policy', logged.some((l) => l.event === 'rate_limit_store_unavailable' && l.limiter === k('out') && l.policy === 'closed' && /ECONNREFUSED/.test(String(l.err))));
      check('the log line carries no identifier or key (no IP address)', !logged.some((l) => /203\.0\.113\.5/.test(JSON.stringify(l))));
      const hung: RateLimitStore = { hit: () => new Promise(() => undefined), peek: async () => null, release: async () => undefined, clear: async () => undefined, cleanupExpired: async () => 0 };
      const t0 = Date.now();
      const timedOut = await make(hung, undefined, 300).inject({ method: 'POST', url: '/x', remoteAddress: '203.0.113.6' });
      check('a store that never answers times out and FAILS CLOSED (503) quickly', timedOut.statusCode === 503 && Date.now() - t0 < 2_000, `${timedOut.statusCode} ${Date.now() - t0}ms`);
      logged.length = 0;
      const open = await make(failing, 'open').inject({ method: 'POST', url: '/x', remoteAddress: '203.0.113.7' });
      check('FAIL OPEN only when explicitly configured: the request goes through...', open.statusCode === 200);
      check('...and the failure is still logged (never silent)', logged.some((l) => l.event === 'rate_limit_store_unavailable' && l.policy === 'open'));
      const live = await make(store1).inject({ method: 'POST', url: '/x', remoteAddress: '203.0.113.8' });
      check('a healthy store answers normally afterwards (no sticky failure state)', live.statusCode === 200);
      let timeoutRejected = false;
      try { await withStoreTimeout(new Promise(() => undefined), 50); } catch { timeoutRejected = true; }
      check('withStoreTimeout rejects a promise that never settles', timeoutRejected);
      // a real database error through the real store (not a stub): a store whose connection was closed
      const deadPool = new pg.Pool({ connectionString: 'postgresql://nobody:wrong@127.0.0.1:1/none', max: 1, connectionTimeoutMillis: 500 });
      const deadPrisma = new PrismaClient({ adapter: new PrismaPg(deadPool), log: [] });
      const deadRes = await make(new PostgresRateLimitStore(deadPrisma), undefined, 2_000).inject({ method: 'POST', url: '/x', remoteAddress: '203.0.113.9' });
      check('a REAL unreachable database fails closed too (503, no connection details in the body)', deadRes.statusCode === 503 && !/127\.0\.0\.1|nobody|wrong|ECONN/i.test(deadRes.body), `${deadRes.statusCode} ${deadRes.body}`);
      await deadPrisma.$disconnect().catch(() => undefined);
    }

    // ===============================================================================================================
    section('I. Timeouts cannot pile up queries or exhaust the pool (bounded in-flight gate)');
    {
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown): void => { unhandled.push(e); };
      process.on('unhandledRejection', onUnhandled);
      // a fake database whose queries stay pending until released, so every call is a real "stalled query"
      const pending: Array<{ resolve: () => void; reject: () => void }> = [];
      let sent = 0;
      const stalled = () => { sent++; return new Promise((resolve, reject) => { pending.push({ resolve: () => resolve([{ count: 1, retry_after: 1 }]), reject: () => reject(new Error('late failure')) }); }); };
      const fake = { $queryRaw: stalled, $executeRaw: stalled } as never;
      const store = new PostgresRateLimitStore(fake, { timeoutMs: 50, maxInFlight: 3, maxWaiting: 10 });

      const wave1 = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => store.hit(`${PREFIX}-t${i}`, 1000)));
      const timedOut = wave1.filter((r) => r.status === 'rejected' && /timed out/.test(String((r as PromiseRejectedResult).reason.message))).length;
      const refused = wave1.filter((r) => r.status === 'rejected' && (r as PromiseRejectedResult).reason?.name === 'StoreOverloadedError').length;
      check('30 concurrent calls against a stalled database: only 3 queries are SENT, 13 time out (3 sent + 10 that waited), 17 are refused at once', sent === 3 && timedOut === 13 && refused === 17, `sent=${sent} timedOut=${timedOut} refused=${refused}`);
      check('the slots stay occupied after the callers gave up (the queries really are still pending)', store.inFlight === 3);
      for (let wave = 0; wave < 5; wave++) await Promise.allSettled(Array.from({ length: 20 }, (_, i) => store.hit(`${PREFIX}-w${wave}-${i}`, 1000)));
      check('REPEATED timeouts (5 more waves of 20) send NO further query: still exactly 3 outstanding, and no caller is left waiting', sent === 3 && store.inFlight === 3 && (store as unknown as { gate: { queued: number } }).gate.queued === 0, `sent=${sent} inFlight=${store.inFlight}`);
      const others = await Promise.allSettled([store.peek(`${PREFIX}-p`), store.release(`${PREFIX}-p`), store.clear(`${PREFIX}-p`), store.cleanupExpired(5)]);
      check('every operation type (peek, release, clear, cleanup) fails the same way while the database is stalled, and sends nothing', others.every((r) => r.status === 'rejected') && sent === 3);

      pending[0]!.resolve(); pending[1]!.reject(); pending[2]!.resolve(); // the stalled queries finally end: two normally, one with an error
      await sleep(30);
      check('RECOVERY: when the stalled queries end, every slot is freed (inFlight 0)', store.inFlight === 0, String(store.inFlight));
      const fresh = store.hit(`${PREFIX}-fresh`, 1000);
      await sleep(5);
      pending[3]?.resolve();
      const freshState = await fresh.catch(() => null);
      check('...and the store works again: a new call is sent and answered', sent === 4 && freshState?.count === 1, `sent=${sent}`);
      check('a query that fails AFTER its caller timed out raises no unhandled rejection', unhandled.length === 0, String(unhandled.length));

      // no leak over many cycles: each cycle stalls for 20 ms while the caller gives up after 5 ms
      let cycleSent = 0;
      const slowDb = { $queryRaw: () => { cycleSent++; return new Promise((resolve) => setTimeout(() => resolve([{ count: 1, retry_after: 1 }]), 20)); }, $executeRaw: () => Promise.resolve(0) } as never;
      const cycleStore = new PostgresRateLimitStore(slowDb, { timeoutMs: 5, maxInFlight: 4, maxWaiting: 20 });
      let peak = 0;
      for (let round = 0; round < 40; round++) {
        await Promise.allSettled(Array.from({ length: 10 }, (_, i) => cycleStore.hit(`${PREFIX}-c${round}-${i}`, 1000)));
        peak = Math.max(peak, cycleStore.inFlight);
        await sleep(25);
      }
      check('400 calls over 40 rounds: never more than 4 outstanding, and everything is released at the end (no leak)', peak <= 4 && cycleStore.inFlight === 0 && (cycleStore as unknown as { gate: { queued: number } }).gate.queued === 0, `peak=${peak} inFlight=${cycleStore.inFlight} sent=${cycleSent}`);
      process.off('unhandledRejection', onUnhandled);

      // the same against a REAL small connection pool (3 connections): a slow database, a storm of calls, a 40 ms caller timeout
      const smallPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
      const smallPrisma = new PrismaClient({ adapter: new PrismaPg(smallPool), log: [] });
      let realSent = 0;
      let peakConnections = 0;
      const slowReal = {
        $queryRaw: async (...args: unknown[]) => { realSent++; await sleep(250); peakConnections = Math.max(peakConnections, smallPool.totalCount); return (smallPrisma.$queryRaw as (...a: unknown[]) => Promise<unknown>)(...args); },
        $executeRaw: (...args: unknown[]) => (smallPrisma.$executeRaw as (...a: unknown[]) => Promise<unknown>)(...args),
      } as never;
      const realStore = new PostgresRateLimitStore(slowReal, { timeoutMs: 40, maxInFlight: 2, maxWaiting: 50 });
      const storm = await Promise.allSettled(Array.from({ length: 300 }, (_, i) => realStore.hit(`${PREFIX}-real${i % 5}`, 5_000)));
      check('real pool, 300 concurrent calls against a slow database: only 2 queries are sent, the rest are refused or time out (none succeed)', realSent === 2 && storm.every((r) => r.status === 'rejected'), `sent=${realSent}`);
      await sleep(700);
      check('after the slow queries finish: nothing outstanding, no connection waiting, no more than the pool size ever open', realStore.inFlight === 0 && smallPool.waitingCount === 0 && peakConnections <= 3 && smallPool.totalCount <= 3, `inFlight=${realStore.inFlight} waiting=${smallPool.waitingCount} total=${smallPool.totalCount}`);
      const healthy = new PostgresRateLimitStore(smallPrisma, { timeoutMs: 2_000, maxInFlight: 2 });
      const results = await Promise.all(Array.from({ length: 20 }, () => healthy.hit(`${PREFIX}-after`, 60_000)));
      check('the same pool serves the store normally afterwards (20 parallel hits -> counts 1..20)', results.map((r) => r.count).sort((a, b) => a - b).join() === Array.from({ length: 20 }, (_, i) => i + 1).join());
      await smallPrisma.$disconnect();
      await smallPool.end().catch(() => undefined);

      // through the limiter: an overloaded store fails closed like any store failure
      const logged: Array<Record<string, unknown>> = [];
      const app = Fastify({ logger: false });
      apps.push(app);
      app.addHook('onRequest', async (request) => { (request.log as unknown as { error: (o: Record<string, unknown>) => void }).error = (o) => { logged.push(o); }; });
      const jammed = new PostgresRateLimitStore({ $queryRaw: () => new Promise(() => undefined), $executeRaw: () => new Promise(() => undefined) } as never, { timeoutMs: 30, maxInFlight: 1, maxWaiting: 0 });
      app.post('/x', { config: { public: true }, preHandler: createDistributedRateLimiter({ name: k('jam'), max: 5, windowMs: 60_000, identify: (r) => `ip:${r.ip}`, store: jammed }) }, async () => ({ ok: true }));
      const first = await app.inject({ method: 'POST', url: '/x', remoteAddress: '203.0.113.50' });
      const second = await app.inject({ method: 'POST', url: '/x', remoteAddress: '203.0.113.51' });
      check('through the limiter: the stalled call and the refused (overloaded) call both fail CLOSED with 503', first.statusCode === 503 && second.statusCode === 503 && !second.body.includes('"ok"'));
      check('the overload is logged as a structured store failure', logged.some((l) => l.event === 'rate_limit_store_unavailable' && /overloaded/i.test(String(l.err))) && logged.some((l) => /timed out/i.test(String(l.err))));
    }

    // ===============================================================================================================
    section('J. release and clear');
    {
      const key = k('rel');
      await store1.hit(key, 60_000); await store1.hit(key, 60_000); await store1.hit(key, 60_000);
      await store1.release(key);
      check('release gives one hit back (3 -> 2)', (await store1.peek(key))?.count === 2);
      await store1.release(key); await store1.release(key); await store1.release(key);
      check('release never goes below 0', (await store1.peek(key))?.count === 0);
      check('release of a key that does not exist is harmless and creates nothing', (await store1.release(k('rel-missing')), (await rowCount(k('rel-missing'))) === 0));
      const gone = k('gone');
      await store1.hit(gone, 60_000);
      await store1.clear(gone);
      check('clear deletes the counter (the next hit starts at 1)', (await store1.peek(gone)) === null && (await store1.hit(gone, 60_000)).count === 1);
      const dying = k('rel-expired');
      await store1.hit(dying, 1_000);
      await sleep(1_100);
      await store1.release(dying);
      check('release does not touch an expired window (it is simply absent)', (await store1.peek(dying)) === null);
      const results = await Promise.all(Array.from({ length: 30 }, () => store1.hit(k('rel-par'), 60_000)));
      await Promise.all(results.slice(0, 10).map(() => store1.release(k('rel-par'))));
      check('10 parallel releases after 30 parallel hits leave exactly 20', (await store1.peek(k('rel-par')))?.count === 20);
    }

    // ===============================================================================================================
    section('H. Missing identity is not an outage');
    {
      const app = Fastify({ logger: false });
      apps.push(app);
      app.post('/x', { config: { public: true }, preHandler: createDistributedRateLimiter({ name: k('id'), max: 5, windowMs: 60_000, identify: () => { throw new Error('no identity'); }, store: store1 }) }, async () => ({ ok: true }));
      const res = await app.inject({ method: 'POST', url: '/x' });
      check('a limiter that cannot determine WHO is limited never lets the request through (500, not 200)', res.statusCode === 500);
    }
  } finally {
    for (const app of apps) await app.close().catch(() => undefined);
    const removed = await prisma.$executeRaw`DELETE FROM "rate_limit_counters" WHERE "key" LIKE ${`${PREFIX}%`}`;
    console.log(`\n  cleanup: ${removed} test counters removed`);
    check('no test counter remains', (await rowCount()) === 0);
    await prisma2.$disconnect();
    await pool2.end().catch(() => undefined);
  }
}

main()
  .catch((error) => { fail++; console.error('UNEXPECTED ERROR', error); })
  .finally(async () => {
    await prisma.$disconnect();
    console.log(`\nRESULT: pass=${pass} fail=${fail}`);
    process.exit(fail === 0 ? 0 : 1);
  });
