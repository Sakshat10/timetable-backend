# Deployment architecture, proxy verification and runtime readiness (Phase 5E)

Audience: the operator who will deploy the backend (Render), the Platform Owner portal and the school frontend (Vercel).

**Nothing in this document has been deployed, migrated or verified against real infrastructure.** No Render, Vercel or Neon account, dashboard or database was accessed. Every statement is classified:

| Tag | Meaning |
|---|---|
| **VERIFIED** | Established from this repository's code, or by a local run (the source is named). |
| **UNVERIFIED** | Depends on external infrastructure behaviour that could not be observed. Public documentation is cited where it exists, and it is *not* evidence about this deployment. |
| **BLOCKER** | Must be resolved (or explicitly accepted) before a production release. |
| **RECOMMENDATION** | Advice; the repository works without it. |

Evidence sources: **repo** = backend source and docs; **portal** = `timetable-admin` read-only; **school-fe** = `timetable-frontend` read-only; **local** = commands run on this machine, only against loopback or a scratch copy; **public docs** = vendor documentation found by web search, not tied to this account.

---

## 1. Architecture and request flow

```
 School user (browser) ──https──▶ Vercel: school frontend (Next.js)
                                    │  rewrites() /api/:path*  ──────────────────────────┐   [school-fe next.config.ts]
                                    │  (BACKEND_URL is read at BUILD time)               │
 Platform owner (browser) ─https─▶ Vercel: portal (Next.js)                              │
                                    │  Route Handler /api/platform/[...path]             │
                                    │  rebuilds headers, forwards ONLY /api/platform/*   │   [portal handler.ts]
                                    ▼                                                    ▼
                         ┌──────────────────────────────  Render public URL (TLS, load balancer)  ──────────────┐
 Anyone on the internet ─▶ │  GET /health  (liveness)   GET /health/ready (readiness)   /api/*  /api/platform/*   │  ◀── Render health checker
 (direct, no portal)       └───────────────────────────────────────┬────────────────────────────────────────────┘
                                                                    ▼
                                         backend: Fastify, node dist/server.js, 0.0.0.0:$PORT
                                           ├─ pooled DATABASE_URL ─▶ PostgreSQL (Neon pooler)       migrations use a DIRECT url
                                           └─ child_process.spawn ─▶ solver/.venv/bin/python solver/main.py (same host, stdin/stdout)
```

### 1.1 What the portal does (all **VERIFIED**, portal source + `docs/owner-auth-proxy.md`)

