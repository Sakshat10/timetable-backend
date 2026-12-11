// The disposable-database guard for a test script that touches a database. Import it FIRST, before anything else (in particular before 'dotenv/config', which the
// scripts no longer import at all, and before any module that creates a pool or a Prisma client):
//
//   import './test-fixtures/require-disposable-db.js';   // must stay the first import
//
// 1. the URL is validated (absent, remote, wrongly named, with a query string or with a password -> exit 2, no connection) and dotenv is switched off;
// 2. one connection, made on a worker thread while THIS module waits, proves the server's own identity (database name, local server, identity marker).
// The whole guard is SYNCHRONOUS: nothing else in the process (no sibling import, no Prisma client, no pool, no test statement) runs until it has passed, and a failure
// exits 2 first. See disposable-db-guard.ts for the rules. Messages carry only safe identity information.
import './require-disposable-url.js';
import { GUARD_PREFIX, proveDisposableDatabaseSync } from './disposable-db-guard.js';

try {
  proveDisposableDatabaseSync(process.env.DATABASE_URL!);
  console.log(`${GUARD_PREFIX}: identity proven (name, local server, marker)`);
} catch (error) {
  console.error(`${GUARD_PREFIX}: REFUSING TO RUN. ${error instanceof Error ? error.message.replace(/postgres(ql)?:\/\/\S+/gi, '[url]') : 'unknown error'}`);
  process.exit(2);
}
