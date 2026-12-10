// SYNCHRONOUS half of the disposable-database guard: import this FIRST (before 'dotenv/config' and before any module that creates a database pool).
// It validates DATABASE_URL as the process was given it and stops the process (exit 2) when it is not the approved disposable database. It opens no connection
// (use ./require-disposable-db.js for the identity proof). It also switches dotenv off unconditionally (no .env is ever loaded).
import { DOTENV_DISABLED_PATH, GUARD_PREFIX, assertDisposableEnvironment, describeTarget } from './disposable-db-guard.js';

// Set BEFORE anything below can run dotenv, and ALWAYS (even when the caller chose a path): a script that writes to a database never obtains a URL, or any
// other setting, from a .env file. Child processes inherit this, so the app code they run (src/server.ts, src/cli/*) loads no .env either.
process.env.DOTENV_CONFIG_PATH = DOTENV_DISABLED_PATH;
process.env.DOTENV_CONFIG_QUIET = 'true';

try {
  const target = assertDisposableEnvironment(process.env);
  console.log(`${GUARD_PREFIX}: URL accepted (${describeTarget(target)})`);
} catch (error) {
  console.error(`${GUARD_PREFIX}: REFUSING TO RUN. ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exit(2);
}
