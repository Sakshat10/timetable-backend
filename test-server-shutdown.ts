// The REAL server entry point (src/server.ts) as a child process: it serves, and on SIGTERM / SIGINT it stops accepting connections, stops the runner,
// closes the database pool and exits 0 promptly; a second signal is harmless; the port is released.
// Run: bash e2e/dashboard/e2e.sh exec npx tsx test-server-shutdown.ts   (disposable database only; the generation runner is disabled for the child)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import './test-fixtures/test-security-env.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };

const portOpen = (port: number): Promise<boolean> => new Promise((resolve) => {
  const s = createConnection({ port, host: '127.0.0.1' });
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});

async function run(signal: NodeJS.Signals, twice: boolean): Promise<void> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  let out = '';
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1', GENERATION_RUNNER_ENABLED: 'false', LOG_LEVEL: 'silent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d: Buffer) => { out += d.toString(); });
  child.stderr!.on('data', (d: Buffer) => { out += d.toString(); });
  const exited = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve) => child.on('exit', (code, sig) => resolve({ code, sig })));
  const started = Date.now();
  while (!/Server listening/.test(out) && Date.now() - started < 40_000) await new Promise((r) => setTimeout(r, 100));
  check(`[${signal}] the server started and listens`, /Server listening/.test(out), out.slice(0, 300));
  const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.status).catch(() => 0);
  check(`[${signal}] /health answers 200`, health === 200, String(health));
  const t0 = Date.now();
  child.kill(signal);
  if (twice) child.kill(signal);
  const result = await Promise.race([exited, new Promise<null>((r) => setTimeout(() => r(null), 15_000))]);
  const ms = Date.now() - t0;
  check(`[${signal}${twice ? ' x2' : ''}] the process exits 0 by itself (not killed, not hung) within a few seconds`, result !== null && result.code === 0 && result.sig === null && ms < 10_000, `${JSON.stringify(result)} ${ms} ms`);
  check(`[${signal}] it logged a graceful shutdown`, /Shutting down gracefully/.test(out), out.slice(-300));
  check(`[${signal}] the port is released`, !(await portOpen(port)));
  if (result === null) child.kill('SIGKILL');
}

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  await run('SIGTERM', false);
  await run('SIGINT', false);
  await run('SIGTERM', true);
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
