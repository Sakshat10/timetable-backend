// M3 (Phase 5B): the disposable-database guard of the database-writing test scripts. Negative tests first: every hostile configuration must stop the script BEFORE
// any database connection exists. The tests run the REAL scripts as child processes. SAFETY OF THIS TEST ITSELF:
//   * every child gets DOTENV_CONFIG_PATH pointing at a scratch SENTINEL file (never the repository's .env), so even a guard that failed would find no hosted URL;
//   * every URL given to a child is either loopback on a closed port or a made-up remote host that is never contacted because the guard refuses first;
//   * the one positive check (it connects, read-only, to the disposable database) runs only when this test was started through e2e.sh exec.
//   npx tsx test-disposable-db-guard.ts                                                       (negative + pure checks; needs no database)
//   bash e2e/dashboard/e2e.sh exec npx tsx test-disposable-db-guard.ts                        (adds the positive identity check on the disposable database)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertDisposableEnvironment, describeTarget } from './test-fixtures/disposable-db-guard.js';
import { E2E_DB_MARKER, E2E_DB_NAME, assertDisposableIdentity, assertDisposableUrl } from './e2e/dashboard/lib/guard.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);
const refuses = (env: Record<string, string | undefined>): string | null => { try { assertDisposableEnvironment(env); return null; } catch (e) { return (e as Error).message; } };

const GOOD = `postgresql://temp@localhost:5432/${E2E_DB_NAME}`;
const PW = 'S3cretPw-do-not-print';

