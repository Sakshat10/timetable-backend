# Login rate limiting and proxy trust

Audience: whoever deploys or operates the backend. This document explains how the platform owner login is protected against guessing, how the backend decides
which client address a request came from, and exactly what has to be verified about the real deployment before `TRUST_PROXY` is set in production.

**Status: nothing here has been verified against the real Vercel → Render deployment.** Everything below that is called "verified" was verified locally with
in-memory counters and simulated peers (see "Tests"). The real network path is a checklist item, not a fact.

## 1. Two kinds of traffic

| | School users (admins, teachers) | Platform owner |
|---|---|---|
| Who calls the backend | the user's browser, directly | the **portal's server** (the Next.js app proxies `/api/platform/*`); the owner's browser never calls the backend |
| What the backend's TCP peer is | the last proxy in front of the backend (or the browser, if there is no proxy) | the same, but the traffic that arrives is **the portal's**, from egress addresses the portal's host chooses |
| Who can supply the client address | only a proxy the operator trusts (`TRUST_PROXY`) | the portal, **only if** it is configured to forward one **and** the backend trusts the hop it arrives through |
| Login endpoint | `POST /api/admin/login` | `POST /api/platform/auth/login` |
| Counters | `login-ip:*`, `login-account:*` | `owner-login-ip:*`, `owner-login-account:*` |

The two limiters share nothing: different counter namespaces (the namespace is also the hash purpose, so the same address or email hashes to a different key),
different limits and different rules (section 2). A flood against one can never use up the other's allowance. This is tested (`test-owner-login-throttle.ts`,
`test-proxy-trust.ts`).

## 2. Owner login throttle (`src/middleware/owner-login-throttle.ts`)

Two protections, in this order, both backed by the shared PostgreSQL counters (so they hold across API instances):

1. **Address gate, before anything is verified.** Each request reserves one unit of its client address's failure allowance (10 per 15 minutes) in one atomic
   statement. Past the limit the request is answered `429` + `Retry-After` immediately: no password is looked at, no account is looked up, no PBKDF2 runs. A
   **correct password cannot bypass a block**, and the `429` is identical whatever was sent, so it reveals nothing about any account. A successful login gives its
   unit back, so only failures (and requests still in flight) use the allowance. The window is **fixed**: it starts at the first unit and ends 15 minutes later no
   matter what, and blocked requests do not extend it. A block always expires on its own.
2. **Account delay, reserved before the password is verified.** Once the body is valid the attempt reserves one unit on the account (the normalized email only)
   and waits before verifying: the first 3 attempts are free, then 1 s, 2 s, 4 s and 8 s at most. Because the reservation is atomic and made *before* the wait,
   a burst of parallel guesses cannot all be verified at once (the earlier design counted failures only *after* verifying, so a parallel burst was fully verified
   before any delay existed). Requests blocked by the address gate never reach this step, so an attacker's blocked requests do not raise the account's counter.

Properties, each covered by a test:

- No permanent lock-out. The account step never refuses, the delay is bounded (8 s), the counter expires with its window and a correct password signs in
  whatever the counter says and clears it. The address block is temporary (one fixed window).
- No account enumeration. The account key does not depend on whether the account exists; an unknown email earns the same counter, the same delays and the same
  `401` body as a wrong password (and the service already runs a dummy PBKDF2 for unknown emails).
- Fail closed. If the shared store errors, times out or is overloaded, the request gets `503` **before** any password is verified, even a correct one; an
  address unit that was already reserved is given back. Bookkeeping *after* a verdict (giving a unit back, clearing the counter) is logged and never changes
  that login's outcome.
- Invalid bodies (`400`) are not authentication failures and give their units back.
- School users are unaffected. The school login keeps its own behaviour on purpose: it still **verifies** a request from an address past its limit, so an
  attacker who shares a NAT with a school cannot stop that school's admins signing in. The owner login does not need that exception (one account, no population
  behind an address), so it uses the strict order above.

### Trade-offs and remaining limits (owner login)

