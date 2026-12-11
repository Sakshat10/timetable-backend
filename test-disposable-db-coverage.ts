// Repository-wide protection check: EVERY test script that can reach a database (or load a .env file) must start with a guard, and each guard must really refuse.
//
// STATIC (reads source files only; this script itself reaches no database and loads no module of the application):
//   * Every test entry point (test-*.ts at the repository root, everything under test-fixtures/, and the e2e scripts) is classified from its RUNTIME import graph
//     (type-only imports are ignored; a guard module is a boundary):
//       - REACHES A DATABASE  : the graph contains src/config/database.ts, or imports pg / @prisma/client / @prisma/adapter-pg at runtime
//       - LOADS .env          : the graph imports dotenv or dotenv/config
//       - PURE                : neither
//   * Anything that reaches a database or loads .env must have a guard as its FIRST import: require-disposable-db (needs the approved disposable database),
//     require-disposable-url (same URL rules, no connection; for a process the guarded test spawns) or require-no-database (never reaches a database).
//   * No test file imports dotenv itself (a test never loads .env).
//   * A script that imports the shared runner kit also has its own first-import guard (the kit's own guard is only a backstop), and a script guarded by
//     require-no-database neither uses the kit nor issues its own queries.
// DYNAMIC (child processes with an explicit, minimal environment; every address used is a closed loopback port or a name under the reserved .invalid domain):
//   * EVERY script guarded by require-disposable-db / -url, started WITHOUT DATABASE_URL while a .env file that holds a decoy URL is offered, stops with exit 2
//     and "DATABASE_URL is not set" (so the decoy was not loaded), before running anything;
//   * the same scripts started with a remote (Neon-looking) URL that carries a password stop with exit 2, and neither the host nor the password is printed.
//
// Run it with plain `npx tsx test-disposable-db-coverage.ts` (it needs no database).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve('.');
let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => {
  if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (t: string): void => console.log(`\n── ${t} ──`);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Static analysis
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
const GUARD_FILES = new Set(['test-fixtures/require-disposable-db.ts', 'test-fixtures/require-disposable-url.ts', 'test-fixtures/require-no-database.ts', 'test-fixtures/disposable-db-guard.ts', 'e2e/dashboard/lib/guard.ts']);
const DB_MODULE = 'src/config/database.ts';
const DB_PACKAGES = new Set(['pg', '@prisma/client', '@prisma/adapter-pg']);
const DOTENV_PACKAGES = new Set(['dotenv', 'dotenv/config']);

// Full-line // comments first (they may mention a glob such as /api/platform/*), then block comments that start a line. Trailing comments stay (harmless to the scans below).
const stripComments = (src: string): string => src.replace(/^\s*\/\/.*$/gm, '').replace(/^\s*\/\*[\s\S]*?\*\//gm, '');

/**
 * The two scripts that TEST the guards contain probe programs as text (child processes started with `-e`). Those strings mention import('pg') and new pg.Client, but the
 * script itself loads nothing that can reach a database: only its static imports count for it, and every program it starts runs behind a guard or the no-database guard.
 */
const PROBE_TEXT_SCRIPTS = new Set(['test-disposable-db-guard.ts', 'test-disposable-db-coverage.ts']);

interface Edge { spec: string; typeOnly: boolean }
const sourceCache = new Map<string, string>();
const read = (rel: string): string => {
  let s = sourceCache.get(rel);
  if (s === undefined) { s = stripComments(readFileSync(path.join(ROOT, rel), 'utf8')); sourceCache.set(rel, s); }
  return s;
};
/** Static import/export-from edges plus dynamic import() / require() calls. */
function edgesOf(rel: string): Edge[] {
  const src = read(rel);
  const edges: Edge[] = [];
  for (const m of src.matchAll(/^(import|export)\s+(type\s+)?(?:([^'";]*?)\s+from\s+)?['"]([^'"]+)['"]/gm)) {
    const clause = (m[3] ?? '').trim();
    let typeOnly = m[2] !== undefined;
    if (!typeOnly && /^\{[^}]*\}$/.test(clause)) {
      const names = clause.slice(1, -1).split(',').map((n) => n.trim()).filter(Boolean);
      typeOnly = names.length > 0 && names.every((n) => n.startsWith('type '));
    }
    edges.push({ spec: m[4]!, typeOnly });
  }
  if (PROBE_TEXT_SCRIPTS.has(rel)) return edges;
  for (const m of src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) edges.push({ spec: m[1]!, typeOnly: false });
  for (const m of src.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) edges.push({ spec: m[1]!, typeOnly: false });
  return edges;
}
function resolveRel(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec.replace(/\.js$/, '')));
  for (const c of [`${base}.ts`, `${base}/index.ts`]) if (existsSync(path.join(ROOT, c))) return c;
  return null;
}
const CHILD_THAT_REACHES_DATABASE = /['"`/]src\/(server|cli\/[\w-]+)\.ts['"`]|runner-worker/;
interface Reach { database: boolean; dotenv: boolean; packages: Set<string> }
function reachOf(entry: string): Reach {
  const seen = new Set<string>();
  const reach: Reach = { database: false, dotenv: false, packages: new Set() };
  const stack = [entry];
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    if (f === DB_MODULE) reach.database = true;
    // A script that STARTS the server, an operator command or the runner worker reaches the database through that child process.
    if (CHILD_THAT_REACHES_DATABASE.test(read(f)) && !PROBE_TEXT_SCRIPTS.has(f)) reach.database = true;
    if (f !== entry && GUARD_FILES.has(f)) continue; // a guard is a boundary: what it imports is its own business
    for (const e of edgesOf(f)) {
      if (e.typeOnly) continue;
      const r = resolveRel(f, e.spec);
      if (r) { stack.push(r); continue; }
      if (DB_PACKAGES.has(e.spec)) { reach.database = true; reach.packages.add(e.spec); }
      if (DOTENV_PACKAGES.has(e.spec)) { reach.dotenv = true; reach.packages.add(e.spec); }
    }
  }
  return reach;
}

/**
 * The e2e harness scripts (started only by e2e.sh, which builds their environment) use the harness guard directly: their only static imports are node built-ins and
 * ./lib/guard.js, and they call assertDisposableUrl(<the URL from the process environment>) before their first dynamic import(), so nothing that can open a database
 * is loaded before the check.
 */
function e2eGuardFirst(rel: string): boolean {
  const src = read(rel);
  const call = src.indexOf('assertDisposableUrl(process.env.DATABASE_URL)');
  const dynamic = src.search(/\bimport\(/);
  const staticSpecs = [...src.matchAll(/^import\s[^\n]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]!);
  return call >= 0 && staticSpecs.every((s) => s.startsWith('node:') || s === './lib/guard.js') && (dynamic < 0 || call < dynamic);
}

const GUARD_IMPORT = /^import\s+['"](?:\.\/test-fixtures\/|\.\.\/|\.\/)require-(disposable-db|disposable-url|no-database)\.js['"]/m;
type FirstGuard = 'disposable-db' | 'disposable-url' | 'no-database' | 'e2e-lib-guard' | 'none';
function firstGuardOf(rel: string): FirstGuard {
  const first = /^import\s[^\n]*/m.exec(read(rel))?.[0] ?? '';
  const m = GUARD_IMPORT.exec(first);
  if (m) return m[1] as FirstGuard;
  if (rel.startsWith('e2e/dashboard/') && e2eGuardFirst(rel)) return 'e2e-lib-guard';
  return 'none';
}

function listEntries(): string[] {
  const out: string[] = [];
  for (const f of readdirSync(ROOT).sort()) if (/^test-.*\.ts$/.test(f)) out.push(f);
  const walk = (dir: string): void => {
    for (const d of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${d.name}`;
      if (d.isDirectory()) walk(rel); else if (d.name.endsWith('.ts')) out.push(rel);
    }
  };
  walk('test-fixtures');
  for (const f of ['seed.ts', 'session.ts', 'verify-api.ts']) out.push(`e2e/dashboard/${f}`);
  return out;
}

interface Row { file: string; reach: Reach; guard: FirstGuard; usesKit: boolean; ownQueries: boolean; importsDotenv: boolean }
const entries = listEntries();
const rows: Row[] = entries.map((file) => {
  const src = read(file);
  return {
    file,
    reach: reachOf(file),
    guard: firstGuardOf(file),
    usesKit: edgesOf(file).some((e) => !e.typeOnly && /runner-test-kit(\.js)?$/.test(e.spec)),
    ownQueries: !PROBE_TEXT_SCRIPTS.has(file) && /\$(queryRaw|executeRaw|queryRawUnsafe|executeRawUnsafe)|\bprisma\.\w+\.(find|create|update|delete|upsert|count|aggregate|groupBy)|\bnew\s+pg\.(Client|Pool)|\bnew\s+PrismaClient\b/.test(src),
    importsDotenv: edgesOf(file).some((e) => DOTENV_PACKAGES.has(e.spec)),
  };
});
const isGuardFile = (f: string): boolean => GUARD_FILES.has(f);
const exposed = rows.filter((r) => !isGuardFile(r.file) && (r.reach.database || r.reach.dotenv));
const pure = rows.filter((r) => !isGuardFile(r.file) && !r.reach.database && !r.reach.dotenv);
const dbScripts = exposed.filter((r) => r.guard === 'disposable-db' || r.guard === 'disposable-url');
const noDbScripts = exposed.filter((r) => r.guard === 'no-database');

section('A. Inventory (computed from the runtime import graph)');
console.log(`  entries examined: ${rows.length}  | guard modules: ${rows.filter((r) => isGuardFile(r.file)).length}  | PURE (no database module, no dotenv): ${pure.length}`);
console.log(`  EXPOSED (can reach a database or load .env): ${exposed.length}  =  ${dbScripts.length} guarded by a disposable-database guard  +  ${noDbScripts.length} guarded by the no-database guard  +  ${exposed.filter((r) => r.guard === 'e2e-lib-guard').length} using the e2e harness guard  +  ${exposed.filter((r) => r.guard === 'none').length} UNGUARDED`);
console.log(`  PURE: ${pure.map((r) => r.file.replace(/^test-/, '')).join(', ')}`);
console.log(`  no-database guard: ${noDbScripts.map((r) => r.file.replace(/^test-/, '')).join(', ')}`);
check('purely database-free scripts carry no guard they do not need (a guard import is only where a database or .env can be reached)', pure.filter((r) => !r.file.startsWith('e2e/')).every((r) => r.guard === 'none'), pure.filter((r) => r.guard !== 'none' && !r.file.startsWith('e2e/')).map((r) => r.file).join(', '));
check('the repository has test scripts to examine (the scan found them)', rows.length > 50 && exposed.length > 40);
check('every entry point that can reach a database or load .env starts with a guard as its FIRST import', exposed.every((r) => r.guard !== 'none'), exposed.filter((r) => r.guard === 'none').map((r) => r.file).join(', '));
check('no test file imports dotenv (a test never loads .env; the guards switch it off for the processes they start)', rows.every((r) => !r.importsDotenv), rows.filter((r) => r.importsDotenv).map((r) => r.file).join(', '));
check('every script that imports the shared runner kit has its own disposable-database guard as the first import (the kit guard is only a backstop)', rows.filter((r) => r.usesKit && !r.file.includes('runner-test-kit')).every((r) => r.guard === 'disposable-db' || r.guard === 'disposable-url'), rows.filter((r) => r.usesKit && r.guard !== 'disposable-db' && r.guard !== 'disposable-url').map((r) => r.file).join(', '));
check('the shared runner kit itself is protected (first import is the disposable-database guard)', firstGuardOf('test-fixtures/timetable-generation/runner-test-kit.ts') === 'disposable-db');
check('a script guarded as "no database" uses neither the runner kit nor its own queries or clients', noDbScripts.every((r) => !r.usesKit && !r.ownQueries), noDbScripts.filter((r) => r.usesKit || r.ownQueries).map((r) => r.file).join(', '));
check('every script that issues its own queries or clients is guarded by a DISPOSABLE-database guard, never by the no-database guard', rows.filter((r) => r.ownQueries && !isGuardFile(r.file)).every((r) => r.guard === 'disposable-db' || r.guard === 'disposable-url' || r.guard === 'e2e-lib-guard'), rows.filter((r) => r.ownQueries && !['disposable-db', 'disposable-url', 'e2e-lib-guard'].includes(r.guard) && !isGuardFile(r.file)).map((r) => r.file).join(', '));
check('the guard imports are real side-effect imports with a .js specifier that resolves to an existing guard module', exposed.filter((r) => r.guard !== 'e2e-lib-guard').every((r) => { const spec = /^import\s+['"]([^'"]+)['"]/m.exec(read(r.file))?.[1] ?? ''; const resolved = resolveRel(r.file, spec); return resolved !== null && GUARD_FILES.has(resolved); }));
check('the tests that spawn the server or a worker are guarded by a disposable-database guard (the child inherits the validated DATABASE_URL and the disabled-dotenv setting)', ['test-server-shutdown.ts', 'test-timetable-generation-server.ts', 'test-timetable-generation-runner-crash.ts', 'test-timetable-generation-locks.ts', 'test-admin-bootstrap.ts', 'test-platform-owner-auth.ts'].every((f) => { const r = rows.find((x) => x.file === f); return r !== undefined && (r.guard === 'disposable-db'); }));
check('the e2e scripts use the harness guard (lib/guard.ts) as their mechanism', exposed.filter((r) => r.file.startsWith('e2e/')).every((r) => r.guard === 'e2e-lib-guard' || /assertDisposableUrl/.test(read(r.file))));
check('the worker that tests spawn starts with the (synchronous, connection-free) URL guard', firstGuardOf('test-fixtures/timetable-generation/runner-worker.ts') === 'disposable-url');

// The curl-based shell tests: static rules. (Dynamic refusals are in section D.)
const shellScripts = readdirSync(ROOT).filter((f) => /^test-.*\.sh$/.test(f)).sort();
section('A2. The curl-based shell tests (test-*.sh): they act on whatever backend BASE_URL names, so each sources the e2e-server guard before its first request');
{
  const body = (f: string): string => readFileSync(path.join(ROOT, f), 'utf8');
  const guardLine = (f: string): number => body(f).split('\n').findIndex((l) => /^\.\s+"\$\(dirname "\$0"\)\/test-fixtures\/require-e2e-server\.sh"\s+"\$(BASE_URL|API_URL)"/.test(l));
  const firstRequest = (f: string): number => body(f).split('\n').findIndex((l) => /(^|[^#\w-])curl\s/.test(l.replace(/#.*$/, '')));
  console.log(`  shell tests: ${shellScripts.length}`);
  check('there are shell tests to examine', shellScripts.length >= 10);
  check('every shell test sources the guard (with its base URL variable) before its first request', shellScripts.every((f) => guardLine(f) >= 0 && (firstRequest(f) < 0 || guardLine(f) < firstRequest(f))), shellScripts.filter((f) => guardLine(f) < 0 || (firstRequest(f) >= 0 && guardLine(f) > firstRequest(f))).join(', '));
  check('no shell test defaults to, or hard-codes, port 4000 (the developer\'s own server) as its target', shellScripts.every((f) => !/^(BASE_URL|API_URL)=.*:4000/m.test(body(f))), shellScripts.filter((f) => /^(BASE_URL|API_URL)=.*:4000/m.test(body(f))).join(', '));
  check('the guard accepts only the e2e backend and verifies the disposable database through e2e.sh health', /http:\/\/127\.0\.0\.1:4010\|http:\/\/localhost:4010/.test(readFileSync(path.join(ROOT, 'test-fixtures/require-e2e-server.sh'), 'utf8')) && /e2e\.sh" health/.test(readFileSync(path.join(ROOT, 'test-fixtures/require-e2e-server.sh'), 'utf8')));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Dynamic: every disposable-database script refuses, before doing anything
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
interface Outcome { code: number | null; out: string; timedOut: boolean }
function run(script: string, env: Record<string, string>, timeoutMs = 60_000): Promise<Outcome> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: ROOT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', NODE_ENV: 'test', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out = (out + d.toString()).slice(-6_000); });
    child.stderr.on('data', (d: Buffer) => { out = (out + d.toString()).slice(-6_000); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, timedOut }); });
  });
}
async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { for (;;) { const i = next++; if (i >= items.length) return; results[i] = await fn(items[i]!); } }));
  return results;
}

const DECOY_MARKER = 'DECOY-FROM-DOTENV-FILE';
const DECOY_ENV_FILE_URL = `postgresql://${DECOY_MARKER}@127.0.0.1:9/timetable_dashboard_e2e_test`; // a closed loopback port: even if it were loaded, nothing could be reached
const REMOTE_URL = 'postgresql://ownerpw:Sup3rSecretPw@ep-cool-neon-000000.invalid/neondb'; // reserved .invalid domain: never resolves
const scratch = mkdtempSync(path.join(tmpdir(), 'disposable-coverage-'));
const decoyEnvPath = path.join(scratch, 'decoy.env');
writeFileSync(decoyEnvPath, `DATABASE_URL=${DECOY_ENV_FILE_URL}\n`);

async function main(): Promise<void> {
  const targets = dbScripts.filter((r) => !r.file.includes('/') || r.file.endsWith('runner-worker.ts')).map((r) => r.file);
  section(`B. Every disposable-database script (${targets.length}) refuses with no DATABASE_URL, even when a .env that holds a URL is offered`);
  const missing = await pool(targets, 8, async (f) => ({ f, r: await run(f, { DOTENV_CONFIG_PATH: decoyEnvPath }) }));
  check('each stops with exit 2 (never hangs, never runs its body)', missing.every((x) => x.r.code === 2 && !x.r.timedOut), missing.filter((x) => x.r.code !== 2).map((x) => `${x.f}:${x.r.code}${x.r.timedOut ? ' TIMEOUT' : ''}`).join(', '));
  check('each says DATABASE_URL is not set: the .env file offered to it was not loaded', missing.every((x) => /DATABASE_URL is not set/.test(x.r.out)), missing.filter((x) => !/DATABASE_URL is not set/.test(x.r.out)).map((x) => x.f).join(', '));
  check('no output mentions the decoy URL from the .env file or a password', missing.every((x) => !x.r.out.includes(DECOY_MARKER)));
  check('no script reached its own body (no "RESULT:" line, no test check marks)', missing.every((x) => !/RESULT:|✓/.test(x.r.out)));

  section(`C. The same scripts refuse a remote (Neon-looking) URL with a password: exit 2, no host and no password printed`);
  const remote = await pool(targets, 8, async (f) => ({ f, r: await run(f, { DATABASE_URL: REMOTE_URL, DOTENV_CONFIG_PATH: decoyEnvPath }) }));
  check('each stops with exit 2 before any connection', remote.every((x) => x.r.code === 2 && !x.r.timedOut), remote.filter((x) => x.r.code !== 2).map((x) => `${x.f}:${x.r.code}`).join(', '));
  check('each names the loopback rule as the reason', remote.every((x) => /non-loopback database host/.test(x.r.out)), remote.filter((x) => !/non-loopback database host/.test(x.r.out)).map((x) => x.f).join(', '));
  check('no output contains the remote host, the user name or the password', remote.every((x) => !/ep-cool-neon|\.invalid|Sup3rSecretPw|ownerpw/.test(x.r.out)));
  check('no script reached its own body', remote.every((x) => !/RESULT:|✓/.test(x.r.out)));

  section('D. The curl-based shell tests (test-*.sh drive a running backend and change records through it): the guard refuses a base URL that is not the disposable backend');
  const shells = readdirSync(ROOT).filter((f) => /^test-.*\.sh$/.test(f)).sort();
  const runShell = (f: string, baseUrl: string | undefined): Promise<Outcome> => new Promise((resolve) => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    if (baseUrl !== undefined) env.BASE_URL = baseUrl;
    const child = spawn('bash', [f], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out = (out + d.toString()).slice(-4_000); });
    child.stderr.on('data', (d: Buffer) => { out = (out + d.toString()).slice(-4_000); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60_000);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, timedOut }); });
  });
  const hostile = ['http://127.0.0.1:9', 'https://api-hostile-neon-000000.invalid'];
  const shellRuns = await pool(shells.flatMap((f) => hostile.map((u) => ({ f, u }))), 8, async ({ f, u }) => ({ f, u, r: await runShell(f, u) }));
  check('every shell test refuses a closed loopback port and a hosted-looking host: exit 2 and the guard message, before any request', shellRuns.every((x) => x.r.code === 2 && !x.r.timedOut && /E2E SERVER GUARD: REFUSING TO RUN/.test(x.r.out)), shellRuns.filter((x) => x.r.code !== 2 || !/E2E SERVER GUARD/.test(x.r.out)).map((x) => `${x.f}:${x.r.code}`).join(', '));
  check('...no request was made (no curl output, no "success" lines) and the URL is never echoed', shellRuns.every((x) => !/curl:|"success"|HTTP\/|api-hostile|127\.0\.0\.1:9/.test(x.r.out)));

  rmSync(scratch, { recursive: true, force: true });
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}
void main();
