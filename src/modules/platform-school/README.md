# Platform schools (owner-controlled school creation)

Only the platform owner creates schools. A school administrator, an unauthenticated caller or an owner request without the console `Origin` cannot. Everything here sits under `/api/platform/`, so
the global guard (see `src/modules/platform-auth/README.md`) authenticates the owner before any handler runs.

## Endpoints

| Method and path | Purpose |
|---|---|
| `POST /api/platform/schools` | create a school, its initial administrator and its subscription (one transaction) |
| `GET /api/platform/schools` | list schools: `search` (name or code), `status` (`ACTIVE`/`SUSPENDED`), `subscriptionStatus` (`TRIAL`/`ACTIVE`/`EXPIRED`/`CANCELLED`/`SUSPENDED`/`NONE`), `limit` (1-200, default 50), `offset` |
| `GET /api/platform/schools/:id` | one school: subscription, computed access verdict, its administrators and recent audit events |

Suspension, subscription management, administrator management, analytics, the audit log and health are in `src/modules/platform-operations/README.md`. There is deliberately no revenue or invoice API: no payment integration exists.

## Creating a school

Request (strict: an unknown field, including `id` or `schoolId`, is a 400; the backend generates the UUID):

```json
{
  "schoolName": "Riverside Secondary School",
  "shortCode": "RIVERSIDE-01",
  "schoolType": "SECONDARY",
  "adminName": "A. Principal",
  "adminEmail": "principal@riverside.example",
  "subscriptionPlan": "STANDARD",
  "subscriptionStatus": "TRIAL",
  "subscriptionStartDate": "2027-01-01",
  "subscriptionEndDate": "2027-12-31"
}
```

`adminEmail` is **required** (school login is school id + email; there is no other login mechanism). `subscriptionStatus` is optional (`TRIAL` or `ACTIVE`, default `ACTIVE`).
Dates are calendar days (UTC); the end may not precede the start or already be in the past. The plan is a free identifier, not a price list.

`201` response (the only time the password is ever shown; `Cache-Control: no-store`):

```json
{ "success": true, "data": {
  "schoolId": "…uuid…", "schoolName": "…", "schoolCode": "RIVERSIDE-01",
  "adminId": "…uuid…", "adminName": "…", "adminEmail": "principal@riverside.example",
  "temporaryPassword": "…24 characters…", "mustChangePassword": true,
  "subscription": { "plan": "STANDARD", "status": "TRIAL", "startDate": "2027-01-01", "endDate": "2027-12-31" }
} }
```

Errors: `400` validation, `401` no owner session, `403` wrong or missing `Origin`, `409` the code already exists.

### What happens in the transaction

`School` -> initial `Admin` (`mustChangePassword = true`) -> `SchoolSubscription` -> four audit events (`SCHOOL_CREATED`, `SCHOOL_ADMIN_CREATED`, `TEMP_CREDENTIALS_ISSUED`, `SUBSCRIPTION_INITIALIZED`).
If any step fails, nothing remains. No setup token is created, so the public first-admin registration cannot add a second administrator through this school.

### The temporary password

`crypto.randomInt` over a 56-symbol alphabet (no `0/O/1/l/I`), 24 characters, about 139 bits, with at least one upper-case letter, lower-case letter and digit, so it satisfies the school password rules.
It is hashed with the existing PBKDF2-SHA512 helper (220,000 iterations). The plaintext is not stored, logged or put in the audit trail, and no list, detail or later API returns it.
A lost password is replaced with `POST /api/platform/schools/:id/admins/:adminId/reset-password` (see the operations README).

## First sign-in and the forced change

The administrator signs in normally. The session works, but the backend allows only `GET /api/admin/me` and `POST /api/admin/change-password`; every other school API answers
`403 {"code":"PASSWORD_CHANGE_REQUIRED"}`. A successful change (`currentPassword`, `newPassword`, `confirmPassword`) clears the flag, records `ADMIN_PASSWORD_CHANGED` and signs out the administrator's other sessions.
A wrong current password is a `400`, not a `401`, because clients treat `401` as "signed out".

## Access enforcement (`src/modules/school-access/`)

One rule, evaluated at login and on every authenticated request: the school must not be `SUSPENDED`, and its subscription, **if it has one**, must be `TRIAL`/`ACTIVE` and within its dates
(plus `SUBSCRIPTION_GRACE_DAYS`). School status and subscription status are independent. Refusals are `403` with a code: `SCHOOL_SUSPENDED`, `SUBSCRIPTION_EXPIRED`, `SUBSCRIPTION_NOT_STARTED`,
`SUBSCRIPTION_CANCELLED`, `SUBSCRIPTION_SUSPENDED`. A wrong password is still the generic `401`, so a refusal reason is shown only to someone who proved the password. No data is deleted.
Schools created before this feature have no subscription row and are **unmetered** (unaffected); a later phase may backfill subscriptions and then fail closed.

### Schools without a `school_subscriptions` row (precise behaviour)

- **Unmetered:** `evaluateSchoolAccess` returns "allowed" for a school whose `subscription` is `null`; only `School.status = SUSPENDED` can refuse it. Existing schools therefore keep logging in and working exactly as before, with no data migration.
- **No elevated access:** the verdict is only ever *allow* or *refuse*; there is no tier, role or quota that a missing row could raise. A missing row grants nothing beyond what every school already had. Authorization is unchanged and still comes from the session's own `schoolId` (every query is scoped by it), not from the subscription.
- **Consequence:** a school without a row can never expire. The owner list shows it as `subscription: null`, access `allowed`, and `subscriptionStatus=NONE` finds it. Also, a school created through the deprecated public route has no row either, so it is unmetered too.
- **Before enforcing for all schools:** (1) decide each existing school's plan, dates and status (a business decision, no default is safe to invent); (2) backfill one `school_subscriptions` row per school in a reviewed, reversible migration or owner-console action, tested on a Neon branch; (3) confirm `subscriptionStatus=NONE` returns nothing; (4) turn off the public route (it creates rows-less schools) and add a creation-time guarantee; (5) then change the rule so a missing row refuses (`SUBSCRIPTION_MISSING`), shipped behind a flag first, with the owner able to grant or extend subscriptions (there is no API for that yet).
A suspension is made with `PATCH /api/platform/schools/:id/suspend` (and undone with `/reactivate`). A missing school RECORD is always refused (`SCHOOL_NOT_FOUND`); only the missing SUBSCRIPTION row is the unmetered compatibility case.

## Migration

`prisma/migrations/20261207090000_add_school_subscription_and_forced_password_change/migration.sql`: additive (new columns with constant defaults, two new tables, enums, CHECK constraints). The header holds the
rollback SQL and the deployment order: **apply the migration before the new code starts** (the new code reads `schools.status` and the admin flags on every request). It has been applied and tested only on the disposable
e2e database. On Neon: take a branch or backup first and run it through the direct (non-pooled) connection.
