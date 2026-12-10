# Staging verification runbook: proxy topology, `TRUST_PROXY` and the Linux solver (Phase 5F)

**Status of this document: a procedure, not a result.** Nothing in it has been run against Vercel, Render or any hosted database. The tools it uses were tested **locally** (loopback sockets, an emulated proxy, synthetic evidence, a local Linux container); that proves the tools work, not what your infrastructure does.

| Local testing (done, repeatable on any machine) | Real staging verification (NOT done, needs the operator and approvals) |
|---|---|
| `npx tsx test-proxy-evidence-tools.ts` (probe guards, no-leak, expiry, collector, analyzer logic on hypothetical topologies) | Deploy the probe as its own staging service, send real requests through the real Vercel to Render path, analyse the real evidence |
| `bash docs/deployment/linux-validation/run.sh ...` (Linux container on this machine) | Run the solver measurement on the actual Render instance size |

Never run any of this against production, and never point the probe or a staging frontend at a production database.

---

## 0. Approvals required before anything is touched (all are changes to remote infrastructure)

| # | Action | Who approves |
|---|---|---|
| A1 | Create a throwaway **staging** Render web service that runs the probe (no database, no secrets except the probe token) | owner |
| A2 | Point a **staging** Vercel deployment of the portal and of the school frontend at that probe service (`PLATFORM_API_URL`, `BACKEND_URL`; the school frontend reads it at **build** time, so it needs a staging rebuild) | owner |
| A3 | A staging backend service and a staging database (disposable; never the production Neon database) for steps 5 and 9 | owner |
| A4 | Making the probe files available to Render (they are uncommitted on this branch: committing/pushing is the owner's decision) | owner |
| A5 | After the evidence is in: choosing a `TRUST_PROXY` value, and any ingress restriction or authenticated hop (section 6 and 6.2 of this runbook) | owner |

## 1. Prepare the staging environment

1. Names that say staging: services `timetable-proxy-probe-staging`, `timetable-backend-staging`; Vercel preview/staging deployments, never the production projects.
2. A random probe token: 32 letters and digits (`openssl rand -hex 16` gives 32 hex digits). Treat it as a secret for the duration of the test; do not paste it into tickets or chat.
3. Note your own public address (`--true-ip`). Look it up yourself; the tools never contact any lookup service.

## 2. Deploy the staging-only probe (diagnostics are off unless explicitly enabled)

The probe is a **standalone** file, [probe-server.mjs](probe-server.mjs). It is not part of the backend: the backend has no diagnostic endpoint, nothing was added to `src/`, and the production service never contains it.

Render service settings (a separate service, plan: the cheapest, region: the same as the backend will use):

- build command: *(none)*; start command: `node docs/deployment/staging-proxy/probe-server.mjs`
- environment: `PROXY_PROBE_ENABLED=yes-this-is-a-staging-environment`, `PROXY_PROBE_TOKEN=<token>`, `PROXY_PROBE_LABEL=staging-1`, `PROXY_PROBE_TTL_MINUTES=60` (1-240)
- health check path: `/health` (answers 200 with no metadata)

What it guarantees (tested): refuses to start without the explicit switch, a 24-64 character token and a label starting with `staging`; answers only a path whose last segment is the token, anything else is a bare 404; reports the TCP peer and the **values** of an allow-listed set of forwarding headers, every other header by **name only** (cookies and authorization headers are never echoed); stops answering after the TTL or 600 answers (it does not exit, so the platform cannot restart it into a fresh window); reads no file, no database, makes no outgoing connection.

## 3. Verify the actual headers and the socket peer

1. In the **staging** Vercel deployments set the backend URL to the probe service for the portal (`PLATFORM_API_URL=https://<probe>.onrender.com`) and the school frontend (`BACKEND_URL=...`, rebuild). Leave `PLATFORM_CLIENT_IP_HEADER` and `PLATFORM_TRUSTED_PROXY_HOPS` **unset** on the portal for the first run (the default the product ships with); a second run with the header configured is a separate experiment.
2. From your machine:
   ```bash
   node docs/deployment/staging-proxy/collect-evidence.mjs --out evidence.json --true-ip <your address> --samples 5 \
     --portal https://<staging portal>/api/platform/<token> \
     --school https://<staging school frontend>/api/<token> \
     --direct https://<probe service>.onrender.com/probe/<token>
   ```
   It sends four scenarios per path (no forwarding header; `X-Forwarded-For: 203.0.113.9`; a two-entry forged value; forged `X-Real-IP`, `Forwarded`, `CF-Connecting-IP`, `True-Client-IP`, `X-Vercel-Forwarded-For`), five samples each. No cookie, no credentials.
3. Cross-check against the **platform log** of the probe service: every answer is also logged as one JSON line (the same metadata, token removed). The probe's own answer and Render's log must agree.
4. Questions this answers: the TCP peer Render presents (`socket.remoteAddress`, and whether it is the same across samples and across the three paths); the complete `X-Forwarded-For` the backend would receive; whether Vercel overwrites, appends or preserves a forged value (the `forwarding` classification in the report); whether the portal forwards any browser-controlled header (it should not: it rebuilds its headers; `otherHeaderNames` shows what actually arrives); whether the school frontend's rewrite reaches the backend by a different path than the portal's Route Handler (compare the peers, the headers and the entry counts); whether anything else sits in the path (`via`, `cf-*`, `x-vercel-*` names; an unexpected `cf-connecting-ip` or `rndr-id` header tells you what an extra layer adds).
5. Optional experiment (the school frontend cannot be changed by this phase): whether a header set in the school frontend's `proxy.ts` survives an **external rewrite**. Public Next.js 16 documentation covers forwarding request headers to pages and routes (`NextResponse.next({ request: { headers } })`); it does not state that an external rewrite target receives them. UNVERIFIED: if an authenticated hop is wanted for the school frontend (section 6.2), test it with this probe first (`otherHeaderNames` will show a test header).

## 4. Verify direct reachability of the backend

The `--direct` path of step 3 *is* the test that the Render hostname answers without Vercel. Also check, from a machine that is not on the Vercel network:

- the plain `https://<service>.onrender.com` host, every custom domain attached to the service, and `http://` (a redirect is expected, a plain answer is not);
- whether `GET /health` and `GET /health/ready` answer (they are meant to);
- whether a protected route (`GET /api/admin/me`) answers `401` directly. Direct reachability is **expected** unless an ingress restriction exists; the question is what an anonymous caller can do (section 6.1).

## 5. Validate the rate-limit client identity (staging backend, staging database)

Only after step 3. Deploy the real backend to the **staging** service with `NODE_ENV=production`, a staging database and `TRUST_PROXY` **unset**, then follow `docs/rate-limiting-and-proxy-trust.md` section 4 (the 11-failed-owner-logins procedure) through (a) the portal, (b) the school frontend, (c) directly. With `TRUST_PROXY` unset the expected result is: the 11th failed login from any source is `429`, and the first attempt from a *different* real address is also `429` (one shared bucket): that is the documented, safe, degraded behaviour. Do not change `TRUST_PROXY` to make a test pass.

## 6. Determine the `TRUST_PROXY` configuration

```bash
npx tsx docs/deployment/staging-proxy/analyze-evidence.ts evidence.json
```

The analyzer feeds the observed socket peers and `X-Forwarded-For` strings through the backend's **own** `parseTrustProxy`, a real Fastify instance and the real rate-limit key (`clientKey`) for `unset`, 1, 2 and 3 hops and (when there are few, stable peers) an explicit address list. For each path it reports the address the rate limits would see for an honest request and for forged ones. **It selects nothing.**

Decision rules (apply them to the report, not to a guess):

| Observation | Meaning for the setting |
|---|---|
| A candidate is `UNSAFE_SPOOFABLE` on **any** path, including `direct` | That candidate is forbidden. A hop count is valid only if **every** path to the backend crosses exactly that many trusted hops; a path that skips one lets the caller write the address. |
| Direct path reachable and the platform appends (does not strip) a forged value | No hop count is safe on that service unless direct access is closed (6.2). |
| Socket peer differs between samples / paths, or no documented stable range | An explicit address list cannot be written. |
| Any path not reachable by the probe, not measured, or measured fewer than 5 times | **UNVERIFIED.** Keep `TRUST_PROXY` unset. |
| Only `unset` is safe | Keep it unset; accept one shared bucket per platform address (see `docs/deployment-readiness.md` section 2.2 for the owner-login lock-out consequence). |
| A candidate is `SAFE_ACCURATE` on every path | A **candidate**, reported for the owner's decision (A5). It stays valid only while the topology and the providers' behaviour do not change: record the evidence, the date and a re-test trigger (any change to Vercel, Render, a CDN or the domain layout). |

### 6.1 Direct access: what must hold whatever you choose

See `docs/deployment-readiness.md` section 12. In short: school authentication, owner authentication and the rate limits remain safe against a direct caller (a session is required for everything except the listed public routes; the owner login is limited), but **Origin validation is not a barrier to a direct caller** (a non-browser client simply sends the header), and with `TRUST_PROXY` unset the per-address limits become one shared bucket that a direct caller can exhaust.

### 6.2 Network changes that need approval (A5), in order of preference

1. **Closed ingress.** Make the backend reachable only from your Vercel layer (platform network or IP restriction features, if your plans offer them: UNVERIFIED for this account).
2. **Authenticated hop.** The Vercel layer adds a secret header, the backend refuses (404) anything without it except the two health paths, and only then reads the forwarded address from what that layer wrote. Needs code on both sides and for the school frontend a way to add a header to the rewrite (see step 3.5). Not implemented.
3. Do nothing and keep the shared bucket (the default today).

## 7. Linux solver validation

**Local (done in Phase 5F, repeatable):**
```bash
bash docs/deployment/linux-validation/run.sh build        # clean context; no .env is ever sent to the Docker daemon
bash docs/deployment/linux-validation/run.sh unittests    # 228 solver tests, a few minutes
bash docs/deployment/linux-validation/run.sh nodetests    # SolverClient (spawn, time limit, kill) against the real solver
bash docs/deployment/linux-validation/run.sh measure      # golden 50-section and 100-section solves, workers and resource limits
```

**On the staging instance (not done):** in a shell on the staging backend service (after its build created the venv), with **no database variable involved** (the script touches none):
```bash
solver/.venv/bin/python docs/deployment/linux-validation/measure_solve.py s50_5d7p 30 2
solver/.venv/bin/python docs/deployment/linux-validation/measure_solve.py s50_5d7p 30 4
solver/.venv/bin/python docs/deployment/linux-validation/measure_solve.py synthetic:100 120 2
cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max   # what limits the instance really has (may not exist on that platform)
node -e "const os=require('os');console.log(os.availableParallelism(), os.totalmem()/2**30, process.constrainedMemory()/2**30)"
```
Compare with the local table in `docs/deployment-readiness.md` section 13, then set `SOLVER_WORKERS` and `SOLVER_MAX_CONCURRENT_RUNS` explicitly from the instance's real CPU and memory. Then run one real generation through the API on staging.

## 8. Disable and remove the temporary diagnostics

1. Delete the probe service (do not merely stop it); revoke the token (it was throwaway: never reuse it).
2. Restore the staging Vercel deployments' backend URL to the staging backend (or delete the staging deployments); rebuild the school frontend staging deployment.
3. Confirm `https://<probe>/probe/<token>` no longer answers.
4. Delete `evidence.json` after the result is recorded in step 10 (it holds addresses, including yours).

## 9. Verify normal authentication and generation on staging

School login (wrong password `401`, right password signs in), owner login through the portal, forced password change flow (blocked by backend/portal gap B4 until the portal has the screen), `GET /health` 200, `GET /health/ready` 200, one timetable generation end to end, `GET /api/platform/health` shows the solver healthy.

## 10. Record the evidence and the approvals

Keep, with date and who ran it: the `evidence.json` summary (peers, forwarding classification per path), the analyzer report, the Render log excerpt for the same probe ids, the answers to step 4, the decision (value or "unset") with the owner's approval (A5), the solver measurements from the real instance and the values chosen for `SOLVER_WORKERS` / `SOLVER_MAX_CONCURRENT_RUNS`, and the re-test triggers.
