// The disposable-database guard for TEST SCRIPTS that write to a database. It is the SAME guard as the dashboard e2e harness (e2e/dashboard/lib/guard.ts): that file
// owns the approved database name, the identity marker, the loopback rule and the URL rules, and this one reuses it, so the two can never drift apart.
//
// A test script that writes to a database must refuse to run unless ALL of these hold (nothing here reads .env):
//   1. DATABASE_URL is present in the PROCESS ENVIRONMENT as the caller passed it (e2e.sh exec builds it from fixed parts). If it is absent the script stops;
//      it never falls back to .env (the developer's .env points at a hosted database) or to any other database.
//   2. The URL is a PostgreSQL URL whose host is exactly localhost, 127.0.0.1 or ::1 (never a hosted or remote host), with no query string, whose database is
//      exactly the approved name, and which carries no password (the disposable database is a passwordless local one; a password means real credentials).
//   3. Only then is a connection opened (never before), and the server itself must answer: current_database() is the approved name, the server address is
//      this machine, and the database carries the identity marker written by `e2e.sh create`. A database that merely has the right name is refused.
//
// Messages carry only safe identity information (database name, loopback host and port, user): never the URL, a password or a remote host.
import { createRequire } from 'node:module';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import pg from 'pg';
import { assertDisposableIdentity, assertDisposableUrl, assertIdentityRow, IDENTITY_SQL, type Target } from '../e2e/dashboard/lib/guard.js';

export const GUARD_PREFIX = 'DISPOSABLE DB GUARD';
export const HOW_TO_RUN = 'Run the script through the disposable environment:  E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx <script>.ts';
export const DOTENV_DISABLED_PATH = '/nonexistent/disposable-db-guard-dotenv-disabled';
/** What a test that must NEVER reach a database gets as DATABASE_URL (see require-no-database.ts): a closed loopback port (9, "discard"), a name that exists nowhere. */
export const NO_DATABASE_URL = 'postgresql://no-database@127.0.0.1:9/no_database_for_this_test';

/** Pure. Validates what the process was given and returns the credential-free target. Never reads .env, never connects. Throws a message that is safe to print. */
export function assertDisposableEnvironment(env: Record<string, string | undefined>): Target {
  const raw = env.DATABASE_URL;
  if (raw === undefined || raw.trim() === '') {
    throw new Error(`DATABASE_URL is not set in the process environment. This script never reads .env and never falls back to another database. ${HOW_TO_RUN}`);
  }
  const target = assertDisposableUrl(raw.trim());
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error('DATABASE_URL is not a valid URL.'); }
  if (url.password !== '') throw new Error('DATABASE_URL carries a password. The disposable database is a passwordless local database; refusing what looks like real credentials.');
  return target;
}

/** Opens ONE short-lived connection (only after assertDisposableEnvironment passed) and proves from the server's own answers that it is the disposable database. */
export async function proveDisposableDatabase(rawUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: rawUrl.trim(), connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    await assertDisposableIdentity(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * The SAME proof, but SYNCHRONOUS: it returns (or throws) before the calling module finishes evaluating, so no sibling module (Prisma client, pool, test body) can
 * run while the proof is pending. The one short-lived connection is made by a worker thread; this thread blocks on a shared flag until the worker answers
 * (or `timeoutMs` passes, which refuses). Only the error CODE of a failure is reported (never the URL, a host or a driver message).
 */
export function proveDisposableDatabaseSync(rawUrl: string, timeoutMs = 10_000): void {
  const { port1, port2 } = new MessageChannel();
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const code = `
    const { workerData } = require('node:worker_threads');
    const pg = require(workerData.pgPath);
    (async () => {
      let out;
      const client = new pg.Client({ connectionString: workerData.url, connectionTimeoutMillis: 5000 });
      try { await client.connect(); out = { ok: true, row: (await client.query(workerData.sql)).rows[0] }; }
      catch (error) { out = { ok: false, code: String((error && error.code) || 'CONNECT_FAILED').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) }; }
      finally { await client.end().catch(() => undefined); }
      workerData.port.postMessage(out);
      Atomics.store(workerData.flag, 0, 1);
      Atomics.notify(workerData.flag, 0);
    })();`;
  const worker = new Worker(code, { eval: true, workerData: { pgPath: createRequire(import.meta.url).resolve('pg'), url: rawUrl.trim(), sql: IDENTITY_SQL, port: port2, flag }, transferList: [port2], execArgv: [] }); // execArgv: [] so the worker is plain CommonJS whatever the parent was started with (--input-type=module, --import tsx)
  try {
    Atomics.wait(flag, 0, 0, timeoutMs);
    const message = receiveMessageOnPort(port1)?.message as { ok: true; row: { db: string; addr: string; marker: string | null } } | { ok: false; code: string } | undefined;
    if (message === undefined) throw new Error('the disposable database did not answer in time (nothing was run).');
    if (!message.ok) throw new Error(`could not connect to the disposable database (${message.code}). Create it first with:  bash e2e/dashboard/e2e.sh create`);
    assertIdentityRow(message.row);
  } finally {
    void worker.terminate();
    port1.close();
  }
}

export const describeTarget = (target: Target): string => `database=${target.database} host=${target.host}:${target.port} user=${target.user}`;
