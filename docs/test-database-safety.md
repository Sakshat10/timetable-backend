# Test database safety

No test script in this repository can reach a hosted, shared or production database, and none loads a `.env` file.
This page says how that is enforced, how to run each kind of test, and what is still outside the guard.

## The rule

Every test script is one of four kinds, and each kind has exactly one entry point:

| Kind | First import (or first line) | What it does |
|---|---|---|
| **Pure** (no database module, no dotenv; e.g. `test-*-core.ts`) | none | Nothing to guard. They run anywhere: `npx tsx test-curriculum-core.ts`. |
| **Database-free but loads the app** (stubs everything; e.g. `test-api-docs.ts`, `test-proxy-trust.ts`) | `./test-fixtures/require-no-database.js` | Switches dotenv off and **replaces** `DATABASE_URL` with a closed loopback address (`127.0.0.1:9`), whatever the shell exported. A test that unexpectedly queries fails with "connection refused" on this machine. Runs anywhere. |
| **Uses a database** (every `*-api`, `*-db`, `*-concurrency`, generation, runner and owner test, plus anything with a child server or worker) | `./test-fixtures/require-disposable-db.js` | Refuses (exit 2) unless the guard conditions below hold. Run it through `e2e.sh exec` only. |
| **curl-based shell tests** (`test-*.sh`; they drive a running backend) | `. "$(dirname "$0")/test-fixtures/require-e2e-server.sh" "$BASE_URL"` | Refuses (exit 2) unless the base URL is `http://127.0.0.1:4010` or `http://localhost:4010` and `e2e.sh health` verifies the disposable database. There is no default to port 4000. |

`e2e/dashboard/seed.ts`, `session.ts` and `verify-api.ts` are started only by `e2e.sh`; they call the harness guard
(`e2e/dashboard/lib/guard.ts`) before their first dynamic import, so nothing that can open a database loads earlier.

## What `require-disposable-db` checks

All of it happens **synchronously, before any other module in the process is evaluated** (no Prisma client, no pool, no test statement can run first):

1. `DATABASE_URL` is present in the **process environment**. If it is absent the script stops; it never falls back to `.env` or to driver defaults.
2. The URL is PostgreSQL, the host is exactly `localhost`, `127.0.0.1` or `::1`, there is no query string, no password, and the database is exactly `timetable_dashboard_e2e_test`.
3. One short-lived connection (made on a worker thread while the guard waits) proves, from the server's own answers, that `current_database()` is that name, the server address is this machine, and the database carries the identity marker written by `e2e.sh create`. A database that merely has the right name is refused.
4. dotenv is switched off for the process **and every child it starts** (`DOTENV_CONFIG_PATH` is forced to a non-existent file; this holds even if the caller had set it).

Messages carry only safe identity information (database name, loopback host and port, user): never the URL, a password or a remote host.
A failed guard exits **2** before any statement is issued.

`require-disposable-url` is the connection-free half (steps 1, 2 and 4). A process that a guarded test starts (the crash-test worker) uses it, so the check cannot disturb
its timing. A child inherits the validated `DATABASE_URL` and the disabled dotenv from its guarded parent; started without them it refuses.
`test-fixtures/timetable-generation/runner-test-kit.ts` also imports the guard as a **backstop**, but each script still imports the guard itself first: that is what keeps `dotenv` from running before the check.

## How to run

```bash
# pure and database-free tests (anywhere; the second kind replaces DATABASE_URL itself)
npx tsx test-curriculum-core.ts
NODE_ENV=production npx tsx test-security-hardening.ts

# tests that use a database (the ONLY supported way: e2e.sh builds the clean environment and the disposable DATABASE_URL)
bash e2e/dashboard/e2e.sh create                       # once
E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-platform-owner-auth.ts

# the curl-based tests: start the disposable backend first
bash e2e/dashboard/e2e.sh start                        # in another terminal
BASE_URL=http://127.0.0.1:4010 ./test-school-api.sh
```

Running a database test directly (`npx tsx test-x.ts`) with no `DATABASE_URL` stops with
`DISPOSABLE DB GUARD: REFUSING TO RUN. DATABASE_URL is not set ...`. With a hosted or shared URL it stops with the loopback rule.

## The tests of the guards

| Script | Needs a database | What it proves |
|---|---|---|
| `test-disposable-db-coverage.ts` | no | Computes, from each script's runtime import graph, which scripts can reach a database or load `.env`; every one of them has a guard as its first import; no test imports dotenv; every shell test sources its guard before its first request. Then runs **every** guarded script with no `DATABASE_URL` (while a `.env` holding a decoy URL is offered) and with a remote, password-carrying URL: each exits 2, names the right reason, leaks nothing and never reaches its body. |
| `test-disposable-db-guard.ts` | negative checks: no; positive checks: only under `e2e.sh exec` | The rules themselves (missing, Neon, remote, pooled, wrong name, missing or wrong marker, password, query string, invalid URL, other DB kind), the guard-before-initialisation order (no pool, no client, no connection before "identity proven"), the no-database guard, and inheritance by child processes. |

Every address used by these tests is either a closed loopback port or a name under the reserved `.invalid` domain, so even a broken guard could not reach a real database.
Add a new database test by putting `import './test-fixtures/require-disposable-db.js';` first; `test-disposable-db-coverage.ts` fails until you do.

## Known limits

- The guard proves the **disposable database's** identity. It cannot stop someone who edits the guard, or runs `npx prisma migrate` or another tool of their own against a hosted URL.
- `resetOwnerOperationLimits()` (`test-fixtures/owner-limit-reset.ts`) deletes only the seven `owner-*` operation namespaces, never the owner login or school limits; it carries its own disposable-database guard. Tests of the owner limits do not call it between the requests they count.
- `platform_audit_events` is append-only (migration `20261210090000`), so tests leave their audit rows behind in the disposable database; `e2e.sh reset --yes` rebuilds it.
- `resetOperationLimits()` in the runner kit deletes rate-limit counters by key pattern for every school in the disposable database. The keys are hashed, so it cannot be narrowed.
  That is acceptable only because the guard guarantees it runs in the disposable database.
- The shell tests drive whatever listens on port 4010. `e2e.sh health` proves the **harness database** is disposable and that something answers on 4010; it does not prove who started that backend.
  Start it with `e2e.sh start` (the only supported way).
- Two scripts that **test** the guards (`test-disposable-db-guard.ts`, `test-disposable-db-coverage.ts`) contain probe programs as text and start children; every child runs behind a guard or with a closed address.
