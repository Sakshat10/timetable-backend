# Platform schools (owner-controlled school creation)

Only the platform owner creates schools. A school administrator, an unauthenticated caller or an owner request without the console `Origin` cannot. Everything here sits under `/api/platform/`, so
the global guard (see `src/modules/platform-auth/README.md`) authenticates the owner before any handler runs.

## Endpoints

| Method and path | Purpose |
|---|---|
| `POST /api/platform/schools` | create a school, its subscription and its one-time administrator registration code (one transaction) |
| `GET /api/platform/schools/:id/registration-invitation` | the school's registration invitation status (never the code) |
| `POST /api/platform/schools/:id/registration-invitation` | generate a new one-time registration code (shown once) |
| `POST /api/platform/schools/:id/registration-invitation/revoke` | revoke the pending code |
| `GET /api/platform/schools` | list schools: `search` (name or code), `status` (`ACTIVE`/`SUSPENDED`), `subscriptionStatus` (`TRIAL`/`ACTIVE`/`EXPIRED`/`CANCELLED`/`SUSPENDED`/`NONE`), `limit` (1-200, default 50), `offset` |
| `GET /api/platform/schools/:id` | one school: subscription, computed access verdict, its administrators and recent audit events |

Suspension, subscription management, administrator management, analytics, the audit log and health are in `src/modules/platform-operations/README.md`. There is deliberately no revenue or invoice API: no payment integration exists.

## Creating a school

Request (strict: an unknown field, including `id`, `schoolId`, `adminName` or `adminEmail`, is a 400; the backend generates the UUID):

```json
{
  "schoolName": "Riverside Secondary School",
  "shortCode": "RIVERSIDE-01",
  "schoolType": "SECONDARY",
  "subscriptionPlan": "STANDARD",
  "subscriptionStatus": "TRIAL",
  "subscriptionStartDate": "2027-01-01",
  "subscriptionEndDate": "2027-12-31"
}
```

`subscriptionStatus` is optional (`TRIAL` or `ACTIVE`, default `ACTIVE`). Dates are calendar days (UTC); the end may not precede the start or already be in the past. The plan is a free
identifier, not a price list. **No administrator is created**: the school's first administrator registers with the code below.

`201` response (the only time the code is ever shown; `Cache-Control: no-store`):

```json
{ "success": true, "data": {
  "schoolId": "…uuid…", "schoolName": "…", "schoolCode": "RIVERSIDE-01", "schoolType": "SECONDARY",
  "subscription": { "plan": "STANDARD", "status": "TRIAL", "startDate": "2027-01-01", "endDate": "2027-12-31" },
  "registrationInvitation": {
    "schoolId": "…uuid…", "status": "PENDING", "registrationCode": "stk_…43 characters…",
    "createdAt": "…", "expiresAt": "…", "consumedAt": null, "revokedAt": null, "adminCount": 0, "canGenerate": false
  }
} }
```

Errors: `400` validation, `401` no owner session, `403` wrong or missing `Origin`, `409` the code already exists.

### What happens in the transaction

`School` -> `SchoolSubscription` -> registration invitation (`school_setup_tokens` row: the SHA-256 hash of the code) -> three audit events (`SCHOOL_CREATED`,
`SUBSCRIPTION_INITIALIZED`, `REGISTRATION_INVITATION_CREATED`). If any step fails, nothing remains.

## Registration invitations (one-time codes)

The school's first administrator registers on the school app with **School ID + registration code + email + password** (`POST /api/admin/register`, see
`src/modules/admin/README.md`), then signs in normally. They chose their own password, so there is no forced change (`mustChangePassword: false`).

* **The code:** `stk_` + 32 bytes of `crypto.randomBytes` in base64url (256 bits). Only its SHA-256 hash is stored (a full-entropy secret needs no slow KDF; lookup is by hash). It is returned
  exactly once (`Cache-Control: no-store`), never logged, never in the audit trail (the writer refuses credential-like keys) and never returned by any read.
* **One per school:** the `school_setup_tokens` row is UNIQUE per school, so there are never two usable codes. Status: `PENDING` (usable), `CONSUMED`, `REVOKED`, `EXPIRED`, or `NONE`.
* **Lifetime:** `SETUP_TOKEN_TTL_HOURS` (default 24, at most 168).
* **Generate** (`POST …/registration-invitation`, no body, `201`): refused while a code is `PENDING` (`409 INVITATION_PENDING`: revoke first) and for a school that already has an administrator
  (`409 SCHOOL_HAS_ADMIN`: an invitation only registers the first one; that administrator adds others with `POST /api/admins`). A revoked, expired or consumed code is replaced
  (`REGISTRATION_INVITATION_REGENERATED`; the first ever is `REGISTRATION_INVITATION_CREATED`). It locks the school's row (`SELECT … FOR UPDATE`) and counts administrators after
  writing, so it can never issue a code to a school whose registration is committing at the same moment.
* **Revoke** (`POST …/registration-invitation/revoke`, no body, `200`): one conditional `UPDATE` of an unused, unrevoked, unexpired row (`409 NO_PENDING_INVITATION` otherwise). Audit
  `REGISTRATION_INVITATION_REVOKED`.
* **Status** (`GET …/registration-invitation`): status, dates, `adminCount`, `canGenerate`. Never the code or the hash.
* Rate limits: generate and revoke share `owner-invitation` (20 an hour per owner); the read uses `owner-read`.

Registration claims the code with one atomic conditional `UPDATE … RETURNING` bound to the school (unconsumed, unrevoked, unexpired), in the same transaction as the administrator's
creation: two simultaneous registrations with one code can never both succeed. Every invalid case (unknown school, wrong code, another school's code, expired, revoked, used) is the
same `401`; a suspended school or a subscription that does not permit access is `403` with its code, but only after the code is proven, and the claim is rolled back so the code
still works once access is restored.

### Replaced: the temporary-password initial administrator

Until 2026-12-11 this route created the initial administrator itself with a generated temporary password (`mustChangePassword: true`). That is gone: existing administrators created
that way are unchanged (they keep their accounts and, if they have not changed it yet, their forced change). Temporary passwords are now issued only by the owner's
`POST /api/platform/schools/:id/admins/:adminId/reset-password` (see the operations README), with the same generator (`crypto.randomInt`, 24 characters, about 139 bits) and the same
forced change below.

## Temporary passwords and the forced change

An administrator whose password the owner reset signs in normally with it. The session works, but the backend allows only `GET /api/admin/me` and `POST /api/admin/change-password`; every other school API answers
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
