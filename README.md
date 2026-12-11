# Timetable Backend

REST API for a school timetable maker. A school's admin sets up the academic year (grades, sections, subjects, teachers,
weekly subject requirements, teacher assignments and the weekly schedule), checks feasibility, generates timetables with
a constraint solver, edits and publishes them, and handles teacher absences with automatic substitute assignment.

The frontend lives in a separate repository. This repository contains the API, the database schema and the solver.

## Features

- **Multi-school, session based**: every authenticated endpoint derives the school from the admin's session cookie; the
  client never supplies it. A record that belongs to another school is refused (403); an unknown one is 404.
- **School setup**: schools, admins (one-time setup token for the first admin), academic years, grades, streams, sections,
  subjects, teachers, teacher-subject, teacher-subject-grade (whole-grade) and teacher-subject-stream (single-stream) eligibility, teacher workload capacity (maximum weekly periods per teacher), subject requirements, section-subject-teacher
  assignments, curriculum, and bulk creation endpoints.
- **Schedule configuration**: working days, periods per day and one break position per day (no clock times).
- **Feasibility analysis**: a read-only readiness report for an academic year (configuration, requirements, teacher
  eligibility and capacity). Sections and subjects without an explicit teacher assignment get a teacher allocated
  automatically, by the same allocator in the report and in generation.
- **Timetable generation**: builds a problem snapshot, runs the Python OR-Tools CP-SAT solver as a separate process, and
  stores the result as a draft timetable version with metrics. Generation runs are tracked and recoverable.
- **Timetable versions**: validate, edit (move/swap lessons), lock, clone and publish versions; drafts can be deleted;
  published versions are immutable history; a draft whose configuration changed since generation is reported as stale.
- **Substitutions**: teacher absences, cover requests, automatic and manual substitute assignment with a school-level policy
  for four consecutive periods, and a history of events.
- **Platform owner authentication**: a separate identity from school admins (own tables, cookie and `/api/platform/*` routes): `POST /api/platform/auth/login`, `POST /api/platform/auth/logout`, `GET /api/platform/auth/me`. Owners can change their own password (`POST /api/platform/auth/change-password`, which signs them out everywhere). Owners are created, recovered, deactivated and signed out only with operator commands (`npm run owner:create`, `npm run owner:manage`); there is no registration endpoint and no public reset. Owner operations are rate limited per owner and the owner audit trail is append-only. See `src/modules/platform-auth/README.md` and `docs/owner-security-operations.md`.
- **Owner-controlled school creation**: `POST /api/platform/schools` (owner session only) creates a school, its first administrator and its subscription in one transaction and returns a one-time temporary password; `GET /api/platform/schools` and `GET /api/platform/schools/:id` list and show schools (search, paging, status and subscription filters; never credentials). The first sign-in with that password is restricted by the backend to `POST /api/admin/change-password` until the password is replaced. A school can be suspended and a subscription can end: both are enforced on login and on every request of an open session. See `src/modules/platform-school/README.md`.
- **Platform owner operations**: owner-only APIs under `/api/platform/`: suspend and reactivate a school (`PATCH /schools/:id/suspend|reactivate`), manage its subscription (`GET|POST|PATCH /schools/:id/subscription`, `POST .../subscription/extend`), manage its administrators (list, view, deactivate, reactivate, reset the temporary password), `GET /analytics`, `GET /audit-events` and `GET /health`. A suspension takes effect on open sessions at once; reactivating never overrides an expired subscription. See `src/modules/platform-operations/README.md`.
- **API documentation**: Swagger UI at `/documentation` and the OpenAPI document at `/documentation/json`, served only in development and test. Elsewhere (including production on Render) they are off unless `ENABLE_API_DOCS=true`. To try protected routes, call `POST /api/admin/login` from the page: the browser keeps the session cookie.

## Tech stack

| Area | Technology |
|---|---|
| Runtime / language | Node.js 24, TypeScript (strict, ES modules) |
| Web framework | Fastify 5 (`@fastify/cookie`, `@fastify/cors`, `@fastify/swagger`) |
| Database | PostgreSQL via Prisma 7 with the `pg` driver adapter |
| Validation | Zod 4 |
| Solver | Python 3.14 with OR-Tools CP-SAT (`solver/`) |

## Getting started

### Prerequisites