- **The gate is only as good as the client address.** If the backend sees one address for everybody (no `TRUST_PROXY` behind a proxy, or a portal that forwards no
  address), ten failures from *anyone* use up the one shared allowance and the real owner is refused (`429`) for the rest of that 15-minute window. It fails
  safe (it can block, never bypass) and it is temporary, but it is a denial of service on owner sign-in that any visitor can trigger. This is what section 4 is
  about.
- **A flood spread over many addresses** is limited only by the 8 s account delay (and by the PBKDF2 cost). There is no CAPTCHA, no multi-factor authentication
  and no alerting. Mitigations outside this code: an edge/WAF rate limit in front of the portal, a long random owner password (the CLI enforces a minimum
  length and character classes), and monitoring `429`/`503` counts on `/api/platform/auth/login`.
- **A fixed window admits up to twice the limit across a window boundary** (the documented trade-off of the store).
- **A hung database** is bounded by the store's own timeout (3 s) and in-flight cap; the request fails closed (`503`).
- An attacker who keeps the account counter high can make the owner **wait** up to 8 s per sign-in. They cannot stop it.

### Other owner operations (Phase 5D)

Everything else the signed-in owner does (school creation, suspension, subscription changes, administrator state and password resets, the owner's own password change, reads) is limited **per owner account**, not per address, in its own `owner-*` namespaces (`src/middleware/owner-rate-limits.ts`). Thresholds and operational impact: `docs/owner-security-operations.md`, section 7. They do not depend on `TRUST_PROXY`.

## 3. How the backend decides the client address

`request.ip` is what every IP-keyed limit uses (`ipIdentity`: IPv4-mapped IPv6 folded to IPv4, an IPv6 client limited as its /64).

- **Default (`TRUST_PROXY` unset or `false`)**: `request.ip` is the TCP peer. Every forwarding header is ignored: `X-Forwarded-For`, `X-Real-IP`, `Forwarded`,
  `CF-Connecting-IP`, `True-Client-IP`, `X-Vercel-Forwarded-For` and all the rest. This is correct only when clients reach the backend directly.
- **Explicit addresses (`TRUST_PROXY=10.0.0.1,10.0.0.0/8,loopback,…`)**: `X-Forwarded-For` is believed **only when the TCP peer is one of those addresses**; the
  client is then the first address, reading from the right, that is *not* trusted. Entries to the left of it are client-supplied and ignored, so a client
  cannot choose its own address by writing the header. Any other peer is treated as the client and its headers are ignored.
- **Hop count (`TRUST_PROXY=1..10`)**: trusts "the socket peer and the next *n−1* entries from the right". It is safe **only if every request path to the
  backend crosses exactly *n* trusted proxy hops and the backend cannot be reached any other way.** A client that reaches the backend without crossing the
  proxy *is* the trusted peer and can write the header itself (this is tested and documented as a known limit). Two paths with different hop counts (for
  example browsers → platform router → backend, and portal server → platform router → backend) cannot both be described by one number. Prefer explicit
  addresses when they are stable.

Only `X-Forwarded-For` is ever read. The backend never trusts an address header because of its *name*.

### Refused at startup (fail closed)

The server will not start with: `true`, `*`, any `/0` range, any IPv4 range wider than `/8`, any IPv6 range wider than `/7`, an IPv4-mapped range wider than a
`/8`, the unspecified addresses `0.0.0.0` / `::`, hop counts outside 1–10, and malformed values. **Never set `TRUST_PROXY` to `true`, `*` or `0.0.0.0/0`.** They
would let any client choose its own address, which defeats every IP-based limit including the owner login gate. Error messages never echo the value.

At startup the backend logs what it understood (never an address). Outside development and test it also **warns** when `TRUST_PROXY` is unset ("every client
behind a proxy shares one allowance") and when it is a hop count (the topology caveat above).

### What the portal contributes (reference only, not changed here)

The portal's proxy (`timetable-admin`, `docs/owner-auth-proxy.md`) never copies a browser-supplied `X-Forwarded-For`, `X-Real-IP` or `Forwarded`. It forwards
**one** address, as a single `X-Forwarded-For` entry, **only** when its operator names the header the hosting platform sets itself
(`PLATFORM_CLIENT_IP_HEADER`, for example `x-vercel-forwarded-for` on Vercel). With nothing configured it forwards nothing, and the backend sees the portal's
own egress address for every owner sign-in. For the backend to *use* a forwarded address it must trust the hop the portal's traffic arrives through
(`TRUST_PROXY`); either side alone has no effect.

## 4. Verify these facts about the real deployment before setting `TRUST_PROXY`

Do not copy a value from this document or from the platform's marketing pages; measure it on a staging deployment that has the same topology as production.

1. **Is the backend reachable by any path that skips the trusted proxy?** The platform's default hostname, a second custom domain, an internal service URL, a
   preview or admin port. If yes, a hop count is unsafe and explicit addresses must be used (or the extra path closed).
2. **How many proxy hops sit in front of the backend for each kind of traffic?** (a) a school user's browser → backend; (b) the portal's server → backend. List
   every hop: CDN, platform router, load balancer, the portal host's own egress proxy. Are (a) and (b) the same number?
3. **What does the *last* proxy do to `X-Forwarded-For`?** Appends the address it saw (then entries to the left are client-controlled and must be ignored),
   overwrites any inbound value, or leaves it alone. Does it strip client-supplied `X-Forwarded-For`, `X-Real-IP` and `Forwarded` before the backend sees them?
4. **What address does the backend see as the TCP peer** (set `TRUST_PROXY` unset on staging and log or test `request.ip` for a request you send)? Is that
   address or range **stable**? Private platform-internal ranges often are; a serverless host's public egress addresses (for example Vercel's) generally are
   **not**, so they cannot be trusted by address.
5. **Does the portal's host set a client-address header you can name** (`PLATFORM_CLIENT_IP_HEADER`), and is it overwritten by the platform (not merely appended
   to)? That is a portal-side setting; the backend must then trust the portal's hop.
