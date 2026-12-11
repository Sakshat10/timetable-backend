# Platform owner security and operations

Audience: the operator who deploys and runs the backend. Everything here concerns the **platform owner** (the identity behind `/api/platform/*`), never school administrators.

Nothing in this document is done automatically. Migrations are applied by the operator, with the direct (non-pooled) database URL, **to the database the operator chooses**; no test and no tool in this repository connects to a hosted database.

## 1. Who can do what

| Action | Who | How |
|---|---|---|
| Create an owner | operator | `npm run owner:create` (prompts) |
| Change **own** password | the signed-in owner | `POST /api/platform/auth/change-password` |
| Reset a forgotten owner password | operator | `npm run owner:manage -- recover …` |
| Deactivate / reactivate an owner | operator | `npm run owner:manage -- deactivate\|reactivate …` |
| Sign an owner out everywhere | operator | `npm run owner:manage -- revoke-sessions …` |
| List owners | operator | `npm run owner:manage -- list` |

**Owner management has no HTTP route on purpose.** A stolen owner session therefore cannot deactivate, recover or sign out the *other* owners, and a school administrator can never reach any of it. There is **no public "forgot password" endpoint** and no email system: recovery is a deliberate action by someone who already has shell access to a machine with the production `DATABASE_URL`.

The commands read `DATABASE_URL` from the process environment. Check it points at the intended database before every run (the commands print the owner, never the URL).

## 2. Changing your own password

`POST /api/platform/auth/change-password` (owner session + console `Origin`), body `{ "currentPassword": "…", "newPassword": "…" }`, no other fields.

- The **current password is verified** first. A wrong one is `400` with the generic message "Current password is incorrect" (the same body however it is wrong; the session is **not** revoked by a wrong guess, but each attempt counts against the limit below).
- The new password must satisfy the owner password policy (at least 12 characters, upper case, lower case, digit) and must differ from the current one.
- On success **every owner session is revoked, including the one that made the request**; the cookie is cleared; the response is `{ devicesSignedOut: n }` (`Cache-Control: no-store`). The owner signs in again with the new password.
- Concurrent changes cannot both win: the update is conditional on the old hash (`409` for the loser).
- Rate limit: 5 attempts per owner per 15 minutes (section 7).

### Forced change (temporary password)

After `recover` the owner has `mustChangePassword = true`. A session in that state can call **only** `GET /api/platform/auth/me`, `POST /api/platform/auth/change-password` and `POST /api/platform/auth/logout`; everything else under `/api/platform/*` is `403 PASSWORD_CHANGE_REQUIRED`. `GET /me` and the login audit event report `mustChangePassword` / `changeRequired` so the console can show the change form.

## 3. Recovery runbook: an owner forgot their password

Preconditions: you can run commands with the production `DATABASE_URL` **from an interactive terminal**.

    DATABASE_URL='<the production URL>' npm run owner:manage -- recover --email owner@example.com --confirm owner@example.com

- `--confirm` must repeat the email exactly (a typo cannot hit another owner).
- The command **refuses, before changing anything,** unless standard input and output are both a terminal (exit 2): the temporary password is shown once, on that terminal, and is never written to a file, a log, an audit event or a pipe.
- A 24-character temporary password is generated from the operating system's CSPRNG (about 139 bits). Only its PBKDF2 hash is stored. All of the owner's sessions are revoked and `mustChangePassword` is set.
- Hand the password to the owner over a channel you trust, ask them to sign in at once and choose their own. It is useless after the first change.
- An **inactive** owner cannot be recovered (exit 3): reactivate first, deliberately.
- Recovery is audited as `OWNER_PASSWORD_RECOVERED` (actor `SYSTEM`, target the owner, no secret).

Exit codes of `owner:manage`: `0` done, `2` usage error (or `recover` without a terminal), `3` refused (unknown owner, nothing to change, last active owner, inactive owner), `1` unexpected failure (the message never contains database error text).

