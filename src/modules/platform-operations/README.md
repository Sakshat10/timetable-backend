# Platform owner operations

Owner-only APIs for running the SaaS: school lifecycle, subscriptions, school administrators, analytics, the audit log and health. Everything is under `/api/platform/`, so the global guard in
`src/app.ts` authenticates the **platform owner** (owner cookie only; a school administrator session never passes) before any handler runs, and state-changing requests (`POST`, `PATCH`) must carry an
`Origin` equal to `PLATFORM_ADMIN_URL`. Each route also declares the `ownerCookieAuth` scheme in OpenAPI. There are no payment, invoice or revenue routes: none of that exists.

All responses use the standard envelope `{ success, message, data, meta? }`; errors are `{ success: false, message, errors?, code? }`. Repeating a state change is a `409` with `code: "NO_CHANGE"` and writes no audit event.
Every state change and its audit event are written in **one transaction**.

| Method and path | Purpose |
|---|---|
| `PATCH /api/platform/schools/:id/suspend` | suspend the school account (body: optional `{ "reason" }`, kept in the audit trail only) |
| `PATCH /api/platform/schools/:id/reactivate` | reactivate the account (never touches the subscription) |
| `GET /api/platform/schools/:id/subscription` | the subscription (`null` = unmetered legacy school) and the access verdict |
| `POST /api/platform/schools/:id/subscription` | create it, only when the school has none |
| `PATCH /api/platform/schools/:id/subscription` | change `plan`, `status`, `startDate`, `endDate` |
| `POST /api/platform/schools/:id/subscription/extend` | move the end date later: `{ "endDate" }` or `{ "days" }` |
| `GET /api/platform/schools/:id/admins` | the school's administrators (safe fields) |
| `GET /api/platform/schools/:id/admins/:adminId` | one administrator |
| `PATCH /api/platform/schools/:id/admins/:adminId/deactivate` | disable it and delete its sessions |
| `PATCH /api/platform/schools/:id/admins/:adminId/reactivate` | enable it again |
| `POST /api/platform/schools/:id/admins/:adminId/reset-password` | issue a new temporary password, shown once |
| `GET /api/platform/analytics` | counts from the database (`?months=1..60`, default 12) |
| `GET /api/platform/audit-events` | the audit log: filters and paging |
| `GET /api/platform/health` | backend, database and solver status |

## School lifecycle

`suspend` sets `School.status = SUSPENDED`. The access rule runs on every school request and at login, so **already-open sessions are refused on their next request** (`403 SCHOOL_SUSPENDED`), even
when the subscription is ACTIVE. Nothing is deleted, and sessions are kept, so `reactivate` restores access without anyone signing in again. `reactivate` sets only `School.status = ACTIVE`: a subscription that
is expired, cancelled, suspended or not started still refuses access, and the response (`data.access`, and the message) says so.

```jsonc
// PATCH /api/platform/schools/{id}/suspend   { "reason": "Unpaid invoice" }
{ "success": true, "message": "School suspended. Its administrators are refused at once; no data was deleted",
  "data": { "id": "…", "name": "Riverside", "code": "RIVERSIDE-01", "schoolType": "SECONDARY", "status": "SUSPENDED", "previousStatus": "ACTIVE",
            "createdAt": "…", "subscription": { "plan": "STANDARD", "status": "ACTIVE", "startDate": "2026-12-01", "endDate": "2027-11-30" },
            "access": { "allowed": false, "code": "SCHOOL_SUSPENDED" } } }
```

## Subscriptions

One subscription per school (unique `schoolId`). Statuses `TRIAL`, `ACTIVE`, `EXPIRED`, `CANCELLED`, `SUSPENDED`. The **school account and the subscription are separate**: no subscription call reads or writes
`School.status`, so changing a subscription can never reactivate a suspended school (the response shows `schoolStatus` and the combined `access`). Expiry by date is judged by the access rule on every request,
not by a stored flag; `extend` therefore re-admits an ACTIVE/TRIAL school that lapsed by date, but it never changes a stored status (an `EXPIRED`/`CANCELLED`/`SUSPENDED` subscription needs a `PATCH` of its status).