// ===========================================================================================================================================================
section('A. the environment rules (pure)');
{
  check('the exact e2e URL is accepted: loopback host, the approved name, no query string, no password', refuses({ DATABASE_URL: GOOD }) === null && refuses({ DATABASE_URL: `postgresql://temp@127.0.0.1:5433/${E2E_DB_NAME}` }) === null && refuses({ DATABASE_URL: `postgres://temp@[::1]/${E2E_DB_NAME}` }) === null);
  check('UNSET or blank DATABASE_URL is refused (never a fallback to .env or another database)', refuses({}) !== null && refuses({ DATABASE_URL: '' }) !== null && refuses({ DATABASE_URL: '   ' }) !== null && /never reads \.env/.test(refuses({})!));
  const hostile: Array<[string, string]> = [
    ['a Neon-style hosted URL', `postgresql://neon_user:${PW}@ep-cool-darkness-123456.us-east-2.aws.neon.tech/neondb?sslmode=require`],
    ['a hosted host with the approved database name', `postgresql://u:${PW}@ep-cool-darkness-123456.us-east-2.aws.neon.tech/${E2E_DB_NAME}`],
    ['a private-network host (not this machine) with the approved name', `postgresql://temp@10.0.0.5/${E2E_DB_NAME}`],
    ['another loopback address (only localhost, 127.0.0.1 and ::1 are approved)', `postgresql://temp@127.0.0.2/${E2E_DB_NAME}`],
    ['a name that merely starts with localhost', `postgresql://temp@localhost.example.com/${E2E_DB_NAME}`],
    ['userinfo that spells localhost in front of a remote host', `postgresql://localhost@evil.example.com/${E2E_DB_NAME}`],
    ['the right host with a different database name', 'postgresql://temp@localhost/timetable'],
    ['a name that only contains the approved one', `postgresql://temp@localhost/${E2E_DB_NAME}_copy`],
    ['a query string that could redirect the connection', `postgresql://temp@localhost/${E2E_DB_NAME}?host=ep-remote.example.com`],
    ['a password (real credentials)', `postgresql://temp:${PW}@localhost/${E2E_DB_NAME}`],
    ['a non-PostgreSQL URL', `mysql://temp@localhost/${E2E_DB_NAME}`],
    ['garbage', 'not a url'],
  ];
  for (const [label, url] of hostile) {
    const message = refuses({ DATABASE_URL: url });
    check(`refused: ${label}`, message !== null);
    check(`...and the message prints no password, hosted host or URL`, message !== null && !message.includes(PW) && !/neon|ep-cool|evil\.example|10\.0\.0\.5|127\.0\.0\.2|localhost\.example/i.test(message) && !/postgres(ql)?:\/\//i.test(message), message ?? '');
  }
  check('the accepted target is described with safe identity only (database, loopback host, port, user)', describeTarget(assertDisposableEnvironment({ DATABASE_URL: GOOD })) === `database=${E2E_DB_NAME} host=localhost:5432 user=temp`);
  check('the guard is the e2e guard: the same approved name and marker', assertDisposableUrl(GOOD).database === E2E_DB_NAME && E2E_DB_MARKER.length > 10);
}

// ===========================================================================================================================================================
section('B. the identity proof from the server\'s own answers (pure, with a fake connection)');
{
  const server = (db: string, addr: string, marker: string | null) => ({ query: async () => ({ rows: [{ db, addr, marker }] }) });
  const verdict = async (c: ReturnType<typeof server>): Promise<string> => { try { await assertDisposableIdentity(c); return 'accepted'; } catch (e) { return (e as Error).message; } };
  check('the real thing is accepted: right name, local server, the marker', await verdict(server(E2E_DB_NAME, '127.0.0.1', E2E_DB_MARKER)) === 'accepted' && await verdict(server(E2E_DB_NAME, 'socket', E2E_DB_MARKER)) === 'accepted');
  check('a database with the right NAME but no marker is refused (a name alone is not approval)', /marker/.test(await verdict(server(E2E_DB_NAME, '127.0.0.1', null))) && /marker/.test(await verdict(server(E2E_DB_NAME, '127.0.0.1', 'some other comment'))));
  check('a different database behind the connection is refused', /not the disposable/.test(await verdict(server('neondb', '127.0.0.1', E2E_DB_MARKER))));
  check('a server that is not on this machine is refused even with name and marker', /not on this machine/.test(await verdict(server(E2E_DB_NAME, '10.1.2.3', E2E_DB_MARKER))));
}

// ===========================================================================================================================================================
section('C. the real scripts refuse before any connection (child processes)');
const scratch = mkdtempSync(path.join(tmpdir(), 'disposable-guard-test-'));
const sentinel = path.join(scratch, 'sentinel.env');
// If a script ever loaded this BEFORE the guard looked, the guard would see a valid-looking loopback URL and try to connect to the closed port 9, and the output would say so.
writeFileSync(sentinel, `DATABASE_URL=postgresql://sentinel@127.0.0.1:9/${E2E_DB_NAME}\n`);

const TARGETS = [
  'test-timetable-generation-reproducible.ts',
  'test-timetable-generation-runner-crash.ts',
  'test-no-double-send.ts',
  'test-fixtures/timetable-generation/runner-worker.ts',
  // Phase 5B.1: one representative of every other kind of database script (the coverage test, test-disposable-db-coverage.ts, runs the first two scenarios on ALL of them)
  'test-tenant-isolation.ts',               // uses the shared runner kit
  'test-timetable-generation-runner.ts',    // builds its own pg pool and Prisma client
  'test-platform-owner-auth.ts',            // builds the whole application and spawns child processes
  'test-server-shutdown.ts',                // starts src/server.ts as a child process
];

function runChild(file: string, databaseUrl: string | undefined): { code: number | null; out: string; ms: number } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DOTENV_CONFIG_PATH: sentinel, DOTENV_CONFIG_QUIET: 'true', NODE_ENV: 'production' };
  if (databaseUrl !== undefined) env.DATABASE_URL = databaseUrl;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ['--import', 'tsx', file], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}`, ms: Date.now() - t0 };
}

const scenarios: Array<[string, string | undefined]> = [
  ['DATABASE_URL unset (and a sentinel .env that would supply a loopback URL)', undefined],
  ['a Neon-style hosted URL with a password', `postgresql://neon_user:${PW}@ep-cool-darkness-123456.us-east-2.aws.neon.tech/neondb?sslmode=require`],
  ['a hosted host carrying the approved database name', `postgresql://u:${PW}@ep-cool-darkness-123456.us-east-2.aws.neon.tech/${E2E_DB_NAME}`],
  ['loopback but another database name', 'postgresql://temp@localhost:9/timetable'],
  ['loopback, approved name, with a query string', `postgresql://temp@localhost:9/${E2E_DB_NAME}?sslmode=disable`],
  ['loopback, approved name, with a password', `postgresql://temp:${PW}@localhost:9/${E2E_DB_NAME}`],
  ['an arbitrary remote PostgreSQL host and another database name', `postgresql://app:${PW}@db.internal.invalid:5432/production`],
  ['a pooled hosted URL (Neon pooler host) with the approved name', `postgresql://u:${PW}@ep-cool-darkness-123456-pooler.us-east-2.aws.neon.tech/${E2E_DB_NAME}`],
  ['not a URL at all', 'this is not a url'],
  ['a URL of another database kind', `mysql://root:${PW}@127.0.0.1:9/${E2E_DB_NAME}`],
];
for (const target of TARGETS) {
  for (const [label, url] of scenarios) {
    const r = runChild(target, url);
    const refusedByGuard = r.code === 2 && /DISPOSABLE DB GUARD: REFUSING TO RUN/.test(r.out);
    const noLeak = !r.out.includes(PW) && !/neon|ep-cool/i.test(r.out) && !/sentinel/i.test(r.out);
    const noConnection = !/ECONNREFUSED|ENOTFOUND|getaddrinfo|connect ETIMEDOUT|PrismaClient|RESULT:|passed,/.test(r.out);
    check(`${target}: ${label} -> exit 2, refused by the guard, nothing leaked, no connection attempted`, refusedByGuard && noLeak && noConnection, `exit ${r.code}; ${r.out.replace(/\s+/g, ' ').slice(0, 220)}`);
  }
}
{
  const unset = runChild('test-no-double-send.ts', undefined);
  check('with DATABASE_URL unset the guard says so and does NOT load the .env sentinel (it never "trusts .env alone")', /DATABASE_URL is not set/.test(unset.out) && !/ECONNREFUSED/.test(unset.out));
}