## 4. Deactivation, reactivation, session revocation

    npm run owner:manage -- list
    npm run owner:manage -- deactivate      --email a@example.com --confirm a@example.com
    npm run owner:manage -- reactivate      --email a@example.com --confirm a@example.com
    npm run owner:manage -- revoke-sessions --email a@example.com --confirm a@example.com

- **Deactivation** sets the owner inactive and deletes its sessions in one transaction; the owner is refused at login and on every open session at once.
- **Last-active-owner protection:** deactivating the only active owner is refused (exit 3). The check locks the active owner rows (`SELECT … FOR UPDATE`) inside the transaction, so two operators deactivating two different owners at the same moment cannot both succeed: at least one owner always stays active.
- `revoke-sessions` signs the owner out on every device (it does not change the password); use it for a lost laptop.
- Each action is audited (`OWNER_DEACTIVATED`, `OWNER_REACTIVATED`, `OWNER_SESSIONS_REVOKED`; actor `SYSTEM`, `via: "cli"`).

### If the only owner is locked out or gone

The guard above stops the CLI from deactivating the last active owner, but an owner can still be lost (forgotten password with nobody else to recover it, a database restore, a manual `UPDATE`). Recovery, in order of preference:

1. `owner:manage -- list` to see whether another owner exists, then `recover` for the one you need.
2. If the only owner is **inactive**: `reactivate`, then `recover`.
3. If **no owner exists at all**: `npm run owner:create`, then (optional) `deactivate` the lost one.

All three need only shell access with `DATABASE_URL`. Keep at least two owners so that one lost password never needs the runbook.

## 5. Owner audit events

Written to `platform_audit_events` (the table the audit-log API `GET /api/platform/audit-events` reads). Metadata never holds a password, hash, token, cookie or email: the writer **rejects** any key whose name looks like one.

| Action | When | Actor / target | Metadata |
|---|---|---|---|
| `OWNER_LOGIN_SUCCEEDED` | successful login (same transaction as the session) | owner / owner | `client` (keyed hash of the address), `changeRequired` |
| `OWNER_LOGIN_FAILED` | wrong password, unknown email, inactive owner (indistinguishable) | `SYSTEM` / type `OWNER_LOGIN`, id = keyed hash of the attempted email | `client` (keyed hash) |
| `OWNER_LOGOUT` | logout of a live session (same transaction as the revocation; none for a repeat) | owner / owner | `client` |
| `OWNER_CREATED` | `owner:create` | `SYSTEM` / the new owner | `via: "cli"` |
| `OWNER_PASSWORD_CHANGED` | owner changed own password (same transaction) | owner / owner | `client`, `forced`, `devicesSignedOut` |
| `OWNER_PASSWORD_RECOVERED` | `recover` | `SYSTEM` / owner | `via`, `changeRequired`, `devicesSignedOut` |
| `OWNER_DEACTIVATED` / `OWNER_REACTIVATED` | `deactivate` / `reactivate` | `SYSTEM` / owner | `via`, `devicesSignedOut` |
| `OWNER_SESSIONS_REVOKED` | `revoke-sessions` | `SYSTEM` / owner | `via`, `devicesSignedOut` |

Filters on the audit-log API: `action=…`, `targetType=OWNER` or `OWNER_LOGIN`, and `targetId` (an owner id, or the 32-hex hash of an attempted email).

### Failed-login events cannot be a DoS vector

The failed-login audit runs **after** the password verdict and after the throttle has counted the attempt, so it can neither delay nor weaken the throttle. It is best effort and bounded:

- at most **5 events per attempted account per 15 minutes**, then one `suppressedFurther` marker and nothing more;
- at most **200 events per 15 minutes in total** (a spray over many accounts cannot flood the table);
- a request refused with `429` or `503` writes nothing;
- the audit has its own counters (`owner-audit-failed-account`, `owner-audit-failed-global`), 2 s timeout, and never throws: if the audit store or the table is down, the login still answers `401` and the throttle still counts.