- `POST` (create): `{ plan, status?: TRIAL|ACTIVE, startDate, endDate }`. A second subscription is `409 SUBSCRIPTION_EXISTS` (also for two concurrent requests).
- `PATCH`: at least one of `plan`, `status`, `startDate`, `endDate`. The **merged** dates (the request plus the stored ones) must keep `endDate >= startDate`, else `400`. Unchanged = `409 NO_CHANGE`. Missing subscription = `404 SUBSCRIPTION_NOT_FOUND`.
- `extend`: exactly one of `endDate` (must be later than the current end date) or `days` (1-3660, added to the current end date). Serialized on the row, so two concurrent extensions both count.
- Plans are free identifiers (`^[A-Za-z0-9][A-Za-z0-9_.-]{0,49}$`); there are no prices or payment records. Unknown fields (a `price`, a `schoolId`) are `400`.
- Audit: `SUBSCRIPTION_INITIALIZED`, `SUBSCRIPTION_UPDATED` (previous and new plan, status and dates, and `changedFields`), `SUBSCRIPTION_EXTENDED` (previous and new end date).

## School administrators

Safe fields only: `id, schoolId, name, email, isActive, mustChangePassword, passwordChangedAt, createdAt`. Never a password hash, session token or temporary password. Every lookup is by administrator **and** school,
so an administrator of another school is a `404` under this school's URL.

- **Deactivate**: `isActive = false` and the administrator's sessions are deleted. Its existing session is refused (401) on the next request, and sign-in gives the same generic `401` as a wrong password.
- **Reactivate**: `isActive = true` only. The administrator must sign in again; it does **not** override a suspension or subscription limit (`data.schoolAccess` shows the school's verdict; sign-in is still `403 SCHOOL_SUSPENDED` etc.).
- **Reset password**: a new temporary password (same generator as school creation: 24 characters, ~139 bits), hashed with the school PBKDF2 helper, `mustChangePassword = true`, **all** the administrator's sessions deleted. The old password is never read.
  The new one is in the response exactly once (`Cache-Control: no-store`); it is not stored, logged or audited. Audit: `ADMIN_PASSWORD_RESET` and `TEMP_CREDENTIALS_ISSUED`. A deactivated administrator can be reset, but stays deactivated.
- Deactivating the **last** active administrator is allowed (it is the owner's decision); reactivate it or reset another one to restore access. `data.devicesSignedOut` says how many sessions were removed.

## Analytics (`GET /api/platform/analytics`)

Two aggregate queries however many schools exist. **UTC throughout**: "today" is the UTC date, and a school is counted in the UTC calendar month of its creation. `schools` = by account status (active + suspended = total).
`subscriptions` are effective as of today with the same `SUBSCRIPTION_GRACE_DAYS` as the access rule, mutually exclusive and summing to `schools.total`: `active`, `trial` (started, not past end date + grace), `expired` (status EXPIRED,
or ACTIVE/TRIAL past end date + grace), `notStarted`, `cancelled`, `suspended`, `none` (no subscription row). `schoolsCreatedByMonth` is the last `months` months including the current one, zero-filled. No revenue, no usage estimates.

## Audit log (`GET /api/platform/audit-events`)

Read-only, newest first. Filters (AND): `action`, `actorType`, `actorId`, `schoolId`, `targetType`, `targetId`, `search` (the events of schools whose name or code contains the text), `from` / `to` (inclusive; `YYYY-MM-DD` = the whole
UTC day, or an ISO-8601 instant with a zone), `limit` (default 50, max 200), `offset`. School and owner names are attached with one query each per page. `metadata` holds facts only; the writer refuses credential-looking keys
(`password`, `secret`, `token`, `hash`, `credential`, `cookie`, `session`) and the reader filters them again.

## Health (`GET /api/platform/health`)

`backend` (process, uptime), `database` (one `SELECT 1` with a 3 s timeout: healthy; degraded when slower than 1 s; unavailable on error), `solver` (interpreter and entrypoint exist; **no job is run**). Overall: unavailable when the
database is, degraded when anything else is not healthy. Every `detail` is a fixed sentence: no database URL, environment variable, path, error text or stack trace is ever returned. The public `GET /health` probe is unchanged.

## Access rule hardening

`evaluateSchoolAccess` allows a school only when its record exists and `status === 'ACTIVE'`. A missing school (undefined/null status) is refused `403 SCHOOL_NOT_FOUND`, at login and on every session check; it cannot be rescued by a
valid subscription. A school without a **subscription** row is still allowed (the unchanged compatibility behaviour; see `src/modules/platform-school/README.md`).

## Migration

`prisma/migrations/20261208090000_add_platform_operations_audit_actions`: seven new `PlatformAuditAction` values and two indexes. No table is rewritten and no column added. Apply it before deploying the code (the code writes the new
values). Rollback notes are in the file header (PostgreSQL cannot drop enum values; leaving them is harmless).

## Known limits

- There is no owner API to delete a school or an administrator, to create an additional administrator, or to edit a school's name or code.
- Audit `search` resolves at most 1000 matching schools.
- Platform health reports the state of this process and its database connection, not of the host.
