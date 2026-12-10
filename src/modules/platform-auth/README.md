# Platform owner authentication

The platform owner is the operator of the whole SaaS. It is a **separate identity** from a school administrator: its own tables, session cookie and routes. A school admin can never use
platform routes and the owner can never use school routes. `Admin` has no role and `Admin.schoolId` stays required.

## Endpoints (all under `/api/platform/auth`)

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /login` | public, rate-limited | `{email, password}` -> owner profile + owner cookie |
| `POST /logout` | owner session | revokes this session, clears the cookie |
| `GET /me` | owner session | `{id, email, name, mustChangePassword}` |
| `POST /change-password` | owner session, rate-limited | `{currentPassword, newPassword}`: verifies the current password, applies the owner policy, **revokes every owner session including this one** (sign in again) |

There is no registration endpoint and no public password reset. Owners are created only with `npm run owner:create` (see below); recovery, deactivation and session revocation are operator commands (`npm run owner:manage`), never HTTP routes. A session whose owner has `mustChangePassword` (after `recover`) can reach only `/me`, `/change-password` and `/logout`; everything else is `403 PASSWORD_CHANGE_REQUIRED`. Every login, failed login, logout, creation, password change and operator action is audited. All of it, the rate limits on owner operations, the append-only audit table and the health endpoints: `docs/owner-security-operations.md`.

## Session and cookie

- Cookie `__Host-owner_session` in production (HttpOnly, Secure, SameSite=Strict, Path=/, no Domain, Max-Age 8 h); `owner_session` (SameSite=Lax, not Secure) in development and test, because browsers refuse `__Host-` over http.
- The token is 32 random bytes (64 hex). Only its SHA-256 hash is stored (`platform_owner_sessions.tokenHash`). The session expires 8 hours after login (absolute). Logout sets `revokedAt`. An inactive owner's sessions stop working immediately.
- The token is never in a response body, a URL or localStorage.

## Route protection (`src/app.ts`, `src/middleware/platform-owner-auth.middleware.ts`)

The global guard decides from the route's own pattern: anything under `/api/platform/` is owner-authenticated by default; the single public entry is the literal `POST /api/platform/auth/login`. There is no flag a route can set to skip it.
The owner guard reads only the owner cookie and sets `request.owner`; it never sets `request.admin`. The school guard never runs for platform routes.

## Same-origin and CORS

`PLATFORM_ADMIN_URL` is the origin of the owner console. Every POST/PUT/PATCH/DELETE under `/api/platform/` (including login) must carry `Origin` equal to it, else 403. CORS for these paths answers only that origin; the school API answers only `FRONTEND_URL`.
Unset in production: owner mutations are refused until it is set.

## Rate limiting

`ownerLoginThrottle` (`src/middleware/owner-login-throttle.ts`): shared PostgreSQL counters in their own namespaces (`owner-login-ip`, `owner-login-account`), separate from the school login. A client address with 10 FAILED attempts in 15 minutes is refused `429` + `Retry-After` **before any password is verified, even a correct one** (fixed window: it expires on its own and blocked requests never extend it). Each valid attempt also reserves a unit on the account (normalized email) **before** verification and waits a bounded progressive delay (3 free, then 1/2/4 s, 8 s at most), so parallel guesses cannot all be verified at once; it never refuses, never locks and a correct password signs in. Unknown emails earn identical counters, delays and `401` bodies. If the counter store is unavailable the login fails closed with `503` before verification. Design, trade-offs and limits (shared egress address, no MFA): `docs/rate-limiting-and-proxy-trust.md`.

## Creating an owner

    npm run owner:create          # prompts for name, email, password (hidden, asked twice)

The password must have at least 12 characters with an uppercase letter, a lowercase letter and a digit. It is never accepted as an argument. With no terminal attached, name, email and password may be piped on stdin, one per line. The command uses the process's `DATABASE_URL`: check it points at the intended database. Exit codes: 0 created, 2 invalid input, 3 email already an owner, 1 failure.