Operational consequence: during a large guessing attack the audit shows the *first* failures per account and a global ceiling, not every attempt. The throttle's own counters, not the audit, are the control.

## 6. The audit table is append-only (migration `20261210090000_make_platform_audit_events_append_only`)

Triggers on `platform_audit_events` reject `UPDATE`, `DELETE` and `TRUNCATE` (SQLSTATE `42501`, "append-only"). `INSERT` and every `SELECT` are unaffected, the table has no foreign keys (deleting a school or an owner is not blocked), and the application never updates or deletes audit rows.

**What this does and does not protect.** It stops application bugs, SQL injection through the application role and an operator's careless `DELETE`. It does **not** stop the table's owner (`ALTER TABLE … DISABLE TRIGGER`, `DROP TRIGGER`) or a superuser (`SET session_replication_role = replica`). On Neon the application usually connects as the database owner, so the triggers are a strong guardrail, not a vault.

**Optional hardening (not applied):** run the API as a role that owns nothing and has only `INSERT, SELECT` on `platform_audit_events`; keep the owning role for migrations only. That makes tampering require a credential the running API does not hold.

**Operational implications**

- Retention/pruning is now a deliberate act: drop the triggers in a maintenance window (below), delete, re-create them.
- Test or demo data written to this table in a shared database cannot be cleaned up with a plain `DELETE`; the test suite targets a disposable database and leaves its audit rows.
- A restore from backup replaces the table wholesale and is not blocked.

**Rollback** (only if you really must: it removes the protection):

    DROP TRIGGER IF EXISTS platform_audit_events_no_truncate ON platform_audit_events;
    DROP TRIGGER IF EXISTS platform_audit_events_no_delete   ON platform_audit_events;
    DROP TRIGGER IF EXISTS platform_audit_events_no_update   ON platform_audit_events;
    DROP FUNCTION IF EXISTS platform_audit_events_reject_change();

(A new additive migration that recreates them restores the protection.) Dropping a migration file after it was applied makes `prisma migrate` report drift; roll forward instead.

### Migration order (`20261209090000_add_owner_security_and_audit_actions`, then `…210090000…`)

1. Apply the migrations **before** starting the new code: the code writes the nine new `PlatformAuditAction` values and the two new `platform_owners` columns (`mustChangePassword`, `passwordChangedAt`), and would fail without them. The old code keeps working against the migrated schema (the columns have defaults; the new enum values are simply unused).
2. Use the **direct** connection string, not the pooled one (section 9): `DATABASE_URL='<the DIRECT url>' npx prisma migrate deploy`. `ALTER TYPE … ADD VALUE` must not run inside a pooled transaction session.
3. Enum values cannot be removed once added; the column additions are reversible with `ALTER TABLE … DROP COLUMN`, but only after the new code is gone.

## 7. Rate limits on owner operations