- Node.js 24 and npm (the project is developed on Node 24; `package.json` has no `engines` pin)
- A PostgreSQL database (a local instance or a hosted one such as Neon)
- Python 3.14.7 (pinned in `solver/.python-version`; only needed for timetable generation)

### Install and configure

```bash
npm install
cp .env.example .env     # then edit .env
```

`.env.example` documents every variable. The main ones:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (required) |
| `PORT`, `HOST` | Where the API listens (defaults `4000`, `0.0.0.0`) |
| `NODE_ENV`, `LOG_LEVEL` | Environment and log level (`LOG_LEVEL` defaults to `info`) |
| `COOKIE_SECRET` | Session cookie secret; required outside development/test (at least 32 random characters) |
| `FRONTEND_URL` | Allowed CORS origin (default `http://localhost:3000`) |
| `PLATFORM_ADMIN_URL` | Origin of the platform-owner console: the only origin allowed to call `/api/platform/*`, and the `Origin` its state-changing requests must carry (default `http://localhost:3001` in development; unset in production refuses owner mutations) |
| `PUBLIC_SCHOOL_REGISTRATION` | Serves the deprecated public `POST /api/schools`. **Unset = `disabled` everywhere except development/test** (fail closed): it answers `410 Gone` and only the platform owner can create schools. Production serves it only with an explicit `enabled` (startup warning) |
| `SUBSCRIPTION_GRACE_DAYS` | Whole days (0-90, default 0) an ACTIVE/TRIAL subscription keeps working after its end date |
| `TRUST_PROXY` | Set when the API runs behind a reverse proxy, so rate limits use the real client address |
| `SETUP_TOKEN_TTL_HOURS` | Lifetime of a school's first-admin setup token (default 24) |
| `RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE` | Authenticated requests per school per minute, per process (default 600) |
| `RATE_LIMIT_MAX_ENTRIES`, `RATE_LIMIT_CLEANUP_INTERVAL_SECONDS` | Bounds of the in-memory rate-limit counters |

### Rate limits

Counters that must hold across API instances live in PostgreSQL (`rate_limit_counters`) and fail closed (503) if the database cannot answer.
All answers are `429` with `Retry-After`. Identities are keyed hashes; no address, email or id is stored raw.

| Endpoint(s) | Limit |
|---|---|
| `POST /api/admin/login` | 20 **failed** attempts per client address per 15 min (a correct password still signs in; a wrong one then gets 429, and every attempt still costs a password verification), plus a progressive delay (1, 2, 4, 8 s at most) per account after the 3rd wrong password. Never a permanent lock. |
| `POST /api/admin/register` | 3 per client address per hour |
| `POST /api/schools` | 3 per client address per 24 hours |
| `POST /api/timetable-generations` | 6 per school and 3 per admin per 10 min (failed requests are refunded) |
| `GET /api/timetable-feasibility` | 30 per school per 5 min |
| both auto-assign endpoints | 20 per school per 5 min (a range is at most 366 days) |
| `POST /api/timetable-versions/:id/clone` | 10 per school per 10 min |
| bulk creates and curriculum writes | 30 per school per 5 min |
| `GET /api/timetable-versions?includeStaleness=true` | 60 per school per 5 min (the plain list is not limited); at most the 50 newest versions are assessed per request, older ones report `NOT_ASSESSED` |
| all authenticated requests | 600 per school per minute, per process (in memory) |

Behind a proxy set `TRUST_PROXY`, otherwise all users share the proxy's address. A fixed window can admit up to twice a limit across a window boundary.

### List bounds

Every school-scoped list returns at most 5 000 rows. A response that reaches that ceiling carries `X-Result-Truncated: true`. `GET /api/subjects`, `/api/teachers`,
`/api/section-subject-teachers` and `/api/subject-requirements` also take `limit` (1-5000) and `offset` to read the rest in a stable order. The curriculum overview of an
academic year with more than 5 000 grades, streams, sections or requirements is refused with 413. `GET /api/substitutions` already pages with `limit` (max 500) and `offset`.

### Substitution reconciliation

Reading or changing cover requests first reconciles them with the published timetable. The shared reads happen once per school (not once per absence), new requests are
inserted in batches inside bounded transactions (3 000 rows each), simultaneous requests of one school share at most two reconciliations, and a reconciliation with nothing
to do writes nothing. Across several API instances the per-school advisory lock still serialises them.

