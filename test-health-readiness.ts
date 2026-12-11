// Phase 5D: liveness vs readiness. Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-health-readiness.ts
//
//   A  /health is a static liveness answer; /health/ready is 200 against the real database, with a fixed body, no caching and no secrets
//   B  ReadinessService: a failing database, a hung database (bounded by the timeout), the cache, the single shared in-flight query, recovery
//   C  draining (graceful shutdown) makes readiness 503 immediately while liveness stays 200; neither endpoint runs the solver or needs a session
//   D  the owner-only /api/platform/health is unchanged: still requires an owner session
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { READINESS_CACHE_MS, READINESS_TIMEOUT_MS, ReadinessService, setDraining } from './src/modules/health/readiness.js';
import { appEnv, makeOwner, makeSession, ownerHeaders, runId } from './test-fixtures/owner-test-kit.js';

process.env.NODE_ENV = 'production';
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const RUN = runId();
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** A database stand-in that records how often it was asked. */
const countingDb = (behaviour: () => Promise<unknown>) => { const db = { calls: 0, $queryRaw: (async () => { db.calls++; return behaviour(); }) as never }; return db; };

async function main(): Promise<void> {
  const dbName = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!dbName.includes('e2e_test')) throw new Error(`Refusing to run: database "${dbName}" is not the disposable e2e database`);

  const app = await buildApp({ env: appEnv });
  const ownerIds: string[] = [];
  try {
    // ===================================================================================================================
    section('A. the two endpoints against the real database');
    {
      const live = await app.inject({ method: 'GET', url: '/health' });
      check('/health is 200 {status: "ok", timestamp} and needs no session', live.statusCode === 200 && live.json().status === 'ok' && ISO.test(live.json().timestamp) && JSON.stringify(Object.keys(live.json()).sort()) === JSON.stringify(['status', 'timestamp']));
      const ready = await app.inject({ method: 'GET', url: '/health/ready' });
      check('/health/ready is 200 {status: "ready", timestamp} with the database reachable, and needs no session', ready.statusCode === 200 && ready.json().status === 'ready' && ISO.test(ready.json().timestamp) && JSON.stringify(Object.keys(ready.json()).sort()) === JSON.stringify(['status', 'timestamp']));
      check('...it is never cached (Cache-Control: no-store) and carries the standard hardening headers', String(ready.headers['cache-control']).includes('no-store') && ready.headers['x-content-type-options'] === 'nosniff');
      const body = ready.body + live.body + JSON.stringify(ready.headers);
      check('NOTHING sensitive in either response: no database name, host, URL, version, latency, environment, path or secret', !/timetable_dashboard|e2e_test|localhost|postgres|DATABASE_URL|COOKIE_SECRET|node_modules|latency|version|solver|password/i.test(body));
      const head = await app.inject({ method: 'GET', url: '/health/ready', headers: { cookie: '__Host-owner_session=junk; session_token=junk', origin: 'https://evil.example' } });
      check('it ignores cookies and origins (a probe has neither) and is not a state-changing route: POST is not allowed', head.statusCode === 200 && [404, 405].includes((await app.inject({ method: 'POST', url: '/health/ready' })).statusCode));
    }

    // ===================================================================================================================
    section('B. ReadinessService');
    {
      const okDb = countingDb(async () => [{ '?column?': 1 }]);
      let clock = 10_000;
      const svc = new ReadinessService({ db: okDb, now: () => clock, cacheMs: 2_000 });
      check('a working database is ready', (await svc.isReady()) === true && okDb.calls === 1);
      check('...a second and third check inside the cache window do NOT query the database again (a probe cannot amplify load)', (await svc.isReady()) === true && (await svc.isReady()) === true && okDb.calls === 1);
      clock += 2_001;
      check('...after the cache window the database is asked again', (await svc.isReady()) === true && okDb.calls === 2);

      // 50 concurrent probes share ONE query
      const slowDb = countingDb(() => new Promise((resolve) => { setTimeout(() => resolve([{}]), 100); }));
      const shared = new ReadinessService({ db: slowDb });
      const burst = await Promise.all(Array.from({ length: 50 }, () => shared.isReady()));
      check('50 CONCURRENT readiness checks share ONE in-flight query', burst.every(Boolean) && slowDb.calls === 1, `calls=${slowDb.calls}`);

      // failure → not ready, no detail kept, recovery after the cache window
      let failing = true;
      let clock2 = 1;
      const flaky = countingDb(async () => { if (failing) throw new Error('password authentication failed for user "secret_user" at 10.1.2.3'); return [{}]; });
      const fs = new ReadinessService({ db: flaky, now: () => clock2, cacheMs: 2_000 });
      check('a FAILING database is not ready (the check resolves, it never throws)', (await fs.isReady()) === false);
      failing = false;
      check('...the outage is cached only briefly (still "not ready" inside the cache window)', (await fs.isReady()) === false && flaky.calls === 1);
      clock2 += 2_001;
      check('...and readiness RECOVERS on its own once the database answers', (await fs.isReady()) === true);

      // hung database: bounded by the timeout
      const hung = countingDb(() => new Promise<never>(() => undefined));
      const hs = new ReadinessService({ db: hung, timeoutMs: 200 });
      const t0 = Date.now();
      const hungReady = await hs.isReady();
      const took = Date.now() - t0;
      check('a HUNG database answers "not ready" at the timeout (not after the platform gives up on the probe)', hungReady === false && took >= 150 && took < 1500, `${took} ms`);
      check('the defaults are short: 2 s timeout, 2 s cache', READINESS_TIMEOUT_MS === 2_000 && READINESS_CACHE_MS === 2_000);
    }

    // ===================================================================================================================
    section('C. draining, and what readiness does not do');
    {
      setDraining(true);
      const drainReady = await app.inject({ method: 'GET', url: '/health/ready' });
      const drainLive = await app.inject({ method: 'GET', url: '/health' });
      check('while DRAINING (graceful shutdown) /health/ready is 503 {status: "unavailable"} immediately, with the same fixed shape and no-store', drainReady.statusCode === 503 && drainReady.json().status === 'unavailable' && ISO.test(drainReady.json().timestamp) && JSON.stringify(Object.keys(drainReady.json()).sort()) === JSON.stringify(['status', 'timestamp']) && String(drainReady.headers['cache-control']).includes('no-store'));
      check('...while /health stays 200 (a draining process is alive: the supervisor must not kill it, in-flight requests are still finishing)', drainLive.statusCode === 200);
      setDraining(false);
      check('...and readiness returns to 200 when draining is cleared', (await app.inject({ method: 'GET', url: '/health/ready' })).statusCode === 200);
      check('the 503 body reveals nothing either', !/timetable|postgres|localhost|error|stack/i.test(drainReady.body));
    }

    // ===================================================================================================================
    section('D. the owner-only detailed health is unchanged');
    {
      const anon = await app.inject({ method: 'GET', url: '/api/platform/health' });
      check('/api/platform/health still needs an owner session (401 without one)', anon.statusCode === 401);
      const o = await makeOwner(prisma, 'health', RUN);
      ownerIds.push(o.id);
      const token = await makeSession(prisma, o.id);
      const asOwner = await app.inject({ method: 'GET', url: '/api/platform/health', headers: ownerHeaders(token) });
      check('...and with one it returns the detailed view (200, includes the database and solver checks that the public probes deliberately omit)', asOwner.statusCode === 200 && /database/i.test(asOwner.body) && /solver/i.test(asOwner.body), asOwner.body.slice(0, 200));
      const schoolSession = await app.inject({ method: 'GET', url: '/api/platform/health', headers: { cookie: 'session_token=anything' } });
      check('...and a school session is not an owner session (401)', schoolSession.statusCode === 401);
    }
  } finally {
    setDraining(false);
    await app.close().catch(() => undefined);
    await prisma.platformOwner.deleteMany({ where: { id: { in: ownerIds } } }).catch(() => undefined);
  }
}

main()
  .catch((error) => { fail++; console.log(`  ✗ FAIL unexpected error — ${error instanceof Error ? error.stack ?? error.message : String(error)}`); })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
    console.log(`\nRESULT: pass=${pass} fail=${fail}`);
    process.exit(fail === 0 ? 0 : 1);
  });