PostgreSQL-backed fixed-window counters (one atomic upsert per request, shared by every API instance), **per owner** (not per address: the owner console's server funnels requests through one address), keyed by an HMAC of the owner id, each operation in its **own namespace**. They run after authentication, so nobody can use up an owner's allowance without being that owner; a refused request never reaches its handler. **Fail closed:** if the counter store cannot answer, the request is `503` with `Retry-After`, never allowed through. A refusal is `429` with `Retry-After`.

| Operation | Namespace | Limit | Intended operational impact |
|---|---|---|---|
| School creation | `owner-school-create` | 10 / hour | Onboarding more than 10 schools in an hour needs a code change on purpose. |
| Suspend / reactivate school | `owner-school-state` | 30 / hour | A runaway script or stolen session cannot lock out the whole customer base. |
| Subscription create / change / extend | `owner-subscription-change` | 60 / hour | Bulk renewals of up to 60 per hour are fine. |
| Deactivate / reactivate school admin | `owner-admin-state` | 30 / hour | |
| Reset a school admin password | `owner-admin-reset` | 10 / hour | Mints credentials; the most sensitive per-request action. |
| Generate or revoke a school's registration code | `owner-invitation` | 20 / hour | Generation mints a one-time code (shown once); revocation is the undo. A school has at most one pending code, so a real workflow needs a handful. |
| Change own password | `owner-password-change` | 5 / 15 min | Also bounds guessing of the current password by a session holder. |
| Every owner `GET` | `owner-read` | 300 / minute | 5 per second; a poller or scraper cannot hammer the database. |

Every request that reaches a limiter counts, including one later refused for validation. The limits are constants on purpose (an environment variable could be raised by whoever controls it).

- **School login and school registration are not affected**; neither is the owner login (it has its own throttle, `docs/rate-limiting-and-proxy-trust.md`).
- The counter store admits 8 operations at a time and queues at most 256 more per process. A flood beyond that is shed with `503` (fail closed) rather than exhausting the database pool; a person using the console never gets near it.
- Clearing a block in an emergency: delete the owner's row(s) in `rate_limit_counters` (keys start with the namespace above); they expire by themselves otherwise.

## 8. Health checks and Render

| Endpoint | Kind | Answers | Touches |
|---|---|---|---|
| `GET /health` | **liveness** | always `200 {status:"ok",timestamp}` | nothing (not even the database) |
| `GET /health/ready` | **readiness** | `200 {status:"ready",timestamp}` or `503 {status:"unavailable",timestamp}` | one `SELECT 1`, 2 s timeout, cached 2 s, concurrent probes share one query |
| `GET /api/platform/health` | owner console detail | database latency **and** a stat-only solver installation check | owner session required (unchanged) |

Both public endpoints return one of two fixed bodies: no error text, database name, host, version or latency, and `Cache-Control: no-store`. The database is asked at most once per 2 s however many probes arrive. During graceful shutdown readiness answers `503` at once while liveness stays `200`. **The solver is deliberately not part of readiness:** schools can sign in and edit without it, and a missing solver must not take the whole API out of rotation. Nothing here runs the solver.

**Recommendation for Render:** set the service's *Health Check Path* to **`/health`** (liveness). Render restarts or marks a failing service unhealthy based on that path; a database outage is not fixed by restarting the API, and a check that touches the database could turn a database blip into a restart loop. Use **`/health/ready`** for external uptime monitors, alerting and deploy smoke tests ("did the new version come up *and* reach its database?"). This is a recommendation to confirm, not something this repository configures.

## 9. Configuration reminders (see `.env.example`)

- `NODE_ENV=production` must be set **exactly** so (Render does not set it for you). Secure cookies, the `__Host-` cookie names, strict origin rules and the production startup checks hang on it. The server logs a warning at boot when it is unset or unrecognised.
- `DATABASE_URL` is the **pooled** connection (what the running API uses). Migrations use the **direct** connection, set per command: `DATABASE_URL='<direct url>' npx prisma migrate deploy`.
- `TRUST_PROXY`: **never guess a hop count.** Set it only after verifying the real Vercel → Render path (`docs/rate-limiting-and-proxy-trust.md`, section 4). Unset is safe: the backend then uses the socket address and the owner login shares one bucket.
- `PUBLIC_SCHOOL_REGISTRATION` is not active; production keeps public registration closed. Schools are created by the owner.

## 10. Remaining risks

- No multi-factor authentication and no IP allow-list for owners: a stolen password plus a successful guess past the throttle is a full compromise of the platform account.
- Trigger-based immutability can be bypassed by the table owner or a superuser (section 6).
- The client-address hashes in audit events are keyed with `COOKIE_SECRET`; rotating it makes older hashes uncorrelatable (acceptable, and noted).
- The real Vercel → Render forwarding chain is unverified; a wrong `TRUST_PROXY` hop count would mis-attribute addresses (hence "do not guess").