// ===========================================================================================================================================================
section('D. the guard modules themselves (probes)');
function probe(code: string, env: Record<string, string>): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: process.cwd(), env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env }, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
{
  const urlOnly = probe("await import('./test-fixtures/require-disposable-url.js'); console.log('DOTENV=' + process.env.DOTENV_CONFIG_PATH);", { DATABASE_URL: GOOD });
  check('the synchronous half accepts the approved URL WITHOUT connecting and switches dotenv off when the caller chose no .env', urlOnly.code === 0 && /URL accepted/.test(urlOnly.out) && /DOTENV=\/nonexistent\//.test(urlOnly.out), urlOnly.out.slice(0, 200));
  const forced = probe("await import('./test-fixtures/require-disposable-url.js'); console.log('DOTENV=' + process.env.DOTENV_CONFIG_PATH);", { DATABASE_URL: GOOD, DOTENV_CONFIG_PATH: sentinel });
  check('Phase 5B.1: dotenv is switched off even when the caller pointed DOTENV_CONFIG_PATH at a file (a database script never loads any .env)', forced.code === 0 && /DOTENV=\/nonexistent\//.test(forced.out) && !forced.out.includes(sentinel), forced.out.slice(0, 200));
  const stopped = probe("await import('./test-fixtures/require-disposable-url.js'); console.log('SCRIPT-BODY-RAN');", { DATABASE_URL: 'postgresql://u@db.example.com/x' });
  check('after a refusal nothing that follows the import runs', stopped.code === 2 && !/SCRIPT-BODY-RAN/.test(stopped.out));
  const unreachable = probe("await import('./test-fixtures/require-disposable-db.js'); console.log('SCRIPT-BODY-RAN');", { DATABASE_URL: `postgresql://temp@127.0.0.1:9/${E2E_DB_NAME}` });
  check('a correct-looking URL whose server cannot be reached or proven is refused at the identity step (exit 2, no script body, no URL printed)', unreachable.code === 2 && /REFUSING TO RUN/.test(unreachable.out) && !/SCRIPT-BODY-RAN/.test(unreachable.out) && !/postgres(ql)?:\/\//i.test(unreachable.out), unreachable.out.replace(/\s+/g, ' ').slice(0, 220));
}

// ===========================================================================================================================================================
section('E. positive: the real disposable database passes (only when started through e2e.sh exec)');
{
  const own = process.env.DATABASE_URL;
  if (own !== undefined && refuses({ DATABASE_URL: own }) === null) {
    const ok = probe("await import('./test-fixtures/require-disposable-db.js'); console.log('SCRIPT-BODY-RAN');", { DATABASE_URL: own, DOTENV_CONFIG_PATH: sentinel });
    check('the approved database passes: URL accepted, identity proven (name, local server, marker), the script body then runs', ok.code === 0 && /URL accepted/.test(ok.out) && /identity proven/.test(ok.out) && /SCRIPT-BODY-RAN/.test(ok.out), ok.out.replace(/\s+/g, ' ').slice(0, 260));
    check('...and only safe identity information was printed', !/postgres(ql)?:\/\//i.test(ok.out) && ok.out.includes(`database=${E2E_DB_NAME}`));
  } else {
    console.log('  (skipped: not started through e2e.sh exec, so there is no disposable DATABASE_URL to prove)');
  }
}

// ===========================================================================================================================================================
section('F. Phase 5B.1: the no-database guard (tests that load the application but must never reach a database)');
{
  const HOSTILE = `postgresql://neon_user:${PW}@ep-cool-darkness-123456.us-east-2.aws.neon.tech/neondb?sslmode=require`;
  const swapped = probe("await import('./test-fixtures/require-no-database.js'); console.log('URL=' + process.env.DATABASE_URL + ' DOTENV=' + process.env.DOTENV_CONFIG_PATH);", { DATABASE_URL: HOSTILE, DOTENV_CONFIG_PATH: sentinel });
  check('a hosted DATABASE_URL exported by the shell is REPLACED by a closed loopback address (127.0.0.1:9)', swapped.code === 0 && /URL=postgresql:\/\/no-database@127\.0\.0\.1:9\/no_database_for_this_test/.test(swapped.out), swapped.out.slice(0, 200));
  check('...the hosted URL, its host and its password appear nowhere in the output', !swapped.out.includes(PW) && !/neon|ep-cool/i.test(swapped.out));
  check('...and dotenv is switched off even though the caller offered a file', /DOTENV=\/nonexistent\//.test(swapped.out) && !swapped.out.includes(sentinel));
  const absent = probe("await import('./test-fixtures/require-no-database.js'); console.log('URL=' + process.env.DATABASE_URL);", {});
  check('with no DATABASE_URL at all it still sets the closed loopback address (no fallback to the driver defaults, which would reach a local server)', absent.code === 0 && /URL=postgresql:\/\/no-database@127\.0\.0\.1:9\//.test(absent.out));
  const queries = probe("await import('./test-fixtures/require-no-database.js'); const pg = (await import('pg')).default; const c = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000 }); try { await c.connect(); console.log('CONNECTED'); } catch (e) { console.log('FAILED:' + e.code); }", { DATABASE_URL: HOSTILE });
  check('a test that unexpectedly queries fails closed: connection refused on this machine, never a connection', /FAILED:ECONNREFUSED/.test(queries.out) && !/CONNECTED/.test(queries.out), queries.out.slice(0, 200));
  const child = probe("await import('./test-fixtures/require-no-database.js'); const { spawnSync } = await import('node:child_process'); const r = spawnSync(process.execPath, ['-e', \"console.log(new URL(process.env.DATABASE_URL).hostname + ':' + new URL(process.env.DATABASE_URL).port + ' ' + process.env.DOTENV_CONFIG_PATH)\"], { encoding: 'utf8' }); console.log('CHILD=' + r.stdout.trim());", { DATABASE_URL: HOSTILE });
  check('a child process started by such a test inherits the closed address and the disabled dotenv (it can reach no database and load no .env)', /CHILD=127\.0\.0\.1:9 \/nonexistent\//.test(child.out), child.out.slice(0, 200));
}

// ===========================================================================================================================================================
section('G. Phase 5B.1: the guard runs BEFORE the database client, the pool and any statement exist');
{
  const PROBE = 'test-fixtures/guard-order-probe.ts';
  const gRun = (url: string | undefined, extra: Record<string, string> = {}): { code: number | null; out: string } => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DOTENV_CONFIG_PATH: sentinel, NODE_ENV: 'production', ...extra };
    if (url !== undefined) env.DATABASE_URL = url;
    const r = spawnSync(process.execPath, ['--import', 'tsx', PROBE], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const nothingAfter = (out: string): boolean => !/GUARD-ORDER:/.test(out);
  const unset = gRun(undefined);
  check('DATABASE_URL unset: exit 2 and neither the spy, the pool, a connection nor the probe body ran', unset.code === 2 && nothingAfter(unset.out), unset.out.slice(0, 240));
  const remote = gRun(`postgresql://u:${PW}@ep-cool-darkness-123456.us-east-2.aws.neon.tech/neondb`);
  check('a hosted URL: exit 2 and nothing after the guard ran (no pool, no connection)', remote.code === 2 && nothingAfter(remote.out) && !remote.out.includes(PW));
  const wrongName = gRun('postgresql://temp@localhost:9/timetable');
  check('another database name on loopback: exit 2 and nothing after the guard ran', wrongName.code === 2 && nothingAfter(wrongName.out));
  const closed = gRun(`postgresql://temp@127.0.0.1:9/${E2E_DB_NAME}`);
  check('the approved name on a closed port (the guard\'s own proof cannot connect): exit 2 and the application\'s pool was never created', closed.code === 2 && /REFUSING TO RUN/.test(closed.out) && nothingAfter(closed.out), closed.out.slice(0, 240));
  const own = process.env.DATABASE_URL;
  if (own !== undefined && refuses({ DATABASE_URL: own }) === null) {
    const ok = gRun(own);
    const at = (needle: string): number => ok.out.indexOf(needle);
    check('with the approved database: URL accepted, then identity proven, and ONLY THEN the spy loads, the pool is created and the probe body runs (in that order)', ok.code === 0 && at('URL accepted') >= 0 && at('URL accepted') < at('identity proven') && at('identity proven') < at('GUARD-ORDER: spy loaded') && at('GUARD-ORDER: spy loaded') < at('GUARD-ORDER: pool created') && at('GUARD-ORDER: pool created') < at('GUARD-ORDER: probe body ran'), ok.out.replace(/\s+/g, ' ').slice(0, 400));
    const inherit = probe("await import('./test-fixtures/require-disposable-db.js'); const { spawnSync } = await import('node:child_process'); const r = spawnSync(process.execPath, ['-e', \"const u = new URL(process.env.DATABASE_URL); console.log(u.hostname + ' ' + u.pathname + ' ' + process.env.DOTENV_CONFIG_PATH)\"], { encoding: 'utf8' }); console.log('CHILD=' + r.stdout.trim());", { DATABASE_URL: own, DOTENV_CONFIG_PATH: sentinel });
    check('a child process started by a guarded script inherits exactly the validated database and the disabled dotenv', new RegExp(`CHILD=(localhost|127\\.0\\.0\\.1|::1|\\[::1\\]) /${E2E_DB_NAME} /nonexistent/`).test(inherit.out), inherit.out.replace(/\s+/g, ' ').slice(0, 300));
  } else {
    console.log('  (the ordering check on the approved database is skipped: not started through e2e.sh exec)');
  }
}

rmSync(scratch, { recursive: true, force: true });
console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
