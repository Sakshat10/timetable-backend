## Solver provisioning and diagnostics (production `SOLVER_UNAVAILABLE` / `ENOENT`)
- **Root cause:** `solver/.venv` is git-ignored and the deployed build only ran the Node steps, so `solver/.venv/bin/python` did not exist and every generation failed with `The Python interpreter is not available (ENOENT)` after the pipeline had already reached the solving stage. Details and Render configuration: `docs/deployment-readiness.md` section 4.1.
- **Provisioning:** new `solver/provision.sh` (`npm run solver:provision`): python3 3.9 to 3.14 check, venv creation, pinned OR-Tools install, `import ortools` check; refuses to overwrite a directory that is not a virtualenv. New `Dockerfile` + `.dockerignore` (Node 24 + Python 3.14.7 + venv, non-root, no secrets or `.env` in the image). `docs/deployment/render.yaml.example`: native build command now ends with `bash solver/provision.sh && node dist/cli/check-solver.js`, plus a Docker option.
- **Diagnostics (operator-only, never in an HTTP answer):** new `timetable-generation.solver-diagnostics.ts` and `npm run solver:check` / `node dist/cli/check-solver.js` (exit 1 on an unusable solver, so a build fails instead of going live without one). `src/server.ts` logs one verdict after start (`✓ Solver ready (...)` or `✗ SOLVER UNAVAILABLE [category]: path, cause and fix`); not awaited, never fatal, skipped when the runner is disabled. Categories separate a venv that was never created, a half-created one, a link to a Python that does not exist on the running machine, a non-executable interpreter, a missing entrypoint and a failing OR-Tools import.
- **Unchanged:** timetable-generation logic, the user-visible failure text, the owner console's fixed health sentence, `/health/ready`, `SOLVER_WORKERS` / `SOLVER_MAX_CONCURRENT_RUNS` and all runner settings, and the no-fallback rule (an unavailable solver is a failed run, never a baseline).
- **Tests:** new `test-solver-diagnostics.ts` (no database, 61 checks; also run inside the Linux image). Verified on Linux locally: image build on arm64 and amd64 (emulated), `test-timetable-generation-solver-client.ts` 190/0 inside the image, provisioning failure and success cases. Not verified: a Render build.

## Registration rate limit per school (security review V-1) and bounded registration audit / operator rotation (L-1, L-2)
- **V-1:** `POST /api/admin/register` is no longer limited per client address (with `TRUST_PROXY` unset that was ONE platform-wide bucket of 3 an hour). New `src/middleware/registration-rate-limit.ts`: a global ceiling `registration-global` (60 per minute; hit first, so per-school rows are bounded) and a per-school limit `registration-school` keyed on the (lower-cased) body school id (10 per hour); a request refused by its school's limit gives its global unit back. Shared PostgreSQL counters, fail closed (503), no client address or forwarded header read, no database lookup (existing and unknown school ids behave identically). Expired rows are removed by the existing cleanup.
- **L-1:** refused registrations are audited by `src/modules/admin/registration-failure-audit.ts`: only for existing schools, at most 20 per school and 200 in total per hour (one `suppressedFurther` marker), not awaited by the request (no timing signal), never thrown, nothing written if the counter store is down.
- **L-2:** the operator command (`npm run setup-token`) refuses a school whose code is still PENDING unless `--replace-pending` is given, locks the token row, and records `REGISTRATION_INVITATION_CREATED` / `_REGENERATED` (actor SYSTEM, `via: operator-cli`, `replacedPending`) in the same transaction.
- **Tests:** new `test-registration-rate-limit.ts` (no database, 41 checks). Database suites updated for the new limits (`test-login-throttle.ts`, `test-admin-bootstrap.ts`, `test-registration-invitations.ts`, `test-platform-school-creation.ts`; new fixture `test-fixtures/registration-limit-reset.ts`); not run in this change (the only guarded disposable database belongs to a running e2e stack).

## School administrator self-registration with one-time invitation codes (migration 20261211090000_add_registration_invitations)
- **Owner school creation no longer creates an administrator or a temporary password.** `POST /api/platform/schools` (no `adminName`/`adminEmail`: a 400 now) creates the school, its subscription and a one-time REGISTRATION CODE in one transaction and returns the code once (`registrationInvitation.registrationCode`, `Cache-Control: no-store`). Existing administrators, including those created the old way, are unchanged.
- **Invitations** reuse `school_setup_tokens` (256-bit `randomBytes`, SHA-256 hash only, one row per school, so never two usable codes) plus a new `revokedAt`. Owner routes: `GET`/`POST /api/platform/schools/:id/registration-invitation` (status; generate: 409 `INVITATION_PENDING` / `SCHOOL_HAS_ADMIN`) and `POST .../registration-invitation/revoke` (409 `NO_PENDING_INVITATION`); per-owner limit `owner-invitation` 20/h.
- **Registration** `POST /api/admin/register {schoolId, registrationCode, email, password}` (`setupToken` kept as a deprecated alias; `name` optional, `admins.name` is now nullable): atomic conditional claim (unconsumed, unrevoked, unexpired) in the admin's transaction; school access (suspension, subscription) checked after the code is proven, with rollback so the code survives; `mustChangePassword: false`. One 401 for every invalid-code case.
- **Audit:** `REGISTRATION_INVITATION_CREATED`, `_REVOKED`, `_REGENERATED`, `SCHOOL_ADMIN_REGISTERED`, `SCHOOL_ADMIN_REGISTRATION_FAILED` (reason category only; only for existing schools). Never a code, hash or password.
- **Tests:** new `test-registration-invitations.ts` (88 checks); creation, owner-operations, bootstrap, rate-limit and migration tests adapted to the new flow.