| Question | Answer |
|---|---|
| How does the portal call the backend? | The browser never talks to the backend. It calls the portal's own `/api/platform/*`; a Route Handler forwards to `PLATFORM_API_URL/api/platform/*` with `fetch` (15 s deadline, redirects not followed, 64 KiB body limit, JSON only). |
| Headers forwarded upstream | Rebuilt from scratch: `Accept`, `User-Agent: timetable-admin-proxy`, `Content-Type: application/json` (only with a body), **only** the owner cookie, `Origin` (state-changing methods only), `X-Forwarded-For` (only if configured). Nothing else is copied. |
| Client IP forwarding | **Off by default.** Only when `PLATFORM_CLIENT_IP_HEADER` names a header the platform overwrites; the value must parse as one valid IP and is sent as a single-entry `X-Forwarded-For`. |
| Browser-controlled forwarding headers | Never copied (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`, ...). |
| Origin validation (portal) | State-changing requests need an `Origin` equal to `PLATFORM_ADMIN_URL`; `Sec-Fetch-Site`, when present, must be `same-origin`. The *configured* origin (never the browser's header) is then sent to the backend. |
| Cookies | Only `__Host-owner_session` (production) / `owner_session` (development, test) crosses in either direction; `Set-Cookie` lines for any other cookie are dropped. |
| Reachable paths | Only `/api/platform/<slug segments>`. `/health`, `/health/ready` and `/api/*` school routes are **not** reachable through the portal. |

### 1.2 What the backend enforces by itself (**VERIFIED**, repo: `src/app.ts`, `platform-owner-auth.middleware.ts`)

- `/api/platform/*`: CORS answers only `PLATFORM_ADMIN_URL`; state-changing requests (including login) must carry `Origin == PLATFORM_ADMIN_URL`; then a valid owner session cookie. Unset `PLATFORM_ADMIN_URL` in production = owner login and owner mutations refused.
- School API: default-deny session check; CORS answers only `FRONTEND_URL`.
- **There is no `Origin` check on school state-changing requests.** CSRF protection relies on the `SameSite=Strict` session cookie (production), JSON-only bodies and CORS. **RECOMMENDATION:** enforce `Origin == FRONTEND_URL` on school mutations as defence in depth (the Vercel rewrite forwards the browser's `Origin`).

### 1.3 School frontend path (**VERIFIED**, school-fe)

The browser calls `/api/*` on the school frontend origin; `next.config.ts` rewrites it to `BACKEND_URL/api/*` (evaluated at **build** time: changing the backend URL needs a rebuild). The session cookie is therefore first-party. The same rewrite also forwards `/api/platform/*` from the school origin; the backend rejects it (no owner cookie on that host, wrong `Origin`), so this is harmless but unnecessary. **RECOMMENDATION (school-fe, not changed):** exclude `/api/platform/*` from the rewrite.

### 1.4 Hops that cannot be verified from the repository

| Hop | Status |
|---|---|
| Whether the frontends run on Vercel and the backend on Render | **UNVERIFIED** (stated in earlier phases; no deployment file in any repo) |
| What `X-Forwarded-For` the backend receives from a Vercel rewrite / a Vercel function `fetch` | **UNVERIFIED**. Public docs say Vercel overwrites the incoming `X-Forwarded-For` and, for rewrites to an external origin, forwards the visitor IP in `x-forwarded-for` and `x-real-ip`. |
| What Render's load balancer does to `X-Forwarded-For` | **UNVERIFIED**. A Render community report says it **appends** and does not strip a client-supplied value (so the leftmost entry is client-controlled). Not official documentation. |
| The socket peer address the backend sees on Render, and whether it is stable | **UNVERIFIED** |
| Whether the Render public URL (or a second hostname) can be reached without going through Vercel | **UNVERIFIED**; nothing in the repository prevents it (no shared secret, no allow-list). |
| Vercel's outbound addresses | **UNVERIFIED**; the portal doc itself records that serverless egress addresses are not stable enough to trust. |

**The topology is UNVERIFIED.** The only measurements in the repositories are the school-frontend team's local emulation (2026-11-23, against an older backend commit, self-hosted Next.js behind an emulated nginx): Next.js's rewrite forwards a client's own `X-Forwarded-For` unchanged. Their report states that "go-live is blocked until the real staging chain passes" and that test (T5.7) was **not run**.

---

## 2. Proxy and `TRUST_PROXY` security assessment

### 2.1 Code review (**VERIFIED**: `src/config/security.ts`, `src/app.ts`, `test-proxy-trust.ts` 33/0, `test-owner-login-throttle.ts` 45/0)

- `TRUST_PROXY` is parsed once at startup. Accepted: unset/empty/`false`/`0`/`off`/`no` (trust nobody); a whole number 1-10 (hop count); a comma list of IPs, CIDRs and the keywords `loopback`, `linklocal`, `uniquelocal`. Refused (the server will not start, the value is never echoed): `true`, `*`, any `/0`, IPv4 ranges wider than `/8`, IPv6 wider than `/7`, wider IPv4-mapped ranges, `0.0.0.0` / `::`, counts outside 1-10, malformed values.
- It is handed to Fastify's `trustProxy` (proxy-addr semantics). Explicit list: `X-Forwarded-For` is honoured only if the **socket peer** is in the list; the client is the first entry from the right that is not trusted. Hop count *n*: the socket peer and the *n-1* rightmost entries are trusted.
- Only `X-Forwarded-For` is ever read; headers are never trusted because of their name. IPv4-mapped IPv6 is folded to IPv4 and IPv6 clients are limited as a /64.
- Unset: `request.ip` is the socket peer and every forwarding header is ignored. The startup log states the posture and warns outside development/test when it is unset or a hop count.
- **Topology change:** a hop count is silently wrong if a hop is added or removed (a CDN, a new proxy, Render adding a layer): too low collapses clients into the proxy's bucket, too high lets a client choose its address. An explicit address list does not have this failure, but needs stable proxy addresses. **Documented limit (and tested):** with a hop count, a caller who reaches the backend *without* crossing the trusted hops is itself the trusted peer and can write the header.
- A wide explicit range (up to `10.0.0.0/8`) is accepted: trust only ranges you control.

### 2.2 Security implications by traffic type

| Traffic | `TRUST_PROXY` unset (current default) | Hop count | Explicit addresses |
|---|---|---|---|
| **Portal → backend** (owner login and operations) | Backend sees the platform's address for every owner login. The owner-login gate (10 failures / 15 min) becomes one shared bucket for every owner sign-in. **Once 10 failures have been counted, every owner login (even with the correct password) is refused 429 until the 15-minute window ends**, so anyone who can send 10 wrong passwords through the portal can lock the owner out for up to 15 minutes (a denial of service, not a break-in; documented limit in `owner-login-throttle.ts`). The per-account delay (≤ 8 s) still applies. Owner operation limits (Phase 5D) are per owner and unaffected. | Only safe if the portal's requests always cross exactly *n* hops **and** nobody can reach the backend another way. | Vercel egress is not stable: no list can be written. |
| **School frontend → backend** | School login: 20 failures / 15 min per address becomes one shared bucket; by design a correct password still signs in. `POST /admin/register` is limited per school (10/h) plus a global ceiling (60/min), never per address, so it is not affected (since 2026-12-11, review V-1); `POST /schools` (3 / 24 h) are shared by **everyone** (public registration is closed in production). The per-school ceiling (600/min) is keyed by school, unaffected. | Same condition as above. | Same problem. |
| **Direct backend traffic** (anyone who finds the Render URL) | With unset: a direct caller's socket peer is also the load balancer, so it shares the same global bucket (no address spoofing is possible, no per-attacker limiting either). | **Unsafe**: a direct caller supplies `X-Forwarded-For: <anything>`; Render appends its real address; with *n* = 2 the client becomes the attacker-chosen leftmost entry, defeating every per-address limit (documented in the portal doc and tested locally in 5B). | Safe against spoofing, but only if the peer list is exact. |
| **Health checks** | `/health` and `/health/ready` are not rate limited and read no client address; unaffected by this setting. | unaffected | unaffected |

Hypothesis **H1 (UNVERIFIED, not a recommendation):** if Render appends and Vercel sends exactly one visitor entry, both frontends would arrive as `visitor, vercelEgress` behind one Render peer, which would correspond to a hop count of 2. It would still be unsafe because of the direct-access row. Do not set it.

### 2.3 Recommendation

- **Keep `TRUST_PROXY` unset in production.** This is safe (fails toward one shared bucket), has the operational consequences above, and loses no authentication guarantee: no password is accepted that would not otherwise be. **Cost to accept explicitly:** with the shared bucket, 10 failed owner logins from anyone block all owner sign-ins for up to 15 minutes (the window expires on its own; the counters live in PostgreSQL, so a restart does not clear them).
- **BLOCKER (to ever set a value):** the evidence below must exist first.
- **RECOMMENDATION (long-term, needs code on both sides):** an *authenticated hop*: the Vercel layer adds a secret header, and the backend honours the forwarded address only when that secret matches (constant-time compare). The portal can add a header easily (it builds its request); the school frontend's rewrite cannot add request headers and would need a Route Handler or middleware. Alternative: make the Render service unreachable except from Vercel (Render's network-access options for web services are **UNVERIFIED**).

### 2.4 Exact evidence needed to finalize

1. On staging with the production topology and `TRUST_PROXY` **unset**, the `remoteAddress` the backend logs (`LOG_LEVEL=info`) for a request sent (a) through the school frontend, (b) through the portal, (c) directly to the Render URL; whether it is the same, and whether Render publishes it as a stable range.
2. The `X-Forwarded-For` the backend would receive in each of (a)-(c) when the client sends `X-Forwarded-For: 203.0.113.9` itself (append / overwrite / strip, and how many entries).
3. Whether the Render public hostname (or any other hostname) can be reached by someone who does not go through Vercel, and whether it can be disabled or restricted.
4. Whether any CDN or WAF sits in front of Render or of Vercel.
5. Then the existing procedure, `docs/rate-limiting-and-proxy-trust.md` section 4, step 7: 11 failed owner logins from one real address with varying spoofed headers, then a correct one; then the first attempt from a second real address must be `401`, not `429`.
6. Portal side: which header the platform overwrites (`PLATFORM_CLIENT_IP_HEADER`); do not set it until item 2 is known.

**Contradictory advice found (resolve with the evidence above):** the school frontend's `PHASE-1-AUTH-PROXY-RESULTS.md` says `TRUST_PROXY=1` for *its* emulated nginx topology; the portal doc says never use a hop count while the backend is directly reachable; this repository says do not guess. Only the last is consistent with the unverified topology.

---

## 3. Render runtime and build readiness

| Item | Finding | Status |
|---|---|---|
| Package manager / lockfile | npm, `package-lock.json` committed | VERIFIED |
| Node version | No `engines`, `.nvmrc` or `.node-version`. Developed on Node v24.15.0 with `@types/node` 26. Render's default Node version depends on when the service was created (public docs). | **RECOMMENDATION:** pin `NODE_VERSION` on the service and add `"engines": {"node": ">=24 <25"}` |
| Build | `tsc` (`npm run build`) after `prisma generate`. Clean-copy run: `npm ci` (235 packages) → `prisma generate` → `tsc` produced `dist/` (4.7 MB) including `dist/cli/*.js`. | VERIFIED (local) |
| `prisma generate` is required before `tsc` | Without the generated client `tsc` reports 479 errors; with it, 0. | VERIFIED (local) |
| `prisma generate` needs `DATABASE_URL` *defined* (no connection) | `prisma.config.ts` reads it; a syntactically valid placeholder suffices. Render's build environment includes the service's variables, so this normally holds. `postinstall` (`prisma skills sync \|\| exit 0`) prints a config error without it and is swallowed. | VERIFIED (local) / **RECOMMENDATION:** remove that `postinstall` from production builds |
| devDependencies at build | `tsc` and `prisma` are needed. With `NODE_ENV=production npm ci` they are **still installed** (as peer dependencies of `@prisma/client`, lockfile `devOptional`), but `tsx` is not. That is an accident of the dependency graph. | VERIFIED (local) / **RECOMMENDATION:** `npm ci --include=dev` in the build command |
| Start | `node dist/server.js` (`npm start`). Started from a pruned install (`npm prune --omit=dev`) with a placeholder URL: boots, runner starts. | VERIFIED (local) |
| `PORT` / `HOST` | `PORT` (default 4000) and `HOST` (default `0.0.0.0`) are read, so Render's injected `PORT` works. `PORT` is not range-validated. | VERIFIED (repo) |
| Operator CLIs | `npm run owner:*` uses `tsx` (devDependency). The compiled equivalents work without it: `node dist/cli/manage-platform-owners.js ...`, `node dist/cli/create-platform-owner.js`, `node dist/cli/issue-setup-token.js`. | VERIFIED (local, usage output) / use these in production |
| Migration command | `npx prisma migrate deploy` with the **direct** URL (section 5). Prisma CLI present in a production-only install. | VERIFIED (local: `migrate status` reached the CLI and failed only to connect to the closed placeholder port) |
| Startup log "✓ Database connected" | **Misleading:** with the pg adapter `$connect()` is lazy. The server started and reported it with an unreachable database. Readiness correctly answers 503 meanwhile. | VERIFIED (local) / **RECOMMENDATION:** a real `SELECT 1` at startup, or drop the message |
| Shutdown | SIGTERM → `/health/ready` 503, stop accepting, stop the runner (requeues runs), close the pool, hard deadline 30 s. Render's default grace is 30 s (public docs). | VERIFIED (repo) / **RECOMMENDATION:** `maxShutdownDelaySeconds: 60` |
| Resource planning | The runner sizes concurrency from `os.availableParallelism()` and `os.totalmem()` (~1 GiB per solve slot, 4 workers default). Whether those report the container's limits on Render is **UNVERIFIED**. | **RECOMMENDATION:** set `SOLVER_WORKERS` and `SOLVER_MAX_CONCURRENT_RUNS` explicitly; plan ≥ 2 GiB RAM per concurrent solve |
| `npm test` | Intentional stub (exits 1). | VERIFIED |

**Render deployment definition.** A *native-runtime* Blueprint can be written safely (no secrets, `sync: false` placeholders, no pre-deploy migration, no auto-deploy hook). It is provided as a **non-active example** at `docs/deployment/render.yaml.example` (not at the repository root, so Render cannot pick it up). A root `render.yaml` is deliberately **not** added: it would make a Blueprint link possible before the solver provisioning decision (section 4) and the topology facts (section 2) are settled, and a Blueprint sync can overwrite service settings.

---

## 4. Python / OR-Tools provisioning

| Item | Finding | Status |
|---|---|---|
| How the solver runs | Node spawns `SOLVER_PYTHON` (default `solver/.venv/bin/python`, relative to the repo root) with `solver/main.py`; JSON on stdin/stdout, no network, no database. | VERIFIED (repo) |
| Python version | `solver/.python-version` pins 3.14.7; README: "Verified on Python 3.14.7 / OR-Tools 9.15.6755 / Apple M2 (arm64, macOS). Other combinations are untested." | VERIFIED (repo) |
| Dependencies | `requirements.txt` pins only `ortools==9.15.6755`. Transitive packages float (numpy, pandas, protobuf, absl-py, ...). | VERIFIED / **RECOMMENDATION:** a constraints file from `pip freeze` for reproducible builds |
| Linux wheels | `ortools==9.15.6755` has binary wheels for CPython 3.9 - 3.14 on manylinux x86_64 **and** aarch64 (pip dry-run against the public index). No compiler needed. | VERIFIED (local, public index metadata) |
| Linux execution of the solver | Phase 5E: not run. **Phase 5F: run in a local Linux container (section 13): VERIFIED on linux/arm64 (and install + solve on emulated linux/amd64); still UNVERIFIED on Render's own image and instance.** | VERIFIED locally / UNVERIFIED on Render |
| Python on Render's native Node image | Whether `python3`, `venv` and which version are present is **UNVERIFIED**. Render's documentation says only that a native runtime is "preloaded with relevant utilities for its language" and that native runtimes are updated over time (https://render.com/docs/native-runtimes); Docker is its documented route to "full control over which tools and libraries are present". | UNVERIFIED (docs give no Python guarantee for Node) |
| Health coverage | `/api/platform/health` checks only that the interpreter and `main.py` exist (a stat; its answer is a fixed, path-free sentence); it does not import `ortools`. A venv without a working OR-Tools passes it, and the first generation then fails with `SOLVER_CRASHED`. **Added (section 4.1):** a startup log line and `solver:check` do import OR-Tools, with the interpreter the service will use. | VERIFIED (repo) |
| Missing solver | The client returns a `SOLVER_UNAVAILABLE` fault instead of crashing the API; schools can still sign in and edit. Generation fails. The user sees only `The Python interpreter is not available (ENOENT)` (path-free by design); the operator now gets the cause, the path and the fix in the startup log (section 4.1). | VERIFIED (repo, Linux image) |
| Cold start | The runner starts with the process; each solve spawns a fresh Python process (interpreter + OR-Tools import time is charged to the solve budget). No warm pool. | VERIFIED (repo) |

**Options and recommendation**

| Option | For | Against |
|---|---|---|
| **A. One Docker image (Node 24 + Python 3.14.7 venv)** | Exact, reproducible versions; matches the verified Python; same artifact locally and on Render | A Dockerfile to own. **It now exists (`Dockerfile`, section 4.1) and was built and checked on linux/arm64 and linux/amd64 locally; not yet built by Render.** |
| **B. Native Node service; build command creates the venv** | No Dockerfile; Blueprint example provided | Python availability/version unverified; solver validated only on 3.14.7; the build command must run `solver/provision.sh` and `check-solver` (a failed step fails the build: loud, good); the venv must be usable where the service runs |
| C. Separate solver service | Isolation | Needs a network protocol and code that do not exist |

**RECOMMENDATION: A**, the smallest setup that is reliably reproducible, **but only after** (1) the solver's Python tests and a generation run pass inside that image, and (2) a build-time smoke check (`python -c "import ortools"`) is part of it. **B is acceptable for a staging trial** provided the build fails when `python3 -m venv`, `pip install` or the import check fails (the example does this through `solver/provision.sh` and `dist/cli/check-solver.js`).

### 4.1 Production incident: `SOLVER_UNAVAILABLE` "The Python interpreter is not available (ENOENT)"

**Root cause.** The service looks for `solver/.venv/bin/python` (default of `SOLVER_PYTHON`, relative to the repo root). `solver/.venv` is git-ignored, so it exists only if the BUILD creates it. The deployed build ran only the Node steps (`npm ci`, `prisma generate`, `npm run build`); `docs/deployment/render.yaml.example` is an inactive sketch that Render never reads. The interpreter file therefore did not exist, `SubprocessSolverClient.installationProblem()` failed its `stat` with `ENOENT` before any spawn, and every generation ended in `SOLVER_UNAVAILABLE` after the earlier pipeline stages (snapshot, feasibility, normalisation, baseline) had already succeeded. (Inferred from the repository and the error text; the Render service itself was not inspected.) The same `ENOENT` also appears when a venv exists but its symbolic link points at a Python that is absent on the running machine, which is why the new diagnostics tell the two apart.

**What changed (no timetable logic, no worker or concurrency setting, no fallback):**

| File | Purpose |
|---|---|
| `solver/provision.sh` (`npm run solver:provision`) | creates the venv and installs the pinned OR-Tools; fails with the reason (no `python3`, version outside 3.9 to 3.14, no `venv` module, pip failure, `import ortools` failure); never overwrites a directory that is not a virtualenv |
| `src/cli/check-solver.ts` (`node dist/cli/check-solver.js`, `npm run solver:check`) | resolves the interpreter exactly like the service and really imports OR-Tools; exit 1 fails the build |
| `src/modules/timetable-generation/timetable-generation.solver-diagnostics.ts` | operator-only diagnosis: missing / half-created / dangling-link / not-executable interpreter, missing entrypoint, OR-Tools import failure |
| `src/server.ts` | after start, logs one verdict (`✓ Solver ready (...)` or `✗ SOLVER UNAVAILABLE [CATEGORY]: ...` with the fix); not awaited, never fatal; skipped when `GENERATION_RUNNER_ENABLED=false` |
| `Dockerfile`, `.dockerignore` | the recommended production image (Node 24 + Python 3.14.7 + venv); `.env`, `.git`, `node_modules` and the local venv stay out of the build context |
| `docs/deployment/render.yaml.example` | native build command with the two gates, plus the Docker option |

Unchanged on purpose: the text a school user sees (still path-free), the owner console's fixed health sentence, readiness (`/health/ready` still ignores the solver), `SOLVER_WORKERS` / `SOLVER_MAX_CONCURRENT_RUNS` and every other runner setting, and the rule that an unavailable solver is a failed run, never a baseline timetable.

**A new Render deployment is required.** Application code alone does not fix it: the venv must exist in the deployed artifact, so the service needs either the changed Build Command (native) or the Docker runtime, followed by a redeploy. Environment variables do not change.

**Render configuration.**

- **Docker (recommended).** Runtime `Docker`, Dockerfile `./Dockerfile`, no build or start command (the image's `CMD` is `node dist/server.js`), same environment variables as before. Python and OR-Tools are installed during the image build (`solver/provision.sh`) and the build fails if `solver:check` fails.
- **Native Node (fallback).** Build command: `npm ci --include=dev --ignore-scripts && npx prisma generate && npm run build && bash solver/provision.sh && node dist/cli/check-solver.js`. Start command: `node dist/server.js`. Needs `python3` 3.9 to 3.14 with the `venv` module on the build image, which Render does not promise.

**Verified locally on Linux (section 13 style, no database, no network at run time):** the production image builds on linux/arm64 and linux/amd64 (emulated) and its build gate prints `solver:check OK - Python 3.14.7, OR-Tools 9.15.6755`; `test-solver-diagnostics.ts` (61 checks) and `test-timetable-generation-solver-client.ts` (190 checks, including 100 sequential real solves, time limits and kills) pass inside the image; the failure cases print the intended diagnosis (venv never created, empty venv directory, venv moved into an image without Python); `solver/provision.sh` fails clearly with no Python and with a distro Python without the `venv` package, and succeeds on Python 3.11. **Not verified:** a build or run on Render itself, and a generation of a real school timetable against the production database.

**Solver suite on the development machine (macOS arm64, Python 3.14.7, 8 CPUs), VERIFIED (local):** 228 tests run twice. Two full runs each had exactly one failure, `GoldenAgreementTest.test_feasible_solve_of_a_golden_50_section_school_never_undercounts`: the solve returned `UNKNOWN` instead of `FEASIBLE`/`OPTIMAL`. The test gives the solver a fixed 8 s wall-clock budget with 4 workers, and the full suite ran while other work was loading the machine. Run alone, the same test passes (7.8 s, objective 387 = canonical 387, slack 0). The cause is therefore a **time-budget-sensitive test on a loaded machine**, not a correctness defect; no assertion was changed. **Consequence for deployment:** a solve on an undersized or contended instance can return no solution inside its time budget (`UNKNOWN`), which supports R8 (explicit workers/concurrency, ≥ 2 GiB RAM and a dedicated CPU per concurrent solve) and a Linux timing check on the target instance size. The suite has not been run on Linux.

---

## 5. Database and migration architecture

- **Runtime:** `DATABASE_URL` = the **pooled** connection (Neon pooler host). The application holds its own pool (`pg`, max 10 per instance, 20 s connect timeout, keep-alive, 30 min connection lifetime). With *N* instances the pooler sees up to 10·N connections. TLS comes only from the URL (`sslmode=require`); the server warns when a non-local host has no `ssl`/`sslmode`. (VERIFIED repo.)
- **Migrations:** `prisma migrate deploy` takes a session-level advisory lock and runs DDL: use the **direct** (non-pooled) URL, for that one command only:
  `DATABASE_URL='<direct url>' npx prisma migrate deploy` (from an operator machine or a one-off Render shell). Never leave the direct URL in the service's environment. No `preDeployCommand` is used (paid-only, and automatic migration is not wanted).
- **Which database is being migrated** is the operator's responsibility: run `npx prisma migrate status` first with the same URL.
- **The state of the production database is UNVERIFIED** (no connection was made). The repository holds 28 migrations; this branch adds the last five (`20261206090000` platform owner auth, `20261207090000` school status/subscription/forced password change, `20261208090000` audit actions, `20261209090000` owner security columns + audit actions, `20261210090000` append-only audit table). Apply whatever `migrate status` reports pending, in order.
- **Ordering and compatibility (VERIFIED from the SQL + local application to the disposable database):**
  - All five are additive: new tables, new columns **with defaults**, new enum values, triggers. No column is dropped or rewritten; `ADD COLUMN ... NOT NULL DEFAULT` is a metadata-only change on PostgreSQL 11+.
  - **Old code on the new schema works** (new columns have defaults, new enum values are unused). **New code on the old schema does not** (it writes the new columns and enum values): migrate **before** starting the new version. Order: backup → migrate (direct URL) → deploy → smoke tests.
  - `ALTER TYPE ... ADD VALUE` cannot be rolled back and enum values cannot be removed. Column additions can be dropped by hand (only after the new code is gone). The immutability triggers have a documented rollback in the migration header and `docs/owner-security-operations.md` section 6. Prefer rolling forward.
- **Backups (RECOMMENDATION / requirement):** take a verified backup or branch snapshot immediately before the migration; know the restore procedure and time. Neon's snapshot/branch features were not inspected (no account access).
- **During a migration:** the old version keeps serving. `/health` stays 200; `/health/ready` stays 200 as long as the database answers `SELECT 1` (a lock on one table does not fail it). During a database outage `/health/ready` is 503 within 2 s (cached 2 s), the process stays alive, requests that need counters fail closed with 503 (rate-limit store) and the runner retries on its ticks (VERIFIED repo + `test-health-readiness.ts` 21/0, `test-owner-rate-limits.ts` 38/0).

---

## 6. Health checks and monitoring

| Endpoint | Role | Answers | Status |
|---|---|---|---|
| `GET /health` | liveness: static, no database | always `200 {"status":"ok","timestamp"}` | VERIFIED (`test-health-readiness.ts`) |
| `GET /health/ready` | readiness | `200 {"status":"ready"}` or `503 {"status":"unavailable"}` (database does not answer in 2 s, or shutting down); fixed body, `no-store`, no detail; 2 s cache, one shared in-flight query | VERIFIED |
| `GET /api/platform/health` | authenticated operational detail (owner session) | database latency + stat-only solver check | VERIFIED |

**Render health-check path: `/health`** (RECOMMENDATION). Public Render docs: the path must answer 2xx/3xx within 5 s for a new instance to receive traffic. A database-backed path would turn a database blip into instance removal or restarts that cannot fix it. **Trade-off to decide:** with `/health` a new version whose `DATABASE_URL` is wrong still receives traffic; with `/health/ready` it would not (deploy gating), at the price above. Render's behaviour on *sustained* failures of the check is **UNVERIFIED**. Middle course: keep `/health` as the platform check and make `GET /health/ready` a mandatory post-deploy smoke check (and the previous version is rolled back by the operator if it fails).

**Monitoring (RECOMMENDATION):** an external uptime monitor on `GET /health/ready` every 30-60 s from outside the platform; alert on **3 consecutive non-200** responses or latency > 2 s (the endpoint's own timeout), page on 10 minutes of sustained failure. Expected: 200 while the database is healthy; 503 within ~2 s when it is not (never a hang); 200 again within ~2 s after recovery (cache window). Also alert on `/health` failing (process down) separately. Nothing here claims a deployment has been verified.

---

## 7. Shell and dashboard test execution plan

All 16 `test-*.sh` scripts source `test-fixtures/require-e2e-server.sh`: they **refuse (exit 2) before any request** unless the base URL is exactly `http://127.0.0.1:4010` or `http://localhost:4010` **and** `e2e/dashboard/e2e.sh health` proves the loopback disposable database `timetable_dashboard_e2e_test` and a backend on 4010. Guard behaviour is itself tested (`test-disposable-db-coverage.ts` section D). (VERIFIED.)

**Prerequisites:** local PostgreSQL with the disposable database created and migrated (`e2e.sh create`, `e2e.sh migrate`), `curl` and `jq`, port 4010 free, the solver venv only for scripts that generate. The backend runs with `NODE_ENV=test` (public school creation enabled there), `FRONTEND_URL=http://localhost:5173`, a fixed local `COOKIE_SECRET`, `SOLVER_WORKERS=2`. No seed is required: each script creates its own school and admin (setup-token flow).

**Procedure (executed in Phase 5E, local only):**
```bash
bash e2e/dashboard/e2e.sh start-bg                 # backend on 127.0.0.1:4010, disposable database only
# between scripts, clear the (disposable) rate-limit counters: the scripts create schools, which is limited to 3 per 24 h per address
BASE_URL=http://127.0.0.1:4010 ./test-<name>.sh
bash e2e/dashboard/e2e.sh stop
```

**Result (this run):** 14 of 16 ran; `test-ay-manual.sh` and `test-grade-api.sh` need `SCHOOL_ID`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` from an operator (manual). Exit codes are **not** assertion results for most of them (several always exit 0): read the printed summaries.
- Clean summaries: `test-schedule-config-api` (87/0), `test-section-subject-teacher-api` (175/0), `test-stream-section-api` (all passed), `test-subject-requirement-api` (138/0), `test-subject-teacher-api` (148/0); `test-all-regression` (Failed: 0); `test-academic-year-api`, `test-admin-api`, `test-ay-quick`, `test-school-api`, `test-security-fixes` printed no failing assertion (the only "fail" words are expected `Validation failed` / "should fail" labels).
- `test-timetable-feasibility-api`: 101 pass, 1 fail: HTTP 429 from the **per-school ceiling (600 requests/min per process)** at its "lifecycle" section; the script sends more than 600 requests in about 6 s. Not a product defect; needs pacing or a higher `RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE` on the disposable backend.
- `test-swagger.sh` and `test-swagger-final.sh`: **stale hard-coded expectations** (expected tag list, 20 tags, 99 endpoints; the API now has 29 tags and 130 endpoints). `test-api-docs.ts` is the maintained check. Not modified (out of scope).
- Cross-school isolation sections are reported "NOT RUN" by several scripts (they need a second school; blocked by the 3-per-24 h school creation limit). Covered by `test-tenant-isolation.ts` and the TypeScript suites.

**Dashboard e2e (`e2e/dashboard`):** `e2e.sh all|seed|verify|session` run a seeded dataset through the real API and OR-Tools solver. **Not run** in this phase (it rewrites the disposable database and needs the solver). Its Playwright counterpart lives in the school frontend repository and was not run (it would write into that repository). `e2e/dashboard/README.md` is stale: it says login is limited to 5 per 15 minutes in memory and that `restart` resets it (now 20 failed / 15 min, PostgreSQL-backed), and refers to a Vite frontend (the school frontend is Next.js).

**Guarded against remote access:** yes (URL allow-list + identity proof before the first request). No weakening is proposed.

---

## 8. Production configuration matrix

### 8.1 Backend (`timetable-backend`, Render)

| Variable | Purpose | Required in production | Secret? | Validation / default |
|---|---|---|---|---|
| `NODE_ENV` | strictness class | **Yes, exactly `production`** | No | known: development, test, production, staging; unset/unknown is treated as production with a warning |
| `DATABASE_URL` | runtime database (**pooled**) | Yes | **Yes** | must be `postgres(ql)://`, else startup refuses (value never echoed); warns on a non-local host without ssl. Prisma CLI reuses the name: use the direct URL per command only |
| `COOKIE_SECRET` | signing/keyed hashes (cookies, rate-limit keys, audit hashes) | Yes | **Yes** | ≥ 32 chars, not a placeholder, else refuses to start. Rotating it resets rate-limit counters and makes older audit client-hashes uncorrelatable |
| `PLATFORM_ADMIN_URL` | the portal's exact origin | Yes (else owner login/mutations are refused) | No | plain origin, no wildcard/path; must equal the portal's value |
| `FRONTEND_URL` | school frontend origin (CORS) | Yes | No | plain origin; unset leaves CORS on `http://localhost:3000` with a warning (**unsafe default**; the Vercel rewrite is same-origin so CORS is not exercised) |
| `PORT` | listen port | Injected by Render | No | default 4000; not range-validated |
| `HOST` | bind address | No | No | default `0.0.0.0` |
| `LOG_LEVEL` | log verbosity | No | No | default `info` |
| `TRUST_PROXY` | client address source | **Leave unset** until verified (section 2) | No | refuses wide/invalid values; hop counts warn |
| `ENABLE_API_DOCS` | Swagger UI/JSON | No | No | keep unset/false in production |
| `PUBLIC_SCHOOL_REGISTRATION` | deprecated public sign-up | No | No | unset or `disabled` in production; `enabled` logs a warning |
| `SUBSCRIPTION_GRACE_DAYS` | days of grace after subscription end | No | No | 0-90, default 0 |
| `SETUP_TOKEN_TTL_HOURS` | setup-token lifetime | No | No | 1-168, default 24 |
| `RATE_LIMIT_SCHOOL_REQUESTS_PER_MINUTE` | per-school ceiling, **per process** | No | No | 60-100000, default 600 |
| `RATE_LIMIT_MAX_ENTRIES`, `RATE_LIMIT_CLEANUP_INTERVAL_SECONDS` | in-memory limiter size/cleanup | No | No | 1000-1000000 (50000) / 1-3600 (60) |
| `GENERATION_RUNNER_ENABLED` | run the solver runner in this process | No | No | default true; `false` = API-only instance |
| `SOLVER_PYTHON`, `SOLVER_ENTRYPOINT` | solver interpreter and script | Only if not at the default `solver/.venv/bin/python`, `solver/main.py` | No | relative paths resolve against the repo root |
| `SOLVER_WORKERS` | CP-SAT workers per solve | **Recommended** | No | 1-64, default 4, capped at CPUs |
| `SOLVER_MAX_CONCURRENT_RUNS` | simultaneous solves | **Recommended** | No | default min(2, ⌊cpus/workers⌋), capped by 70 % of memory at ~1 GiB per slot |
| `SOLVER_QUEUE_MAX`, `SOLVER_SCHOOL_QUEUE_MAX` | queue bounds | No | No | 10 / 2 |
| `SOLVER_TIME_LIMIT_LE10/LE50/LE100/GT100/MAX`, `SOLVER_KILL_GRACE_SECONDS` | solve budgets (s) | No | No | 10/60/120/180/300 and 20; max ≤ 3600 |
| `GENERATION_QUEUE_TTL_MINUTES`, `_LEASE_SECONDS`, `_HEARTBEAT_SECONDS`, `_HEARTBEAT_MAX_FAILURES`, `_TICK_SECONDS`, `_MAX_ATTEMPTS`, `_SHUTDOWN_GRACE_SECONDS`, `_PERSIST_MAX_RETRIES`, `_PERSIST_LOCK_TIMEOUT_SECONDS`, `MAX_DRAFTS_PER_YEAR` | runner tuning | No | No | defaults 30 / 90 / 20 / 3 / 15 / 2 / 30 / 2 / 10 / 20; heartbeat × failures must be < lease |
| `NODE_VERSION` (Render, not read by the app) | Node version | **Recommended** | No | e.g. 24 |

### 8.2 Platform Owner portal (`timetable-admin`, Vercel), read-only inspection

| Variable | Purpose | Required | Secret? | Validation |
|---|---|---|---|---|
| `PLATFORM_API_URL` | backend origin | Yes | No | origin only; **https** outside local development; missing → proxy answers 503 |
| `PLATFORM_ADMIN_URL` | the portal's public origin | Yes | No | origin only; **identical** to the backend's value |
| `NODE_ENV` | cookie class | `production` (set by `next start` / Vercel) | No | must match the backend's class |
| `PLATFORM_CLIENT_IP_HEADER` | trusted client-address header | No (**leave unset** until section 2 evidence exists) | No | one of x-real-ip, cf-connecting-ip, true-client-ip, fly-client-ip, x-vercel-forwarded-for, x-forwarded-for |
| `PLATFORM_TRUSTED_PROXY_HOPS` | only with `x-forwarded-for` | No | No | 1-10 |

### 8.3 School frontend (`timetable-frontend`, Vercel), read-only inspection

| Variable | Purpose | Required | Secret? | Validation |
|---|---|---|---|---|
| `BACKEND_URL` | rewrite destination and server-side fetches | Yes (**build time**) | No | absolute http(s) URL, no `/api` suffix |
| `NODE_ENV` | standard | production | No | |

### 8.4 Findings from the matrix

- **Missing from `.env.example` (now added, section "Timetable generation and solver"):** `GENERATION_RUNNER_ENABLED`, `SOLVER_*`, `GENERATION_*`, `MAX_DRAFTS_PER_YEAR`, `RATE_LIMIT_MAX_ENTRIES`, `RATE_LIMIT_CLEANUP_INTERVAL_SECONDS`.
- **Unsafe/contradictory defaults:** `FRONTEND_URL` unset → localhost CORS only warns; `.env.example` ships `NODE_ENV=development` (documented as "never copy to production"); `PORT` unvalidated; conflicting `TRUST_PROXY` advice across repositories (section 2.4); the portal's own doc claims "no owner password change in the backend" (stale since Phase 5D).
- **Required production-only settings:** `NODE_ENV=production`, `COOKIE_SECRET`, `DATABASE_URL`, `PLATFORM_ADMIN_URL`, `FRONTEND_URL`.
- **Unverified settings:** `TRUST_PROXY`, `PLATFORM_CLIENT_IP_HEADER`, instance CPU/memory seen by the runner, Python availability.

---

## 9. Security and operational blockers

| # | Item | Class |
|---|---|---|
| B1 | The real Vercel → Render network path (peer address, `X-Forwarded-For` behaviour, direct reachability) has not been observed; `TRUST_PROXY` cannot be chosen. Until then all per-address limits are global (safe, degraded). | **BLOCKER** (for per-client limiting; the safe default is acceptable for a first release **only if explicitly accepted**) |
| B2 | The Render URL is reachable without Vercel and nothing authenticates the hop. | **BLOCKER** to ever trusting forwarded addresses; **UNVERIFIED** for exposure |
| B3 | Solver provisioning on Render is undecided and unverified on Linux (Python version/availability, OR-Tools execution, memory). Without it, timetable generation fails with `SOLVER_UNAVAILABLE`/`SOLVER_CRASHED` (the rest of the API works). | **BLOCKER** for the generation feature |
| B4 | The portal has no UI for the owner password change or the forced change after `recover`; a recovered owner can sign in but every other call returns 403 `PASSWORD_CHANGE_REQUIRED`. The portal's doc says no change exists. | **BLOCKER** for the owner-recovery runbook being usable (portal work, not authorised here) |
| B5 | State of the production database and backups unknown; migrations 06-10 not applied anywhere but the disposable database. | **BLOCKER** (operator action) |
| R1 | Health-check choice (`/health` vs `/health/ready` for Render) and sustained-failure behaviour on Render | UNVERIFIED / decision |
| R2 | No `Origin` check on school mutations; school frontend rewrite also forwards `/api/platform/*` | RECOMMENDATION |
| R3 | Pin Node (`engines`/`NODE_VERSION`), remove `postinstall` skills sync, `npm ci --include=dev`, `maxShutdownDelaySeconds: 60` | RECOMMENDATION |
| R4 | Startup says "Database connected" without connecting | RECOMMENDATION |
| R5 | Stale scripts and docs: `test-swagger*.sh`, `e2e/dashboard/README.md`, portal `owner-auth-proxy.md` | RECOMMENDATION |
| R6 | No MFA or IP allow-list for owners (carried from Phase 5D) | RECOMMENDATION |
| R7 | Pin Python transitive dependencies; run the solver tests on the target image | RECOMMENDATION |
| R8 | Explicit `SOLVER_WORKERS`/`SOLVER_MAX_CONCURRENT_RUNS` and ≥ 2 GiB RAM per concurrent solve | RECOMMENDATION |

## 10. Ordered deployment-readiness roadmap

1. **Decide** the solver packaging (section 4): Docker image (recommended) or native build; build it locally or in CI and run the solver tests and one generation inside it.
2. **Portal:** add the change-password / forced-change screen (separately authorised); update its docs.
3. **Staging environment** with the production topology (Vercel previews → Render service → a *staging* database, never production): `NODE_ENV=production`, secrets from the platform store, `TRUST_PROXY` unset.
4. **Collect the evidence in section 2.4** (items 1-4), then decide: stay unset, or design the authenticated hop; run the spoof test (item 5).
5. **Backup, then migrate** the staging database with the direct URL; repeat for production only after staging passes (`migrate status` first).
6. **Smoke tests on staging:** `/health` 200, `/health/ready` 200, owner login through the portal, forced password change, school login through the school frontend, one timetable generation, `GET /api/platform/health` shows the solver healthy.
7. **Configure monitoring** (section 6) and the Render health check path; set `maxShutdownDelaySeconds`.
8. **Review** the remaining RECOMMENDATIONS (R2-R8) and the Phase 5D decisions (owner limits, audit caps, role split).
9. **Production release preparation:** this branch is still uncommitted; commit/PR, review, then deploy in the order backup → migrate → backend → frontends → smoke tests, with the previous release ready to roll back (database changes roll forward only).

---

# Phase 5F: staging proxy verification and Linux solver validation

**What Phase 5F could and could not do.** It could build and run the verification *tools*, run the solver on **Linux locally** (Docker, this machine) and analyse the code. It could **not** observe Vercel or Render (no account access, nothing deployed). Everything about the real network path is therefore still **UNVERIFIED**; this phase makes the measurement a one-hour, evidence-producing exercise instead of a debate. The procedure is [docs/deployment/staging-proxy/RUNBOOK.md](deployment/staging-proxy/RUNBOOK.md).

## 11. Proxy verification: what exists and what is still unknown

| Item | Status |
|---|---|
| Standalone staging probe ([probe-server.mjs](deployment/staging-proxy/probe-server.mjs)): refuses to start without an explicit staging switch, token and a `staging…` label; token-only path, otherwise a bare 404; self-expires (TTL ≤ 240 min, ≤ 600 answers); reports the TCP peer and allow-listed forwarding header values, every other header by name only; never echoes cookies/authorization | VERIFIED locally (`test-proxy-evidence-tools.ts`, mutation-checked: cookie echo, prefix token match, TTL, answer cap, token redaction each make a test fail) |
| Evidence collector ([collect-evidence.mjs](deployment/staging-proxy/collect-evidence.mjs)): four scenarios × N samples per path, forged values taken from the RFC 5737 documentation ranges, token removed from the output | VERIFIED locally against a local probe behind an emulated appending proxy |
| Analyzer ([analyze-evidence.ts](deployment/staging-proxy/analyze-evidence.ts)): runs the evidence through the backend's **own** `parseTrustProxy`, a real Fastify instance and the real rate-limit key for `unset`, 1-3 hops and an address list; selects nothing | VERIFIED locally on **hypothetical** topologies (these are tests of the logic, not claims about Vercel or Render) |
| No diagnostic endpoint was added to the backend or to either frontend | VERIFIED (no change under `src/`) |
| The TCP peer Render presents; the full `X-Forwarded-For` the backend receives; whether Vercel overwrites, appends or preserves a client value; whether the portal path and the school-frontend path differ; whether the Render hostname is directly reachable; whether anything else sits in the path | **UNVERIFIED** (needs the staging run) |
| **TRUST_PROXY value** | **No recommendation can be made. Keep it unset.** |

**Public documentation, not evidence about this deployment** (found by web search; they point at what to measure, nothing more):
- Vercel: rewrites to an external origin send the visitor's address in `x-real-ip` and `x-forwarded-for`; Vercel overwrites an incoming `X-Forwarded-For` rather than appending ([rewrites](https://vercel.com/docs/routing/rewrites), [request headers](https://vercel.com/docs/headers/request-headers)). Whether a Route Handler `fetch` from a Vercel function (the portal's path) carries the visitor's address is not what those pages describe: **UNVERIFIED**.
- Render: a community report says Render's proxy does not strip a client-supplied `X-Forwarded-For` and appends the connecting address, so the leftmost entry is client-controlled; a Render article says a Cloudflare-written `CF-Connecting-IP` reaches web services; inbound IP rules exist, and which plans cover web services is described inconsistently ([IP whitelisting thread](https://community.render.com/t/ip-whitelisting/13292), [client IPs in Express](https://community.render.com/t/accessing-client-ips-in-a-node-express-app/36282), [DDoS article](https://render.com/articles/how-render-handles-ddos-attacks)). All **UNVERIFIED** for this account.

**Comparison of the existing implementation with the possible outcomes** (this is analysis of the code, tested in `test-proxy-trust.ts` 33/0 and `test-proxy-evidence-tools.ts`; it is conditional, not a finding about the real topology):

| If the staging run shows… | Then |
|---|---|
| Render appends and a client's forged entry survives to the backend on the **direct** path | No hop count is safe while that path is open. `unset` stays. |
| The platform address (socket peer) is the same stable address for everyone and the backend only ever sees one appended entry on **every** path | One hop would be accurate *and* safe, but only while no path skips a hop and no layer is added; still an owner decision (approval A5). |
| Vercel overwrites and Render appends, so an entry from the visitor survives on school traffic but the portal's server-side `fetch` shows only a Vercel egress address | The two frontends need different handling; a single hop count cannot be right for both. `unset`, or the authenticated hop (section 12.6). |
| The socket peer varies or is not documented as a stable range | An explicit address list is impossible. |
| Anything not measured | UNVERIFIED. `unset`. |

## 12. Direct backend access: assessment

**Is the Render hostname reachable without Vercel? UNVERIFIED**, and the repository does nothing to prevent it (no shared secret, no allow-list). Treat it as reachable.

**What an anonymous caller can reach (VERIFIED, repo: `test-route-auth-sweep.ts` 6/0, the route table is default-deny):** `GET /health`, `GET /health/ready`, `POST /api/admin/login`, `POST /api/admin/logout`, `POST /api/platform/auth/login`, and `POST /api/admin/register` and `POST /api/schools` (both closed in production unless explicitly enabled). Every other route needs a school session or an owner session. Swagger is off in production.

| Question | Assessment |
|---|---|
| Does direct access bypass the portal's origin protections? | **For a non-browser client, yes, trivially.** The portal's Origin/Sec-Fetch check runs in the portal; the backend's own check (`enforceOwnerOrigin`) compares the `Origin` header with `PLATFORM_ADMIN_URL`, and a script can send any `Origin`. Origin validation is a **browser CSRF defence** (it protects a signed-in owner's browser from a hostile page). It was never an access control against someone who talks to the backend directly, and nothing should rely on it as one. |
| Is school authentication independently safe? | **Yes for access:** a signed session is required, tenant isolation comes from the session, nothing depends on the frontend. **Known limit (pre-existing, by design, independent of direct versus proxied access):** the school login verifies a password even after an address has used its 20-failure allowance (a correct one always signs in, so a school can never be locked out by a neighbour); the only limits on guessing are the per-account delay (8 s maximum, applied to wrong answers) and the general ceiling. An attacker running many parallel guesses is slowed, not stopped. Strong passwords and edge/WAF rate limiting are the compensating controls; the address limit is not. |
| Is owner authentication safe? | **Access: yes** (password policy, hashed password, session cookie `__Host-` Secure host-only, no registration, no public reset, login limited **before** any password is checked). **Availability: with `TRUST_PROXY` unset, ten wrong passwords from anyone, directly or through the portal, block owner sign-in for up to 15 minutes** (one shared bucket). **With a wrong hop count the address gate disappears** (a caller picks its own address), leaving only the 8 s account delay: strictly worse. No MFA (R6). |
| Do the rate limits remain safe? | With `TRUST_PROXY` unset: safe but coarse (shared buckets, fail toward blocking). The per-school ceiling (600/min per process) does not depend on the address. The limits that rely on the client address are the ones affected. With a hop count: only safe if direct access is closed. |
| Is an authenticated internal hop or network restriction **required**? | **Not required for confidentiality or integrity** (authentication stands on its own). **Required for per-client rate limiting ever to work**, for removing the owner-login lock-out, and for keeping the owner login off the open internet. Recommended before relying on any forwarded address. |
| Does the architecture need a separate backend ingress? | Only if you need volumetric or per-IP controls at the edge (a WAF/CDN in front of Render with its own client-address header, e.g. a header a CDN overwrites). Not needed for correctness. A Render-private network is not reachable from Vercel functions. |

**12.6 Recommendation (needs your approval; nothing here was changed):**

1. **Now:** keep `TRUST_PROXY` unset; accept the shared bucket and the owner-login lock-out risk explicitly; do not pick a hop count.
2. **Before relying on any forwarded address:** an **authenticated hop**: the Vercel layer adds a secret header; the backend answers 404 to every request without it, except the two health paths; only then is the forwarded address read from what that layer wrote. The portal can add the header in its Route Handler. The school frontend's rewrite cannot add a request header from `next.config.ts`; a `proxy.ts` rewrite might (UNVERIFIED: the public Next.js 16 documentation found shows forwarding request headers to pages and routes, not to an external rewrite target; the probe can test it). Both frontends are out of scope for this phase.
3. **Alternatively or additionally:** restrict ingress with a platform feature (Render inbound IP rules, a dedicated-IP or private-link option on the Vercel side): availability and plan requirements **UNVERIFIED**.
4. **Any of these changes infrastructure** (Render service settings, Vercel environment variables, a new service, possibly a plan change) and needs your approval.

## 13. Linux solver validation (measured locally, in Docker; NOT on Render)

**Environment (VERIFIED, local):** Docker Desktop 29.7.2, a Linux **aarch64** VM with 8 CPUs and 3.8 GiB, on the development Mac. Image `docs/deployment/linux-validation/Dockerfile`: `python:3.14.7-slim-bookworm` (Python 3.14.7, GCC 12.2) + Node 24.23.0 copied from `node:24-bookworm-slim`; unprivileged user; every run `--network none`, read-only root filesystem, `--cap-drop ALL`; **no database, no `.env`** (the build context is assembled from an allow-list, and the script refuses if an environment file is in it). Reproduce with `bash docs/deployment/linux-validation/run.sh build|unittests|nodetests|measure|extra|node-resources`. These numbers describe *this* VM; they are **not** Render measurements, and no Render instance size is assumed anywhere in this document.

**Installed dependencies (the documented ones):** `ortools==9.15.6755` as pinned; the transitive set that pip resolved on 2026-12-09 was `absl-py 2.5.1, immutabledict 4.3.1, numpy 2.5.5, pandas 3.1.2, protobuf 6.33.6, python-dateutil 4.0.0, typing_extensions 4.16.0, tzdata 2026.6` (only `ortools` is pinned; **RECOMMENDATION:** commit this list as a constraints file). On **linux/amd64** (emulated, so a correctness check only, not a timing): the same requirements install and the 10-section golden solve returns `OPTIMAL` (objective 0, wall 4.7 s). This is the closest available evidence for an x86_64 Render host; it is not evidence of Render's own image (UNVERIFIED).

**Test results on Linux (VERIFIED):**

| Suite | Result |
|---|---|
| Solver unit suite (`python -m unittest`, 228 tests, includes the golden 10- and 50-section agreement tests, CLI, watchdog, stop attribution) | **OK, 228 tests, 465 s** (the container shared CPUs with other work; the same suite takes about 220-340 s on the Mac). The 50-section test printed `solver objective 771, canonical 764, slack 7`: the objective never undercounts (the assertion), and its value varies run to run |
| `test-timetable-generation-solver-client.ts` (Node SolverClient against the **real** solver and a fault-injecting fake: spawn, time limit, SIGTERM then SIGKILL escalation, process-group sweep, parent-death watchdog, stdout/stderr bounds) | **190 passed, 0 failed** (needs `ps`: `procps` added to the validation image) |
| `test-solver-contract.ts` (TypeScript contract against the real solver: baseline, validation, locks, INFEASIBLE, stop attribution) | **68 / 0** |
| `test-timetable-generation-core.ts` (pure core, golden metrics equal Python) | **278 / 0** |
| `test-runner-memory-detection.ts` | **11 / 0** (also on the Mac) |

The earlier timing failure of the 50-section test on the Mac (UNKNOWN under load, section 4) did **not** recur in the container run.

**Solver measurements** (one run per row, fresh process, `solver/main.py` fed the golden input exactly as the backend does; "objective" is the solver's weighted cost: lower is better; peak RSS is the child's `ru_maxrss`; wall includes interpreter and OR-Tools start-up, about 0.5-1.3 s). Results vary from run to run (the solver is not deterministic across runs with several workers): read the table for orders of magnitude, not for exact numbers.

| Case | Workers | Budget | Container limits | Status | Objective | Wall | Peak RSS |
|---|---|---|---|---|---|---|---|
| 10 sections | 4 | 60 s | none | OPTIMAL | 0 | 1.4 s | 153 MiB |
| 50 sections (golden) | 4 | 8 s | none | FEASIBLE | 906 | 8.7 s | 399 MiB |
| 50 sections | **1** | 30 s | none | **UNKNOWN (no solution)** | - | 31.6 s | 169 MiB |
| 50 sections | **1** | 60 s | none | **UNKNOWN (no solution)** | - | 62.4 s | 172 MiB |
| 50 sections | 2 | 30 s | none | FEASIBLE | 67 | 30.7 s | 298 MiB |
| 50 sections | 4 | 30 s | none | FEASIBLE | 110 | 30.1 s | 445 MiB |
| 50 sections | 2 | 60 s | 2 CPUs, 1 GiB | FEASIBLE | 10 | 63.6 s | 320 MiB |
| 50 sections | 4 | 60 s | none | FEASIBLE | 10 | 64.4 s | 437 MiB |
| 50 sections (no-break grid) | 4 | 60 s | none | FEASIBLE | 591 | 61.2 s | **593 MiB** |
| 100 sections (synthetic) | 2 | 120 s | none | FEASIBLE | 1741 | 121.0 s | 558 MiB |
| 100 sections | 2 | 120 s | 2 CPUs, 1 GiB | FEASIBLE | 1758 | 120.8 s | 558 MiB |
| 50 sections | 4 | 30 s | **1 CPU** (4 workers on 1 CPU) | FEASIBLE | **808** | 30.0 s | 404 MiB |
| 50 sections | 2 | 30 s | 2 CPUs | FEASIBLE | 59 | 29.9 s | 309 MiB |
| 50 sections | 2 | 30 s | memory 2 GiB / 1 GiB / 768 MiB / 512 MiB / 384 MiB | FEASIBLE | 48 / 48 / 45 / 74 / 34 | 29.9-30.0 s | 298-309 MiB |
| 50 sections | 2 | 30 s | **memory 256 MiB** | **killed by the kernel (exit -9) after 1.9 s** | - | 1.9 s | 246 MiB |
| 2 solves at once (2 workers each) | 2+2 | 30 s | 4 CPUs, 2 GiB | both FEASIBLE | 50 and 86 | 30.1 s | 298 + 296 MiB (container peak 613 MiB) |
| 2 solves at once (2 workers each) | 2+2 | 30 s | **2 CPUs** (oversubscribed), 2 GiB | both FEASIBLE | **338 and 300** | 29.9 s | 288 + 291 MiB |

**What the measurements show (VERIFIED for this VM, single runs):**
- **Memory is modest and predictable:** about 150 MiB for 10 sections, 300 MiB (2 workers) to 450 MiB (4 workers) for 50 sections, up to 593 MiB for the heaviest case measured, 558 MiB for 100 sections. The runner's planning figure of 1 GiB per slot is about 1.7× the largest measured peak. Below the working set the kernel kills the process (256 MiB: SIGKILL at 1.9 s); at 384 MiB a 2-worker 50-section solve completed.
- **CPU, not memory, decides quality:** 4 workers on 1 CPU produced an objective of 808 (roughly 10× worse than 2 workers on 2 CPUs); two simultaneous 2-worker solves on 2 CPUs were 4-6× worse than the same pair on 4 CPUs.
- **One worker is not enough for a 50-section school:** no solution at 30 s **or** at the production budget of 60 s. 2 workers and 4 workers reached the same objective (10) at 60 s on the 50-section golden case.
- **Wall time:** the process ended 0.7-2.4 s after its budget (start-up plus final solution output; the longer the budget, the more), well inside the Node client's kill timer of budget + 20 s.

**Behaviour when the solver does not deliver (VERIFIED from `timetable-generation.outcome.ts` and the 190/68 Linux tests):**

| Solver result | What the product does |
|---|---|
| `OPTIMAL` / `FEASIBLE` | A CP-SAT timetable (draft). |
| `UNKNOWN` (no solution inside the budget), or the process killed by the watchdog | With a valid baseline: **success with the baseline timetable** (`solutionSource BASELINE`, `fallbackReason NO_SOLUTION_WITHIN_BUDGET` / `KILLED_BY_WATCHDOG`): a valid but unoptimised timetable. **With locked lessons and no lock-aware baseline:** failure `NO_SOLUTION_WITH_LOCKS` (explicitly "does not prove none exists"). |
| `INFEASIBLE` | With a baseline: failure `INTERNAL_INCONSISTENCY` (a valid baseline exists, so it should not happen). Without one (locks): failure `INFEASIBLE_HARD_CONSTRAINTS`, proven. |
| Process fault: not found / cannot start, crash, non-zero exit, **killed by the kernel (OOM)**, invalid output | **Failure** (`SOLVER_UNAVAILABLE` / `SOLVER_CRASHED` ...). A fault is never turned into UNKNOWN or into a baseline. |

So a **starved instance degrades quality silently** (UNKNOWN then baseline, or a poor FEASIBLE), whereas an **under-sized memory limit fails loudly** (SOLVER_CRASHED).

**Process timeout and cancellation (VERIFIED on Linux):** the child runs detached in its own process group; at budget + `SOLVER_KILL_GRACE_SECONDS` (default 20) Node sends SIGTERM, escalates to SIGKILL and sweeps the group; the Python parent-death watchdog ends an orphan (exit 4). The solver-client test measures the kill time and asserts no solver process remains.

**Defect found and fixed (small, evidence-driven):** the runner sized its solver slots from `os.totalmem()`, which in a container reports the host/VM, **not** the container's memory limit. Measured: `--memory 1g` gave `os.totalmem()` = 3.82 GiB but `process.constrainedMemory()` = 1 GiB. A 1 GiB container would have planned 2 concurrent solves. `currentResources()` now uses the container limit when it is lower than the installed memory (`effectiveMemoryBytes`, tested, mutation-checked, and confirmed in containers: under `--cpus 2 --memory 1g` the runner sees 2 CPUs and 1 GiB and reduces `SOLVER_MAX_CONCURRENT_RUNS=2` to 1; under `--cpus 1 --memory 512m` it sees 1 CPU and 0.5 GiB). `os.availableParallelism()` already respects `--cpus` (measured: 2 under `--cpus 2`). Python's own `os.cpu_count()` ignores the limit (it shows 8), but the backend never uses it. Not yet confirmed: whether the Render runtime exposes the instance limits the same way (UNVERIFIED).

## 14. Resource recommendations (supported by the measurements above; NOT validated on Render)

No instance size is assumed. Choose the instance first, then apply the rules; confirm on the real instance with the staging commands in the runbook (section 7).

| Setting | Recommendation | Evidence |
|---|---|---|
| `SOLVER_WORKERS` | **2** as the hosted default; 4 only where at least 4 CPUs are dedicated to each concurrent solve. Never below 2 for schools of about 50 sections or more. | 2 workers matched 4 workers at the 60 s budget (objective 10 vs 10) with less memory; 1 worker produced no solution at 30 s or 60 s; more workers than CPUs is much worse (808). Single runs: it is not proof that 4 never helps larger schools. |
| `SOLVER_MAX_CONCURRENT_RUNS` | **`floor(CPUs / SOLVER_WORKERS)`** at most (the runner already enforces this), and **leave at least one CPU unplanned for the API** (RECOMMENDATION from engineering judgement: API contention while solving was **not measured**): `floor((CPUs - 1) / SOLVER_WORKERS)`, minimum 1. Start at **1** until the API's own load is measured on the real instance. | Two 2-worker solves on 4 CPUs were fine (objectives 50 and 86); on 2 CPUs both degraded 4-6×. |
| Memory | At least **1 GiB per concurrent solve plus the API process** (the Node API's own resident size was not measured here: add margin, RECOMMENDATION). Do not go below about 0.5 GiB per solve. | Peak 150-593 MiB per solve; OOM at 256 MiB. |
| 1 CPU instance | Do not use for generation: the runner forces 1 worker, and 1 worker produced no solution for 50 sections (every such generation would end as the baseline timetable). | measured |
| Time budgets (`SOLVER_TIME_LIMIT_*`) | Keep the defaults (10/60/120/180 s). The 60 s budget for 50 sections reached objective 10; 30 s varied between 34 and 110. | measured |

Example only, derived from the rules (not a statement about any real plan): an instance with 4 dedicated CPUs and 4 GiB → `SOLVER_WORKERS=2`, `SOLVER_MAX_CONCURRENT_RUNS=1`; with 8 CPUs and 8 GiB → `SOLVER_WORKERS=2`, `SOLVER_MAX_CONCURRENT_RUNS=3`.

## 15. Blocker status after Phase 5F

| # | Item | Status |
|---|---|---|
| B1 | TRUST_PROXY evidence | **Still a BLOCKER, UNVERIFIED.** The measurement is now a one-session procedure with tested tools (`docs/deployment/staging-proxy/`), but it needs staging infrastructure and your approvals (A1-A5 in the runbook). No value recommended; keep unset. |
| B2 | Render hostname reachable without Vercel | **UNVERIFIED**; assume reachable. Assessment and options: section 12. Not required for confidentiality/integrity; required before any forwarded address is trusted. |
| B3 | Solver provisioning on Linux | **Narrowed again (section 4.1).** The production `Dockerfile` and the `solver/provision.sh` + `check-solver` build gates exist and were verified on linux/arm64 and linux/amd64 (emulated). Earlier: VERIFIED on Linux/arm64 in Docker (dependencies install, 228 solver tests, 190 + 68 + 278 Node-side tests, timing and OOM behaviour) and install + solve on linux/amd64 (emulated). **Still UNVERIFIED:** Render's own build image (python3/venv availability and version), the instance's real CPU/memory as the runner sees them, and timing on the chosen instance. The Docker option now has a working validation image to build a production image from. |
| B4 | Portal UI for owner password change | unchanged (not authorised) |
| B5 | Production DB state and backup | unchanged (operator action) |
| new | Solver quality needs dedicated CPUs (starved instance degrades silently) | RECOMMENDATION: section 14 |
| fixed | Runner planned memory from the host, not the container limit | fixed in `timetable-generation.runner-config.ts` (this phase) |