Timetable generation has further optional settings (`SOLVER_*`, `GENERATION_*`); see [DEVELOPMENT.md](DEVELOPMENT.md).
Never commit `.env`; it is git-ignored.

### Database

```bash
npm run prisma:generate     # generate the Prisma client
npm run prisma:migrate      # create/apply migrations in development (prisma migrate dev)
```

In production apply the committed migrations with `npx prisma migrate deploy`.

### Solver (for timetable generation)

```bash
cd solver
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

See [solver/README.md](solver/README.md) for the protocol and its tests.

### Run

```bash
npm run dev        # development server with reload, http://localhost:4000
npm run build      # compile to dist/
npm start          # run the compiled build
npm run typecheck  # type-check without emitting
```

Health checks: `GET /health` (liveness, no database) and `GET /health/ready` (readiness, one `SELECT 1`; 503 when the database is unreachable). Render's health check path should be `/health`; use `/health/ready` for monitors and deploy smoke tests (`docs/owner-security-operations.md`, section 8). Deployment architecture, proxy verification, solver provisioning, migration runbook and the production environment matrix: [docs/deployment-readiness.md](docs/deployment-readiness.md) (an audit, not a deployment). Swagger UI: `http://localhost:4000/documentation` (development and test only; set `ENABLE_API_DOCS=true` to serve it elsewhere).

To issue a new setup token for a school whose token expired or that has no admin yet:
`npm run setup-token -- --school-id <uuid> --confirm-code <school code> [--ttl-hours <1-168>]`
(the token is the only thing printed to stdout; see `src/cli/issue-setup-token.ts`).

## Project structure

```
prisma/               schema.prisma and SQL migrations
solver/               Python CP-SAT solver (separate process) and its tests
src/
  app.ts, server.ts   Fastify app and entry point
  config/             database client, Swagger, security configuration
  middleware/         authentication and rate limiting
  modules/<name>/     routes, controller, service and Zod schemas per feature
  types/, utils/      shared API types, error handling, password and token helpers
  cli/                operator commands (setup token)
e2e/dashboard/        disposable local backend and database for browser testing
test-*.ts, test-*.sh  regression tests (see Testing)
test-fixtures/        shared test helpers and fake solvers
```

Each module follows the same layering: routes → controller (request handling) → service (business logic and Prisma
access), with Zod schemas for input validation. Several modules have their own `README.md` describing their endpoints and
rules, for example [substitution](src/modules/substitution/README.md) and
[schedule-config](src/modules/schedule-config/README.md).

API responses use the envelope `{ "success": boolean, "message": string, "data"?: ..., "errors"?: ... }`
(`GET /health` returns `{ "status": "ok", "timestamp": ... }`; `GET /health/ready` returns `{ "status": "ready"|"unavailable", "timestamp": ... }`).

## Testing

There is no single `npm test` command; the tests are standalone scripts run with `tsx`.

```bash
# Pure logic tests: no database, no server
npx tsx test-timetable-generation-core.ts
npx tsx test-substitution-core.ts
NODE_ENV=production npx tsx test-security-hardening.ts

# Solver tests
cd solver && .venv/bin/python -m unittest discover -s tests -t .
```

Tests that use a database run **only against the disposable local database** `timetable_dashboard_e2e_test`, through
`bash e2e/dashboard/e2e.sh exec npx tsx <test>.ts`. Each starts with a guard that exits `2` unless `DATABASE_URL` comes from the
process environment (never `.env`), is a loopback URL for that database, and the server itself proves its identity; no test loads a `.env` file.
The `test-*.sh` scripts call a running server with `curl` and `jq` and accept only the disposable backend on port 4010
(`bash e2e/dashboard/e2e.sh start`). `e2e/dashboard/e2e.sh` creates, migrates and seeds the database; see
[e2e/dashboard/README.md](e2e/dashboard/README.md) and [docs/test-database-safety.md](docs/test-database-safety.md).

## Further documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): layering and request flow
- [DEVELOPMENT.md](DEVELOPMENT.md): development guide and patterns
- [CHANGELOG.md](CHANGELOG.md): notable changes
- [solver/README.md](solver/README.md): solver contract and setup

## License

ISC