## Phase 5F: staging proxy verification toolkit and Linux solver validation
- **Fix (`timetable-generation.runner-config.ts`):** the generation runner planned solver slots from `os.totalmem()`, which inside a container reports the host/VM and not the container's memory limit (measured: `--memory 1g` gave 3.8 GiB). `currentResources()` now takes the lower of the installed memory and `process.constrainedMemory()` (`effectiveMemoryBytes`). A container can therefore no longer be planned for more concurrent solves than it can hold. New pure test `test-runner-memory-detection.ts` (11 checks, mutation-checked).
- **Staging proxy toolkit (`docs/deployment/staging-proxy/`, standalone, nothing added to `src/`):** `probe-server.mjs` (staging-only connection probe: explicit enable switch, token-only path, self-expiring, allow-listed header values, everything else by name only, never echoes cookies or authorization), `collect-evidence.mjs`, `analyze-evidence.ts` (runs the evidence through the backend's own `parseTrustProxy`, Fastify and the rate-limit key; selects nothing) and `RUNBOOK.md` (10-step staging procedure separating local from real verification, with the approvals it needs). Tests: `test-proxy-evidence-tools.ts` (36 checks, local sockets and synthetic evidence only).
- **Linux solver validation kit (`docs/deployment/linux-validation/`):** a validation Dockerfile (not a production image), `run.sh` (clean build context, no `.env`, no database, no network at run time), `measure_solve.py`, `runner-view.ts`. Results in `docs/deployment-readiness.md` sections 13-14: 228 solver tests, 190 + 68 + 278 Node-side solver tests on Linux, measured memory/CPU/worker behaviour and resource recommendations.
- Documentation: `docs/deployment-readiness.md` sections 11-15 (proxy status, direct-access assessment, Linux results, resource recommendations, blocker status). Nothing was deployed, migrated or contacted remotely; `TRUST_PROXY` is still unset and no value is recommended.

## Phase 5E: deployment architecture, proxy verification and runtime readiness (documentation only)
- New `docs/deployment-readiness.md`: request-flow diagram, `TRUST_PROXY` assessment (topology UNVERIFIED, recommendation: keep it unset, exact evidence list), Render runtime/build findings (verified in clean-copy builds), Python/OR-Tools provisioning options (Docker recommended after testing in the image), database and migration runbook, health-check recommendation (`/health` for the platform, `/health/ready` as smoke check and monitor), shell/e2e plan with the results of a local run, production environment matrix for the backend, the portal and the school frontend, blockers B1-B5 and an ordered roadmap.
- New `docs/deployment/render.yaml.example` (inactive sketch, no secrets, no migration hook, `TRUST_PROXY` absent) and a "Timetable generation and solver" section in `.env.example` (documented defaults, all commented out).
- No application code, schema or test changed. Nothing was deployed, migrated or contacted remotely.

## Phase 5D.1: test fixes and final regression verification
- **`test-substitution-api.ts`:** the three database-constraint checks that failed under Prisma 7 no longer match words in the error text (the text starts with a code frame of the calling file, and was cut at 400 characters). New pure helper `test-fixtures/db-rejection.ts` reads the SQLSTATE and the exact constraint or index name from Prisma's structured metadata (`meta.driverAdapterError.cause`); each expectation names the rule it expects (for example `teacher_absences_dates_check`, `cover_requests_replacement_slot_key`). A success, a foreign-key error, a different constraint or a non-database error fails the check. Two expectations that were not really testing their rule (the "replacement holds two assignments" check passed vacuously when no second assigned request existed; the "ASSIGNED without a replacement" cases hit the assignment-source rule instead) now exercise the intended constraint. Regression tests for the helper: `test-db-rejection.ts` (pure, 17 checks) plus a real-database negative control.
- **`test-timetable-version-db.ts`:** the "publish vs delete" race was not a timing problem but a stale expectation: when the publish wins, the unconfirmed delete is refused with the code `CONFIRMATION_REQUIRED`, while the test expected `HTTP_409`, so it failed only on the runs where the publish happened to win. The expectation is corrected (the version must stay PUBLISHED) and both orders are now also forced deterministically, without sleeps or retries.
- `test-route-auth-sweep.ts`: `GET /health/ready` is listed as an intentionally public route.
- No service or application code changed in this phase.

## Phase 5D: owner password change and recovery, owner operations, audit immutability, readiness (migrations 20261209090000_add_owner_security_and_audit_actions, 20261210090000_make_platform_audit_events_append_only)
- **Owner password change:** `POST /api/platform/auth/change-password` (current password verified, owner password policy, new must differ, optimistic update) revokes **every** owner session including the current one; a fresh login is required. Rate limited (5 / 15 min per owner). `GET /me` now includes `mustChangePassword`.
- **Operator recovery and owner management (CLI only, no HTTP route, no public reset):** `npm run owner:manage -- list|deactivate|reactivate|revoke-sessions|recover`. `recover` needs an interactive terminal, generates a 24-character CSPRNG temporary password shown once (never stored, logged or audited), sets `mustChangePassword` and revokes sessions; such a session can only reach `/me`, change-password and logout (`403 PASSWORD_CHANGE_REQUIRED` elsewhere). Deactivating the last active owner is refused (row-locked, race-safe).
- **Owner audit events:** `OWNER_LOGIN_SUCCEEDED`, `OWNER_LOGIN_FAILED`, `OWNER_LOGOUT`, `OWNER_CREATED`, `OWNER_PASSWORD_CHANGED`, `OWNER_PASSWORD_RECOVERED`, `OWNER_DEACTIVATED`, `OWNER_REACTIVATED`, `OWNER_SESSIONS_REVOKED`; transactional with their change where one exists; metadata holds no secret or email. Failed-login events are best effort and bounded (5 per account and 200 in total per 15 minutes), written after the throttle has counted, never able to change the answer. The audit-log API filters by the new actions and by target type `OWNER` / `OWNER_LOGIN`.
- **Owner operation rate limits:** per-owner, PostgreSQL-backed, atomic, fail-closed (503), 429 + Retry-After, one namespace per operation (`owner-school-create` 10/h, `owner-school-state` 30/h, `owner-subscription-change` 60/h, `owner-admin-state` 30/h, `owner-admin-reset` 10/h, `owner-password-change` 5/15 min, `owner-read` 300/min). School login and owner login are not affected.
- **Audit immutability:** triggers reject UPDATE, DELETE and TRUNCATE on `platform_audit_events` (additive migration; does not stop the table owner or a superuser; rollback documented).
- **Readiness:** `GET /health/ready` (public, fixed body, `SELECT 1` with a 2 s timeout, cached, 503 when the database is unreachable or the process is draining). `GET /health` stays liveness; `GET /api/platform/health` unchanged. The solver is not part of readiness.
- **Configuration:** `.env.example` rewritten (one consistent public-registration statement, `NODE_ENV=production` required, no guessed `TRUST_PROXY`, pooled vs direct database URL); startup now fails safely on a missing or non-PostgreSQL `DATABASE_URL` and warns on an unset `NODE_ENV`, plain-http origins, an unset `TRUST_PROXY` and a remote database without TLS.
- **Tests:** new `test-owner-credentials.ts`, `test-owner-audit-events.ts`, `test-owner-rate-limits.ts`, `test-health-readiness.ts`, `test-audit-immutability.ts`, `test-deployment-config.ts`, `test-owner-security-migrations.ts`; `test-admin-bootstrap.ts` uses a non-empty canary password (with a control check); the analytics grace test no longer races the UTC midnight. Existing tests clear only the owner operation counters between steps (`test-fixtures/owner-limit-reset.ts`); no assertion was weakened. See `docs/owner-security-operations.md`.

## Phase 5B.1: every test script that can reach a database is guarded
- **Test safety:** all 56 test scripts that use a database (plus the runner kit and the crash-test worker) now start with `test-fixtures/require-disposable-db.js` (or, for the worker, the connection-free `require-disposable-url.js`); 12 scripts that load the app but need no database start with `require-no-database.js`; the 16 curl-based `test-*.sh` scripts source `test-fixtures/require-e2e-server.sh` and no longer default to port 4000. No test imports `dotenv`; the guards switch it off for the process and its children, even when `DOTENV_CONFIG_PATH` was set. The disposable-database guard is now fully synchronous (the identity proof runs on a worker thread while the guard waits), so no Prisma client, pool or statement can exist before it passes.
- New tests: `test-disposable-db-coverage.ts` (every script that can reach a database or `.env` is guarded; every guarded script refuses without `DATABASE_URL` and with a remote URL) and an extended `test-disposable-db-guard.ts` (no-database guard, guard-before-initialisation order, child inheritance, more hostile URLs). See `docs/test-database-safety.md`.
- `test-platform-owner-operations.ts`: the grace-days check compares two analytics reports taken back to back from the same fixtures (it no longer assumes exactly one school moves); mutation-checked.
- `test-admin-bootstrap.ts`: the "nothing printed contains the password" check no longer treats the disposable database's empty password as a string that every output contains.
- `e2e/dashboard/lib/guard.ts`: the identity query and verdict are exported (`IDENTITY_SQL`, `assertIdentityRow`) so the synchronous guard shares them; behaviour unchanged.

## Phase 5B: owner login brute-force protection, proxy trust, test safety
- **Owner login (H1):** a client address past its failure limit (10 per 15 minutes) is now refused `429` **before any password is verified**, even a correct one; before, the password was still verified and a correct one signed in while a wrong one got `429`. The per-account delay is now reserved atomically **before** verification (3 free attempts, then 1/2/4 s, 8 s at most), so parallel guesses can no longer all be verified at once. No lock-out (bounded delay, fixed window, a correct password always signs in), no account enumeration, and a rate-limit store failure fails closed (`503`) before verification. School login behaviour is unchanged. New `src/middleware/owner-login-throttle.ts`; the owner no longer uses `createLoginThrottle`.
- **Proxy trust (H2):** `TRUST_PROXY` now also refuses ranges wider than `/8` (IPv4) or `/7` (IPv6), IPv4-mapped ranges wider than a `/8` and the unspecified addresses, in addition to `true`, `*` and `/0`. The startup log states the effective setting and, outside development/test, warns when it is unset or a hop count. New `docs/rate-limiting-and-proxy-trust.md` (direct school traffic versus portal-proxied owner traffic, limits, and the deployment facts to verify before setting `TRUST_PROXY` in production). The real Vercel to Render path has **not** been verified.
- **Tests (M2, M3):** `test-login-timing.ts` and `test-error-handling.ts` use an ACTIVE school in their stub (access control still fails closed). The database-writing scripts `test-timetable-generation-reproducible.ts`, `test-timetable-generation-runner-crash.ts` (and its worker) and `test-no-double-send.ts` now refuse to run unless `DATABASE_URL` is the approved disposable local database (`test-fixtures/require-disposable-db.ts`, reusing `e2e/dashboard/lib/guard.ts`), and their cleanup of generation runs is limited to the test's own school. New tests: `test-owner-login-throttle.ts`, `test-proxy-trust.ts`, `test-disposable-db-guard.ts`.

## Platform owner operations (migration 20261208090000_add_platform_operations_audit_actions)
- New owner-only APIs: `PATCH /api/platform/schools/:id/suspend` and `/reactivate`; `GET|POST|PATCH /api/platform/schools/:id/subscription` and `POST .../subscription/extend`; `GET .../admins`, `GET .../admins/:adminId`, `PATCH .../admins/:adminId/deactivate|reactivate`, `POST .../admins/:adminId/reset-password`; `GET /api/platform/analytics`, `GET /api/platform/audit-events`, `GET /api/platform/health`. See `src/modules/platform-operations/README.md`.
- Suspension and administrator deactivation take effect on open sessions immediately; reactivation never overrides an expired, cancelled or suspended subscription or a school suspension; subscription changes never change the school account.
- A lost temporary password can now be replaced: `reset-password` issues a new one (shown once, hashed, all sessions revoked, `mustChangePassword`).
- **Security fix:** the school access rule now fails closed. A missing school record (undefined or null status) is refused `403 SCHOOL_NOT_FOUND`; before, it was allowed. Schools without a subscription row are unchanged (allowed).
- Migration (additive): seven new `PlatformAuditAction` values and two indexes on `platform_audit_events`. Apply before deploying; rollback notes are in the file.

## Owner-controlled school creation (migration 20261207090000_add_school_subscription_and_forced_password_change)
- `POST /api/platform/schools` (platform owner only): creates the school, its initial administrator, a subscription and audit events in one transaction, returning a one-time temporary password. `GET /api/platform/schools` and `GET /api/platform/schools/:id` list and show schools (search, paging, status and subscription filters).
- Schema (additive, no backfill): `schools.status`, `admins.isActive/mustChangePassword/passwordChangedAt`, tables `school_subscriptions` and `platform_audit_events`, enums `SchoolStatus`, `SubscriptionStatus`, `AuditActorType`, `PlatformAuditAction`.
- `POST /api/admin/change-password`: validates, hashes, clears the forced-change flag and signs out the administrator's other sessions. Until then the backend refuses every other school API with `403 PASSWORD_CHANGE_REQUIRED`.
- School access enforcement at login and on every request: a suspended school, or a subscription that is expired, cancelled, suspended or not yet started, is refused with a coded `403`. Schools without a subscription are unaffected.
- The public `POST /api/schools` is deprecated (`Deprecation: true`) and **fails closed**: with `PUBLIC_SCHOOL_REGISTRATION` unset it answers `410 Gone` everywhere except development/test; production serves it only with an explicit `PUBLIC_SCHOOL_REGISTRATION=enabled`. **Deployment note:** a production host that relied on the old open default (the school frontend's sign-up page) must set `enabled` until that page is removed. New: `SUBSCRIPTION_GRACE_DAYS`.

## Platform owner authentication (migration 20261206090000_add_platform_owner_auth)
- New, separate identity for the operator of the SaaS: tables `platform_owners` and `platform_owner_sessions` (additive; `Admin` and `Admin.schoolId` are unchanged), `POST /api/platform/auth/login`, `POST /api/platform/auth/logout`, `GET /api/platform/auth/me`.
- Own cookie (`__Host-owner_session` in production, `owner_session` in development; HttpOnly, Secure and SameSite=Strict in production, 8 hours), SHA-256-hashed session tokens, revocation on logout.
- Every route under `/api/platform/` is owner-authenticated by default; school sessions cannot reach it and owner sessions cannot reach school routes. State-changing requests need an `Origin` equal to the new `PLATFORM_ADMIN_URL`; CORS for these routes allows only that origin.
- Separate owner-login rate limit (10 failed attempts per address per 15 minutes, per-email progressive delay, fail closed). The login throttle now takes its counter namespaces as options (the school login is unchanged).
- Owners are created only by the operator command `npm run owner:create` (hidden password prompt); there is no registration endpoint.

## API documentation moved to /documentation
- Swagger UI is now at `/documentation` and the OpenAPI document at `/documentation/json` (it was `/docs`; the old paths are gone). Still off outside development and test unless `ENABLE_API_DOCS=true` (audit finding B-7): set it on Render to publish the documentation.
- The OpenAPI `servers` entry is now the relative `/`, so "Try it out" calls the host that serves the page and the session cookie from `POST /api/admin/login` is same-origin. Authentication is the `session_token` cookie (`cookieAuth`); there is no bearer token.
- `test-api-docs.ts` now also checks the served UI, the OpenAPI document, the important routes, the security scheme on every protected operation, and that no secret appears in the documentation.

## Automatic substitution review (migration 20261102090000_add_consecutive_period_policy)
- School policy for four consecutive periods: `GET/PUT /api/substitution-settings` (`ALLOW`, `PREFER_AVOID` default, `NEVER_ALLOW`); PREFER_AVOID now assigns a last resort automatically (it previously left the lesson OPEN); NEVER_ALLOW refuses automatic and manual assignment (`409 FOUR_CONSECUTIVE_NOT_ALLOWED`).
- Publishing a version now reconciles and allocates its cover requests after the commit (`data.substitution` in the publish response); a request replacing an admin's manual assignment is held for review, never auto-filled.
- Event feed: composite `(time, id)` cursor (`nextCursor`/`cursor`); the time-only `nextSince` could skip events written together.
- Allocator: augmenting-path repair (maximum lessons covered per period); 28-day fairness window is exactly 28 days; admin cancel reasons that collide with the system's are refused; changing an absence's teacher is a clear 400; 409s list the lessons needing attention; assigning the allocator's own teacher pins it as MANUAL.

## Automatic substitution (migration 20261101090000_add_automatic_substitution)
- `POST /api/teacher-absences` and `PATCH /api/teacher-absences/:id` now assign substitutes automatically (coordinated, deterministic, idempotent; see `src/modules/substitution/README.md`). The response keeps every existing field and adds `automaticAllocation`. Opt out per request with `autoAssign: false`.
- New: `POST /api/teacher-absences/:id/auto-assign`, `GET /api/teacher-absences/:id/substitution-summary`, `POST /api/substitutions/auto-assign`, `GET /api/substitution-events`.
- Cover requests gain `assignmentSource`, `temporaryUnqualified`, `attention`; history events gain `details`; new event actions `AUTO_ASSIGNED`, `AUTO_UNFILLED`, `AUTO_RELEASED`.
- Candidate ranking now follows: subject, grade eligibility, weekly workload, covers today, consecutive run, recent covers (fairness), name. This reorders some candidate lists compared with before (existing tests updated).
- An automatic assignment gives way when its substitute becomes absent/unavailable or its absence is cancelled/shrunk; manual assignments keep their old 409 behaviour.

# Changelog

All notable changes to the School Timetable Management System Backend will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added - Teacher workload capacity (migration 20261202090000_add_teacher_max_weekly_periods)
- New optional column `teachers.maxWeeklyPeriods` (1..32, CHECK constraint; NULL = the system default of 32). **Additive only**: no existing row changes and every existing teacher keeps the 32-period limit.
- New endpoints: `GET /api/teachers/:id/workload?academicYearId=`, `PATCH /api/teachers/:id/workload` (`{maxWeeklyPeriods: 1..32 | null}`), `GET /api/teacher-workloads?academicYearId=` (maximum, assigned, scheduled and available periods; totals).
- Feasibility and generation use each teacher's own maximum: allocation, capacity checks, locks, and the solver's per-teacher `weeklyCapacity` (the validators enforce it): no teacher is scheduled beyond it. Teachers without a configured maximum produce exactly the same solver input as before.
- Shared capacity is counted once per teacher (pooled check); new `breakdown.subjectCapacity` per subject (demand vs the union of eligible teachers' remaining capacity); a group error carries the subject-wide figures when the subject has several groups.
- Lowering a maximum below the workload already carried in a DRAFT/ACTIVE year (assignments or published lessons) is refused (409); raising one assigns nothing and never touches published timetables.

### Added - Stream-level teacher eligibility (migration 20261201090000_add_teacher_subject_streams)
- New table `teacher_subject_streams` (`teacherSubjectId`, `streamId`; unique together; cascade with the link and the stream). **Additive only**: `teacher_subject_grades` and every existing row are untouched, and a grade row still means the whole grade, every stream included.
- New endpoints: `GET|POST|PUT /api/teacher-subjects/:teacherSubjectId/streams`, `DELETE .../streams/:streamId`, and `GET .../eligibility` (gradeScope + whole grades + streams in one answer). `GET /api/teachers/:id/subjects` gains `streamEligibility` (additive).
- Rules enforced by the backend everywhere: manual assignments (POST/PATCH `/api/section-subject-teachers`), readiness, generation (automatic allocation and pinned assignments), publishing/validation, and the substitution ranking. A Commerce-only teacher is never given a Science section.
- A stream row is refused (409) where the grade is already covered (grade row or ALL_GRADES); adding a grade row removes that grade's now-redundant stream rows. Removing eligibility that assignments depend on is 409; deleting a stream that still has stream eligibility entries is refused. `gradeScope` narrowing and grade-row deletion take stream coverage into account.
- Feasibility: in a grade where stream eligibility is in use the demand is checked per stream (`breakdown.subjectGroups` rows gain `streamId`/`streamName`; `NO_ELIGIBLE_TEACHER` and `ASSIGNED_TEACHER_NOT_ELIGIBLE` name the stream, reason `NOT_ELIGIBLE_FOR_STREAM`). Data without stream eligibility is reported exactly as before.

### Changed - Simplified school schedule: no clock times (migration 20261117090000_add_schedule_break_after_period)
- The schedule is now **working days + teaching periods per day + exactly one break** (`breakAfterPeriod`, `1 … periodsPerDay − 1`). `POST/PATCH /api/schedule-configs` no longer accept `periods` or `timingEvents` (400, clear message); `periodsPerDay` is 2–12. Responses add `breakAfterPeriod`, `weeklyTeachingCapacity`, `legacy`, and keep `periods` / `timingEvents` / `timeline` with `null` / empty times.
- Timetable generation, feasibility, staleness, publish checks and substitution period indexing read period numbers and the break position through one helper (`effectiveSchedule`); the break is not a teaching period. No scheduling code reads a clock time.
- New generation runs store no clock times (`periodTimes = []`); the version view reports `periodTimes.source: "NONE"` (new value) with null times. Versions generated before keep their stored snapshot / no snapshot unchanged and stay readable (published, archived, cloned).
- Migration (additive, local only, NOT applied to Neon): nullable `schedule_configs.breakAfterPeriod` + CHECK; backfilled only for configurations with exactly one timing event after a teaching period. Ambiguous legacy configurations stay `legacy: true` and keep working until saved with the simplified form. Legacy period / timing-event rows and stored snapshots are never deleted or rewritten.
- Breaking for clients: the old create/update body. `test-schedule-config-api.sh` was rewritten for the new model; new `test-schedule-simplified-api.ts`.

### Changed - Deleting a PUBLISHED or ARCHIVED timetable version (explicit, confirmed, history-safe)
- `DELETE /api/timetable-versions/:id`: drafts are deleted as before. A published or archived version is deleted only when the body confirms it (`confirmVersionNumber`, `expectedStatus`, `expectedRevision`), the academic year is DRAFT or ACTIVE, and no substitution cover request was made from it. Without the body: 409 `CONFIRMATION_REQUIRED` (the previous 409 for published/archived, now with instructions).
- Nothing is published in its place: the year simply has no published timetable until one is published. Other versions are untouched; only the `clonedFromId` of drafts cloned from it is cleared (existing SET NULL). Response lists what was removed.
- Cover requests (and their events) are never cascade-deleted: 409 `VERSION_HAS_HISTORY` with counts by status. Migration `20261026090000_protect_cover_requests_from_version_delete` (local only; deferred NO ACTION on `cover_requests.timetableVersionId`) is the database backstop.

### Added - Safe deletion of unused records (grades, sections, streams, subjects, teachers, academic years, schedule configurations)
- `DELETE /api/grades|sections|streams|subjects|teachers|academic-years|schedule-configs/:id`. Each refuses with 409 (`errors.blockedBy`) while anything depends on the record; year-scoped structure needs a DRAFT year; teachers with history are deactivated instead (existing `PATCH isActive`). See `src/modules/record-deletion/README.md`.
- Migration `20261025090000_protect_history_from_cascade` (additive; applied locally only): lessons, cover requests, absences and unavailability are no longer cascade-deleted when their section/subject/teacher is deleted (deferred `NO ACTION`); whole-school and version cascades are unchanged.
- A foreign-key conflict caused by a concurrent delete is now 409, not 500.

### Added - Curriculum (grade / stream / subject relationships)
- Migration `20261024090000_add_curriculum_scope` (additive; applied locally only): `subject_requirements.isOptional`, `subject_requirements.sectionScope`, table `subject_requirement_sections` and a trigger that keeps a selected section inside the requirement's grade and stream. Defaults keep every existing row meaning exactly what it meant.
- New `/api/curriculum` (overview + issues), `PUT /api/curriculum/grades/:gradeId` (replace one grade/stream's curriculum atomically, with `dryRun`), `POST /api/curriculum/copy`. See `src/modules/curriculum/README.md`.
- `subject-requirements` accept and return `isOptional`, `sectionScope`, `sectionIds`. One shared rule (`requirementAppliesToSection`) is used by readiness, generation and the assignment guard.
- No solver, contract, teacher-eligibility, availability or substitution change. Curriculum edits make existing drafts stale through the existing configuration comparison; published timetables are untouched.
- Frontend: new Curriculum page (Setup group), with a review step before saving.

### Changed - Substitutes no longer need a subject link or grade eligibility (school policy)
- A substitution is a temporary, date-specific cover. Every active, free teacher of the school is a candidate; **`NOT_QUALIFIED` and `NOT_ELIGIBLE_FOR_GRADE` are removed** (they were the earlier policy).
- Tiers: SAME_SUBJECT (a teacher-subject link of either type, or lessons of that subject in the published timetable; no four in a row), OTHER_AVAILABLE (any other free teacher; was
  OTHER_ELIGIBLE), LAST_RESORT (four or more consecutive periods; offered only when nothing else is). The candidate field `qualification` is replaced by `subjectBasis`; `selection.counts.OTHER_ELIGIBLE`
  and `selection.otherEligibleAvailable` become `OTHER_AVAILABLE` / `otherAvailable`.
- Assigning a substitute never creates or changes a teacher-subject link, a grade eligibility row or a section assignment. The "nobody can cover" message now lists only availability reasons.

### Fixed - Substitution: the "nobody can cover" explanation
- The candidates `message` and the `excluded[].message` text now read correctly ("8 teachers are not qualified for Hindi (no link to it)", not "8 the teacher is not qualified for this subject"),
  name the subject, and say what to configure when the cause is a missing subject link or missing grade eligibility (there is no override). Selection logic is unchanged and verified:
  SECONDARY teachers are tier 2, and last-resort candidates are never excluded (`test-substitution-fallback-api.ts`).

### Fixed - Substitution: concurrent assignments of one teacher to adjacent periods
- Assignments of the SAME replacement on the SAME date are now decided one at a time (advisory lock after the cover-request row lock). Before, two simultaneous assignments to adjacent periods
  could each see "fewer than four consecutive periods" and both commit, bypassing the last-resort confirmation. Regression test: `test-substitution-priority-api.ts` section 10 (forced interleaving).
### Changed - test only
- `test-timetable-version-clone-concurrency.ts` K8: the persist worker now reacts to freed draft slots instead of polling every ~400 ms (it was starved by the clone workers, so "a persist committed"
  depended on luck). All assertions are unchanged.

### Changed - Substitute candidates are prioritized in three tiers
- `GET /api/substitutions/:id/candidates`: valid replacements are ranked and labelled SAME_SUBJECT (PRIMARY link, no four in a row), OTHER_ELIGIBLE, LAST_RESORT (four or more consecutive
  teaching periods; offered only when nothing else is). Consecutive periods follow the schedule's period order and breaks and count lessons plus covers already assigned that day.
  `candidates` stays a flat list (now ordered, with extra fields) and a new `selection` object is added.
- `PUT /api/substitutions/:id/assignment` accepts `confirmFourConsecutive`; without it a teacher who would end with four or more in a row is `409 FOUR_CONSECUTIVE_CONFIRMATION_REQUIRED`
  (recomputed on the server under the locks). Confirmed last-resort assignments are noted in the history. No schema change.

### Added - Substitution workflow (teacher absence, cover requests, replacements)
- 14 routes under `/api`: `teacher-absences` (create, list, get, patch, cancel), `teacher-unavailability` (create, list, remove), `substitutions` (list, get with history, candidates,
  assign/reassign, unassign, cancel). Lessons come only from the school's PUBLISHED timetable version; eligibility reuses subject links, `gradeScope` and eligibility rows.
- Migration `20261023090000_add_substitutions` (additive: `teacher_absences`, `teacher_unavailabilities`, `cover_requests`, `cover_events`, with CHECKs and partial unique indexes).
- Publishing a newer version makes upcoming requests OBSOLETE (history kept) and creates new ones; publishing itself and the solver contract are unchanged. See `src/modules/substitution/README.md`.

### Changed - Explicit teacher assignments are optional for generation
- A section subject with no section-subject-teacher assignment no longer blocks readiness or generation: a teacher is chosen automatically
  among active, qualified and eligible teachers (`gradeScope` / eligibility rows; no eligibility by omission), within the weekly capacity.
  Explicit assignments remain hard constraints and stay validated; invalid ones remain blockers.
- Feasibility: `MISSING_TEACHER_ASSIGNMENT` is no longer emitted; new warning `TEACHER_AUTO_ASSIGNED`, new error `TEACHER_ALLOCATION_FAILED`.
  Generation issues: `MISSING_ASSIGNMENT` replaced by `NO_ELIGIBLE_TEACHER` and `TEACHER_ALLOCATION_FAILED`. Solver contract unchanged.
- Automatic assignments have synthetic ids (`auto:<sectionId>:<requirementId>`) and are not stored as assignments; locks work on them.
### Added
- `DELETE /api/teacher-subjects/:id`: removes one teacher-subject link; 409 while DRAFT/ACTIVE-year assignments or published lessons depend on it.

### Added - Bulk creation (atomic)
- `POST /api/subjects/bulk` `{ subjects: [{ name, code }] }` (1-100): all-or-nothing, single INSERT; in-request duplicate codes 400, existing codes 409, both keyed by row.
- `POST /api/teachers/bulk` `{ teachers: [{ name, employeeCode?, isActive? }] }` (1-100) with a REQUIRED `Idempotency-Key` header: teachers and the
  idempotency record commit in one transaction. Same key + same body replays the stored result (200, `replayed: true`); same key + different body is 409.
  Migration `20261022090000_add_teacher_bulk_requests` (additive: table `teacher_bulk_requests`).
- `POST /api/grades/bulk` `{ academicYearId, grades: [{ name, displayOrder, streams?: [{ name, code }], sections?: [{ name, code, streamCode? }] }] }`:
  nested grade -> streams -> sections for a DRAFT year of the caller's school, one transaction. Limits: 20 grades, 10 streams/grade, 30 sections/grade, 200 sections/request.
- Existing single-record endpoints are unchanged.

### Added - Teacher grade scope (`teacher_subjects.gradeScope`)
- New enum `GradeScope` (`SELECTED_GRADES` default, `ALL_GRADES`) and column `teacher_subjects.gradeScope`
  (migration `20261021090000_add_teacher_subject_grade_scope`, additive; existing links stay `SELECTED_GRADES`).
- `POST /api/teachers/{teacherId}/subjects` accepts optional `gradeScope`; `PATCH /api/teacher-subjects/{id}` accepts
  `type` and/or `gradeScope`; responses include `gradeScope`. No new routes.
- `ALL_GRADES` links are eligible for every grade in assignment validation, the feasibility report and generation
  (preflight and normalizer). Subject qualification and `SELECTED_GRADES` eligibility are unchanged.
- Narrowing `ALL_GRADES` to `SELECTED_GRADES` returns 409 while DRAFT-year assignments depend on it.

---

## [0.1.0] - 2026-09-28

### Added - MODULE 1: SCHOOL

#### Core Infrastructure
- Initial project setup with TypeScript, Fastify, and Prisma 7.x
- Modular monolith architecture with clean separation of concerns
- Centralized error handling system (`utils/errors.ts`)
- Common API response types (`types/api.ts`)
- Prisma client configuration with PostgreSQL adapter (`config/database.ts`)
- Environment variable management with dotenv
- Health check endpoint (`GET /health`)
- CORS configuration with @fastify/cors
- Cookie support with @fastify/cookie
- Graceful shutdown handling

#### School Module
- **POST /api/schools** - Create a new school
  - Validates name (1-200 chars)
  - Validates code (uppercase, numbers, hyphens, underscores, unique)
  - Validates school type (PRIMARY, SECONDARY, CUSTOM)
  - Returns 201 on success
  - Returns 400 on validation error
  - Returns 409 on duplicate code
  
- **GET /api/schools/:id** - Get school by ID
  - Validates UUID format
  - Returns 200 with school data
  - Returns 400 on invalid UUID
  - Returns 404 if not found

#### Developer Experience
- `npm run dev` - Development server with hot reload
- `npm run build` - Production build
- `npm start` - Run production build
- `npm run prisma:generate` - Generate Prisma client
- `npm run prisma:migrate` - Run migrations
- `npm run prisma:studio` - Open Prisma Studio

#### Documentation
- `README.md` - Project overview and setup guide
- `DEVELOPMENT.md` - Development roadmap with all modules planned
- `ARCHITECTURE.md` - System architecture diagrams and patterns
- `CHANGELOG.md` - This file
- `src/modules/school/README.md` - School API documentation
- `.env.example` - Environment variable template
- `test-school-api.sh` - Automated API test script

#### Configuration
- `.gitignore` - Git ignore rules for Node.js, TypeScript, and Prisma
- `tsconfig.json` - TypeScript configuration with strict mode
- `package.json` - NPM scripts and dependencies
- `.env` - Environment variables (not in git)

### Changed
- Updated Prisma schema to use Prisma 7.x configuration pattern
  - Moved datasource URL from `schema.prisma` to `prisma.config.ts`
- Configured TypeScript with `rootDir` and `outDir` for proper builds
- Added comprehensive npm scripts for development workflow

### Technical Details
- Node.js: 24.x
- TypeScript: 6.x
- Fastify: 5.12.5
- Prisma: 7.10.0
- Zod: 4.6.5
- PostgreSQL: Neon Serverless

### Database Schema
All models defined but only School module implemented:
- School ✅
- Admin ⏳
- AcademicYear ⏳
- Grade ⏳
- Stream ⏳
- Section ⏳
- Subject ⏳
- Teacher ⏳
- TeacherSubject ⏳
- SubjectRequirement ⏳
- SectionSubjectTeacher ⏳
- ScheduleConfig ⏳

### Testing
- All test cases passing
- Manual testing with curl
- Automated test script created
- TypeScript compilation: 0 errors

### Known Issues
None

---

## [Unreleased]

### Added - MODULE 2: ADMIN (Authentication)
- POST /api/admin/register, POST /api/admin/login, POST /api/admin/logout, GET /api/admin/me
- PBKDF2-SHA512 password hashing, 7-day sessions stored as SHA-256 hashes, HTTP-only `session_token` cookie
- `authMiddleware` (session cookie -> `request.admin`) and in-memory per-IP rate limiters

### Added - MODULE 3: ACADEMIC YEAR
- POST /api/academic-years, GET /api/academic-years, GET /api/academic-years/:id, PATCH /api/academic-years/:id
- Status workflow DRAFT -> ACTIVE -> COMPLETED, changed through PATCH
- School derived from the session

### Added - MODULE 4: GRADE
- POST /api/grades, GET /api/grades (optional `?academicYearId=`), GET /api/grades/:id, PATCH /api/grades/:id
- Writes only while the academic year is DRAFT

### Added - MODULE 5: STREAM + SECTION
- POST /api/streams, GET /api/grades/:gradeId/streams, GET /api/streams/:id, PATCH /api/streams/:id
- POST /api/sections, GET /api/grades/:gradeId/sections, GET /api/sections/:id, PATCH /api/sections/:id
- A grade's sections are either all streamed or all non-streamed (enforced under concurrency by a row lock)
- Writes only while the academic year is DRAFT

### Added - MODULE 6: SUBJECT + TEACHER CONFIGURATION
- POST /api/subjects, GET /api/subjects, GET /api/subjects/:id, PATCH /api/subjects/:id
- POST /api/teachers, GET /api/teachers (optional `?isActive=`), GET /api/teachers/:id, PATCH /api/teachers/:id
- POST /api/teachers/:teacherId/subjects, GET /api/teachers/:teacherId/subjects, PATCH /api/teacher-subjects/:id
- POST /api/teacher-subjects/:teacherSubjectId/grades, GET /api/teacher-subjects/:teacherSubjectId/grades,
  DELETE /api/teacher-subjects/:teacherSubjectId/grades/:gradeId
- Subject codes and teacher employee codes are normalised to uppercase; grade eligibility writes only while
  the academic year is DRAFT; no new subjects can be added to an inactive teacher

---

### Added - MODULE 7: SUBJECT REQUIREMENTS
- POST /api/subject-requirements, GET /api/subject-requirements (optional `?academicYearId=`, `?gradeId=`, `?streamId=`),
  GET /api/subject-requirements/:id, PATCH /api/subject-requirements/:id (periodsPerWeek only),
  DELETE /api/subject-requirements/:id
- `periodsPerWeek` is a strict integer 1-40 (strings, booleans, arrays and decimals are rejected); these routes use a
  non-coercing validator, other modules are unchanged
- Streamed grade (by sections, else by streams) requires `streamId`; non-streamed grade must omit it
- Writes only while the academic year is DRAFT; delete refused with 409 if teacher assignments reference the requirement
- Migration `20261002220017_add_subject_requirement_constraints`: partial unique index
  `(gradeId, subjectId) WHERE streamId IS NULL` and `CHECK ("periodsPerWeek" > 0)`
- `getGradeMixingMode` in the section service is now exported (no behaviour change)

---

### Added - MODULE 8: SECTION SUBJECT TEACHER ASSIGNMENT
- POST /api/section-subject-teachers, GET /api/section-subject-teachers (optional `?academicYearId=`, `?gradeId=`,
  `?sectionId=`, `?subjectId=`, `?teacherId=`), GET /api/section-subject-teachers/:id,
  PATCH /api/section-subject-teachers/:id (teacherId only), DELETE /api/section-subject-teachers/:id
- One teacher per (section, subject requirement); a teacher may take many sections; no day, period or workload data
- Requirement must match the section's grade and exact stream; teacher must be active, linked to the subject and
  eligible for the section's grade (400 otherwise); PATCH always re-validates; writes only while the year is DRAFT
- A teacher deactivated after assignment keeps the assignment (`teacher.isActive = false` in responses)
- Creation locks the teacher and eligibility rows (`FOR SHARE`) so it serializes against deactivation and eligibility deletion
- Changed (Module 6): `DELETE /api/teacher-subjects/:id/grades/:gradeId` now returns 409 while an assignment for that
  teacher, subject and grade exists (lock-then-count)
- No schema change and no migration (existing unique `(sectionId, subjectRequirementId)` is correct)

---

### Added - MODULE 9: SCHEDULE CONFIGURATION
- POST /api/schedule-configs, GET /api/schedule-configs (optional `?academicYearId=`), GET /api/schedule-configs/:id,
  PATCH /api/schedule-configs/:id (replaces the supplied sections). No DELETE endpoint.
- One configuration per academic year: working days, `periodsPerDay` (1-12), period start/end times and timing events
  (BREAK, LUNCH, ASSEMBLY, OTHER) anchored to the gap after a period. Timing events never count as teaching periods.
- Times are stored as integer minutes since midnight and exposed as `HH:mm`; responses include a computed read-only `timeline`
- The complete merged grid is validated (sequential periods, no overlaps, events fit their gaps) before anything is saved
- Writes only while the academic year is DRAFT (re-checked inside the transaction under a lock); strict non-coercing validation
- Migration `20261003070914_schedule_grid_minutes_and_timing_events` (with an abort-if-not-empty safety guard): period times become
  `startMinute`/`endMinute`, `schedule_days.isWorkingDay`/`displayOrder` removed (a row is a working day), new
  `schedule_timing_events` table, CHECK constraints
- The future scheduler consumes only `workingDays` + `periods` (`toSolverTimeGrid`)

---

### Added - MODULE 10: TIMETABLE FEASIBILITY (pre-generation validation)
- GET /api/timetable-feasibility?academicYearId= - read-only, stateless readiness report; nothing is persisted and there is no
  migration. Allowed for DRAFT, ACTIVE and COMPLETED years; the school comes from the session.
- Status `READY` / `NOT_READY`: READY means all deterministic preconditions pass, it does not guarantee a timetable exists;
  `notChecked` lists what is left to the solver
- Demand is expanded per section: a requirement defined once per grade/stream applies independently to every matching section
- Errors: schedule missing/invalid, no sections/requirements, section capacity, missing/invalid/inactive/ineligible teacher
  assignments, teacher capacity `min(32, weekly slots)`, no or insufficient eligible teachers (per group and a pooled max-flow
  relaxation). Warnings: sections without requirements, requirements without sections, mixed grade mode, full capacity,
  non-DRAFT year
- Always includes a breakdown (sections, teachers, subject groups); results are sorted and deterministic
- Consistent snapshot read (one REPEATABLE READ transaction); loader -> pure analyzer -> report
- Permanent pure-analyzer tests: `test-timetable-feasibility-analyzer.ts`

---

### Planned - MODULE 12: TIMETABLE GENERATION

#### Features
- Generate timetable using scheduler
- Feasibility validation
- Store generated timetable
- Lock/unlock periods
- Publish timetable (immutable)
- Multiple views (section, teacher)

#### Endpoints
- POST /api/academic-years/:academicYearId/timetables/generate
- GET /api/timetables/:id
- GET /api/timetables/:id/sections/:sectionId
- GET /api/timetables/:id/teachers/:teacherId
- POST /api/timetables/:id/publish
- POST /api/timetables/:id/lock-period

---

## Version History

- **0.1.0** (2026-09-28) - Initial release with School module
- **0.0.0** (2026-09-28) - Project initialization

---

## Contribution Guidelines

When adding entries to this changelog:

1. Add new entries under `[Unreleased]` section
2. Use semantic versioning for releases
3. Group changes by type: Added, Changed, Deprecated, Removed, Fixed, Security
4. Include module name in headers
5. List all API endpoints added
6. Note breaking changes clearly
7. Reference issue/PR numbers if applicable

---

## Links

- **Repository**: (Add when available)
- **Documentation**: See README.md
- **Issue Tracker**: (Add when available)

---

**Maintained by**: School Timetable Management System Team  
**Started**: September 28, 2026
