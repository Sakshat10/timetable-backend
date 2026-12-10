// Import this FIRST in a test script that loads the application (so a database pool object exists) but must NEVER reach a database: it stubs everything it needs.
//
//   import './test-fixtures/require-no-database.js';   // must stay the first import
//
// It is the counterpart of require-disposable-db.ts, for tests that have no business with any database. Before any other module runs it:
//   1. switches dotenv off, always: no .env file is loaded, so no hosted database URL can enter the process;
//   2. REPLACES DATABASE_URL with a closed loopback address, whatever the caller (or the shell) had exported. A test that unexpectedly queries therefore
//      fails with "connection refused" on this machine; it can never reach a hosted or a local database. Child processes inherit the same values.
// The script's own body may still set a different DATABASE_URL for its purpose (the old closed-port pattern); that is allowed to override this default.
import { DOTENV_DISABLED_PATH, GUARD_PREFIX, NO_DATABASE_URL } from './disposable-db-guard.js';

process.env.DOTENV_CONFIG_PATH = DOTENV_DISABLED_PATH;
process.env.DOTENV_CONFIG_QUIET = 'true';
process.env.DATABASE_URL = NO_DATABASE_URL;
console.log(`${GUARD_PREFIX}: no-database mode (DATABASE_URL is a closed loopback address; no .env is loaded)`);