6. **IPv4 versus IPv6.** Does the proxy talk to the backend over IPv6, and are client addresses IPv4-mapped? (The limiter folds mapped addresses and buckets IPv6
   by /64.)
7. **Spoofing test from outside, on staging**, once a value is chosen: send 11 failed owner logins from one known address, each with a different
   `X-Forwarded-For` / `X-Real-IP` value, then a correct one. Expected: the 11th and the correct one are `429`. Then repeat from a *second* real address: its first
   attempt must be answered `401`, not `429` (per-client buckets), proving the proxy hop is not collapsing everyone into one bucket.

If (4) or (5) cannot be satisfied (no stable range to trust and no platform header the portal can forward safely), do **not** weaken the trust setting. The honest
options are: accept one shared bucket for the owner login (it fails safe, with the denial-of-service limit in section 2), or add an authenticated channel between
the portal and the backend (for example a shared secret that proves the forwarded address came from the portal). The latter needs changes on both sides and is
**not implemented**.

## 5. Tests

DB-free (safe anywhere; they point `DATABASE_URL` at a closed port):

    npx tsx test-owner-login-throttle.ts      # owner throttle: ordering, parallelism, expiry, outage, independence, privacy
    npx tsx test-proxy-trust.ts               # TRUST_PROXY parsing, posture, forwarded-header spoofing against the owner login
    npx tsx test-deployment-config.ts         # startup posture: DATABASE_URL, NODE_ENV, TRUST_PROXY and .env.example consistency
    npx tsx test-security-hardening.ts        # generic request.ip behaviour and parsing (existing)

Disposable database only (through the harness, which proves the database identity first):

    E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-login-throttle.ts
    E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-platform-owner-auth.ts
    E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-owner-rate-limits.ts

## 6. Database-writing test scripts and the disposable-database guard

A test script that writes to a database must start with `import './test-fixtures/require-disposable-db.js'` (before `dotenv/config`). It refuses to run (exit 2,
before any connection) unless `DATABASE_URL` is present in the process environment, is a PostgreSQL URL on `localhost`, `127.0.0.1` or `::1` with no query string and
no password, names exactly `timetable_dashboard_e2e_test`, and the server then proves it is that database (name, local server, identity marker written by
`e2e.sh create`). It never reads `.env` and never falls back to another database. The rules live in `e2e/dashboard/lib/guard.ts` and are reused, not copied.
Negative tests: `test-disposable-db-guard.ts`.
