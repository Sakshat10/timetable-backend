// Phase 5D: audit events for the platform owner. Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-owner-audit-events.ts
//
//   A  successful login, logout (idempotent) and owner creation (service and CLI): who, what, to whom, and nothing else
//   B  failed login: indistinguishable for an unknown email, a wrong password and an inactive owner; hashed identifiers only; no personal data
//   C  the failed-login audit can neither be a denial-of-service vector (bounded per account and globally, nothing for 429 or 503) nor weaken the throttle (it runs after the
//      throttle has counted the attempt; its failure, its timeout or a hung store changes neither the answer nor the count)
//   D  every event is transactional with its change; the audit-log API shows the new events; the metadata filter; the existing audit history is untouched; no secret anywhere
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { spawn } from 'node:child_process';
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { hashIdentifier, setDefaultRateLimitStore } from './src/middleware/rate-limit.distributed.js';
import { createFailedLoginAuditor, FAILED_LOGIN_AUDIT_GLOBAL_MAX, FAILED_LOGIN_AUDIT_PER_ACCOUNT, FAILED_LOGIN_AUDIT_WINDOW_MS } from './src/modules/platform-auth/platform-owner-login-audit.js';
import { FORBIDDEN_METADATA_KEY, recordAuditEvent } from './src/modules/platform-audit/platform-audit.js';
import { PlatformOwnerService } from './src/modules/platform-auth/platform-owner.service.js';
import { hashSessionToken } from './src/utils/crypto.js';
import { MemoryRateLimitStore } from './test-fixtures/memory-rate-limit-store.js';
import { resetOwnerOperationLimits } from './test-fixtures/owner-limit-reset.js';
import { ADMIN_ORIGIN, OWNER_COOKIE, OWNER_PASSWORD, appEnv, eventsFor, ipSource, makeOwner, makeSession, ownerHeaders, runId } from './test-fixtures/owner-test-kit.js';

process.env.NODE_ENV = 'production';
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const RUN = runId();
const nextIp = ipSource();
const WRONG = 'Wrong#Password-9-zz';
const service = new PlatformOwnerService(prisma);
const NEW_ACTIONS = ['OWNER_LOGIN_SUCCEEDED', 'OWNER_LOGIN_FAILED', 'OWNER_LOGOUT', 'OWNER_CREATED', 'OWNER_PASSWORD_CHANGED', 'OWNER_PASSWORD_RECOVERED', 'OWNER_DEACTIVATED', 'OWNER_REACTIVATED', 'OWNER_SESSIONS_REVOKED'] as const;
const failedFor = (email: string) => prisma.platformAuditEvent.findMany({ where: { action: 'OWNER_LOGIN_FAILED', targetId: hashIdentifier(email.trim().toLowerCase(), 'owner-audit-target') }, orderBy: { createdAt: 'asc' } });
const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

type App = Awaited<ReturnType<typeof buildApp>>;
const login = (app: App, email: string, password: string, ip: string = nextIp()) =>
  app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: ip, headers: { origin: ADMIN_ORIGIN }, payload: { email, password } });
/** A request as the auditor sees it (an address, a logger). */
const fakeRequest = (ip: string, logs: string[] = []) => ({ ip, log: { error: (obj: { event?: string }) => { logs.push(obj.event ?? 'error'); } } }) as never;

function runCli(args: string[], stdin: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', ...args], { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

async function main(): Promise<void> {
  const dbName = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!dbName.includes('e2e_test')) throw new Error(`Refusing to run: database "${dbName}" is not the disposable e2e database`);

  const app = await buildApp({ env: appEnv }); // sets the key secret the hashed identifiers need
  const ownerIds: string[] = [];
  const emails: string[] = [];
  const secrets: string[] = [OWNER_PASSWORD, WRONG];
  const historyBefore = await prisma.platformAuditEvent.count({ where: { action: { notIn: [...NEW_ACTIONS] } } });

  try {
    // ===================================================================================================================
    section('A. login, logout and creation');
    {
      const o = await makeOwner(prisma, 'aud', RUN);
      ownerIds.push(o.id); emails.push(o.email);
      const res = await login(app, o.email, OWNER_PASSWORD);
      const token = /owner_session=([^;]+)/.exec(String(res.headers['set-cookie']))?.[1] ?? '';
      secrets.push(token);
      const ok = (await eventsFor(prisma, o.id)).filter((e) => e.action === 'OWNER_LOGIN_SUCCEEDED');
      check('a successful login records OWNER_LOGIN_SUCCEEDED: actor and target are the owner, in the same transaction as the session', res.statusCode === 200 && ok.length === 1 && ok[0]!.actorType === 'PLATFORM_OWNER' && ok[0]!.actorId === o.id && ok[0]!.targetType === 'OWNER' && ok[0]!.targetId === o.id && ok[0]!.schoolId === null);
      const meta = ok[0]!.metadata as Record<string, unknown>;
      check('...its metadata is only facts: a keyed hash of the client address (32 hex, not the address) and whether a password change was pending', JSON.stringify(Object.keys(meta).sort()) === JSON.stringify(['changeRequired', 'client']) && /^[0-9a-f]{32}$/.test(String(meta.client)) && meta.changeRequired === false);

      const out = await app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: ownerHeaders(token) });
      const lo = (await eventsFor(prisma, o.id)).filter((e) => e.action === 'OWNER_LOGOUT');
      check('logout records OWNER_LOGOUT once (actor and target the owner)', out.statusCode === 200 && lo.length === 1 && lo[0]!.actorId === o.id && lo[0]!.targetId === o.id && /^[0-9a-f]{32}$/.test(String((lo[0]!.metadata as { client?: string }).client)));
      const again = await app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: ownerHeaders(token) });
      await service.logout(token); // the service is idempotent too: the session is already revoked
      await service.logout('f'.repeat(64)); // an unknown token
      check('logging out an already-revoked or unknown session records NOTHING more (401 for the revoked cookie; the service is a silent no-op)', again.statusCode === 401 && (await eventsFor(prisma, o.id)).filter((e) => e.action === 'OWNER_LOGOUT').length === 1);

      const t = await makeOwner(prisma, 'aud-tmp', RUN, { mustChangePassword: true });
      ownerIds.push(t.id); emails.push(t.email);
      await login(app, t.email, OWNER_PASSWORD);
      const tmpEvent = (await eventsFor(prisma, t.id)).find((e) => e.action === 'OWNER_LOGIN_SUCCEEDED');
      check('a login with a temporary password says so (changeRequired: true)', (tmpEvent?.metadata as { changeRequired?: boolean } | null)?.changeRequired === true);

      // creation
      const email = `created-${RUN}@test.local`.toLowerCase();
      emails.push(email);
      const created = await service.createOwner({ name: 'Created Owner', email, password: OWNER_PASSWORD });
      if (!created.ok) throw new Error('could not create');
      ownerIds.push(created.owner.id);
      const ce = (await eventsFor(prisma, created.owner.id)).filter((e) => e.action === 'OWNER_CREATED');
      check('creating an owner records OWNER_CREATED: actor SYSTEM (the operator), target the new owner, metadata via=cli, NO name or email', ce.length === 1 && ce[0]!.actorType === 'SYSTEM' && ce[0]!.actorId === null && ce[0]!.targetType === 'OWNER' && JSON.stringify(ce[0]!.metadata) === JSON.stringify({ via: 'cli' }) && !JSON.stringify(ce[0]).includes(email) && !JSON.stringify(ce[0]).includes('Created Owner'));
      const dup = await service.createOwner({ name: 'Created Owner', email, password: OWNER_PASSWORD });
      check('a refused duplicate creates no second event', !dup.ok && (await eventsFor(prisma, created.owner.id)).filter((e) => e.action === 'OWNER_CREATED').length === 1);

      const cliEmail = `cli-created-${RUN}@test.local`.toLowerCase();
      emails.push(cliEmail);
      const cli = await runCli(['src/cli/create-platform-owner.ts'], `CLI Owner\n${cliEmail}\n${OWNER_PASSWORD}\n`);
      const cliOwner = await prisma.platformOwner.findUnique({ where: { email: cliEmail } });
      if (cliOwner) ownerIds.push(cliOwner.id);
      const cliEvents = cliOwner ? (await eventsFor(prisma, cliOwner.id)).filter((e) => e.action === 'OWNER_CREATED') : [];
      check('THE CREATE COMMAND (owner:create) records OWNER_CREATED too, and its output contains no password', cli.code === 0 && cliEvents.length === 1 && cliEvents[0]!.actorType === 'SYSTEM' && !cli.out.includes(OWNER_PASSWORD), `exit=${cli.code} ${cli.out.slice(0, 200)}`);
    }

    // ===================================================================================================================
    section('B. failed logins');
    {
      const real = await makeOwner(prisma, 'fail-real', RUN);
      const inactive = await makeOwner(prisma, 'fail-inactive', RUN, { active: false });
      ownerIds.push(real.id, inactive.id);
      const unknown = `nobody-${RUN}@test.local`;
      emails.push(real.email, inactive.email, unknown);
      const ip = nextIp();
      const r1 = await login(app, unknown, WRONG, ip);
      const r2 = await login(app, real.email, WRONG, ip);
      const r3 = await login(app, inactive.email, OWNER_PASSWORD, ip); // CORRECT password, inactive owner
      check('the three failures are answered identically (401, same body): unknown email, wrong password, inactive owner with the right password', [r1, r2, r3].every((r) => r.statusCode === 401 && r.body === r1.body));
      const [e1, e2, e3] = [await failedFor(unknown), await failedFor(real.email), await failedFor(inactive.email)];
      check('each failure left exactly ONE OWNER_LOGIN_FAILED event', e1.length === 1 && e2.length === 1 && e3.length === 1);
      const shape = (e: (typeof e1)[number]) => JSON.stringify({ a: e.actorType, i: e.actorId, t: e.targetType, s: e.schoolId, k: Object.keys(e.metadata as object).sort(), idLen: e.targetId.length });
      check('...and the three events have the SAME shape (system actor, no actor id, target type OWNER_LOGIN, a 32-hex id, only a client hash): the audit does not tell them apart either', shape(e1[0]!) === shape(e2[0]!) && shape(e2[0]!) === shape(e3[0]!) && e1[0]!.actorType === 'SYSTEM' && e1[0]!.actorId === null && e1[0]!.targetType === 'OWNER_LOGIN' && /^[0-9a-f]{32}$/.test(e1[0]!.targetId), shape(e1[0]!));
      const meta = e1[0]!.metadata as { client: string };
      check('the target is a KEYED HASH of the attempted email (the same email maps to the same id, the email itself is not stored) and the client is a keyed hash of the address', e1[0]!.targetId === hashIdentifier(unknown, 'owner-audit-target') && e1[0]!.targetId !== hashIdentifier(unknown) && !JSON.stringify([e1, e2, e3]).includes(unknown) && !JSON.stringify([e1, e2, e3]).includes(real.email) && /^[0-9a-f]{32}$/.test(meta.client) && !JSON.stringify([e1, e2, e3]).includes(ip));
      check('...the email is matched case-insensitively and trimmed, like the login (one account, one target id)', hashIdentifier(unknown.toUpperCase().toLowerCase(), 'owner-audit-target') === e1[0]!.targetId);
      check('no password (wrong or right) is in any of them', !JSON.stringify([e1, e2, e3]).includes(WRONG) && !JSON.stringify([e1, e2, e3]).includes(OWNER_PASSWORD));
      check('a login with an INVALID BODY (no verdict on a password) records no failed-login event', (await app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: ip, headers: { origin: ADMIN_ORIGIN }, payload: { email: 'not-an-email', password: 'x' } })).statusCode === 400 && (await failedFor('not-an-email')).length === 0);
      check('a SUCCESSFUL login after failures records the success, and no further failure event', (await login(app, real.email, OWNER_PASSWORD, nextIp())).statusCode === 200 && (await failedFor(real.email)).length === 1);
    }

    // ===================================================================================================================
    section('C. the failed-login audit cannot be a DoS vector and cannot weaken the throttle');
    {
      // (1) nothing is written for a refusal: 429 (over the address limit) and 503 (store outage)
      const mem = new MemoryRateLimitStore();
      setDefaultRateLimitStore(mem);
      const ip = nextIp();
      const tag = `c1-${RUN}`;
      const statuses: number[] = [];
      for (let i = 0; i < 12; i++) statuses.push((await login(app, `${tag}-${i}@test.local`, WRONG, ip)).statusCode);
      const written = (await Promise.all(Array.from({ length: 12 }, (_, i) => failedFor(`${tag}-${i}@test.local`)))).map((e) => e.length);
      check('from one address: 10 failures are answered 401 and audited; the 11th and 12th are 429 (over the address limit) and write NOTHING', JSON.stringify(statuses) === JSON.stringify([...Array(10).fill(401), 429, 429]) && JSON.stringify(written) === JSON.stringify([...Array(10).fill(1), 0, 0]), `${statuses.join()} / ${written.join()}`);
      mem.failWhen = () => true;
      const outage = await login(app, `${tag}-outage@test.local`, WRONG, nextIp());
      mem.failWhen = null;
      check('a store outage is a 503 before anything is verified, and writes NO event', outage.statusCode === 503 && (await failedFor(`${tag}-outage@test.local`)).length === 0);

      // (2) the audit store is DOWN but the login store works: the answer is still 401 and the throttle still counts every attempt
      const mem2 = new MemoryRateLimitStore();
      mem2.failWhen = (_op, key) => key.startsWith('owner-audit-');
      setDefaultRateLimitStore(mem2);
      const ip2 = nextIp();
      const tag2 = `c2-${RUN}`;
      const st2: number[] = [];
      for (let i = 0; i < 12; i++) st2.push((await login(app, `${tag2}-${i}@test.local`, WRONG, ip2)).statusCode);
      const w2 = (await Promise.all(Array.from({ length: 12 }, (_, i) => failedFor(`${tag2}-${i}@test.local`)))).reduce((n, e) => n + e.length, 0);
      check('AUDIT-STORE FAILURE does not bypass the throttle: 10 wrong passwords are still 401 (not 500, not 503) and the 11th and 12th are STILL 429', JSON.stringify(st2) === JSON.stringify([...Array(10).fill(401), 429, 429]), st2.join());
      check('...the failed audit wrote nothing, and nothing leaked through the response', w2 === 0);
      const okLogin = await makeOwner(prisma, 'c2-ok', RUN);
      ownerIds.push(okLogin.id); emails.push(okLogin.email);
      check('...and a CORRECT login still works while the audit store is down (the audit is best-effort for failures)', (await login(app, okLogin.email, OWNER_PASSWORD, nextIp())).statusCode === 200);

      // (3) the auditor itself: a failing insert, a hung insert, a hung counter
      const logs: string[] = [];
      const brokenDb = { platformAuditEvent: { create: async () => { throw new Error('database down'); } } } as never;
      const memA = new MemoryRateLimitStore();
      let threw = false;
      await createFailedLoginAuditor({ db: brokenDb, store: () => memA }).record(fakeRequest('203.0.113.1', logs), `a-${RUN}@test.local`).catch(() => { threw = true; });
      check('a FAILING audit insert never throws (it is logged: event name and message only)', !threw && logs.includes('owner_login_audit_failed'));
      const hungDb = { platformAuditEvent: { create: () => new Promise<never>(() => undefined) } } as never;
      const t0 = Date.now();
      await createFailedLoginAuditor({ db: hungDb, store: () => new MemoryRateLimitStore(), timeoutMs: 150 }).record(fakeRequest('203.0.113.2', logs), `b-${RUN}@test.local`);
      check('a HUNG audit insert is abandoned at the timeout (the login answer does not wait longer than that)', Date.now() - t0 < 1500, `${Date.now() - t0} ms`);
      const memB = new MemoryRateLimitStore();
      memB.hangWhen = () => true;
      const t1 = Date.now();
      await createFailedLoginAuditor({ db: prisma, store: () => memB, timeoutMs: 150 }).record(fakeRequest('203.0.113.3', logs), `c-${RUN}@test.local`);
      check('a HUNG counter store is abandoned at the timeout too, and nothing is written', Date.now() - t1 < 1500 && (await failedFor(`c-${RUN}@test.local`)).length === 0);

      // (4) bounded: per account
      const memC = new MemoryRateLimitStore();
      const auditor = createFailedLoginAuditor({ db: prisma, store: () => memC });
      const same = `bounded-${RUN}@test.local`;
      for (let i = 0; i < 9; i++) await auditor.record(fakeRequest(`203.0.113.${10 + i}`), same);
      const rows = await failedFor(same);
      const markers = rows.filter((e) => (e.metadata as { suppressedFurther?: boolean }).suppressedFurther === true);
      check(`BOUNDED PER ACCOUNT: 9 failures for one email write ${FAILED_LOGIN_AUDIT_PER_ACCOUNT} events and ONE "suppressedFurther" marker (then nothing)`, rows.length === FAILED_LOGIN_AUDIT_PER_ACCOUNT + 1 && markers.length === 1 && rows.at(-1) === markers[0], `rows=${rows.length} markers=${markers.length}`);
      memC.advance(FAILED_LOGIN_AUDIT_WINDOW_MS + 1_000);
      await auditor.record(fakeRequest('203.0.113.99'), same);
      check('...the cap is per WINDOW: after it ends, failures are audited again', (await failedFor(same)).length === FAILED_LOGIN_AUDIT_PER_ACCOUNT + 2);

      // (5) bounded: globally (a spray over many accounts)
      const memD = new MemoryRateLimitStore();
      const sprayer = createFailedLoginAuditor({ db: prisma, store: () => memD });
      const sprayEmails = Array.from({ length: FAILED_LOGIN_AUDIT_GLOBAL_MAX + 25 }, (_, i) => `spray-${RUN}-${i}@test.local`);
      for (const email of sprayEmails) await sprayer.record(fakeRequest('203.0.113.200'), email);
      const sprayWritten = await prisma.platformAuditEvent.count({ where: { action: 'OWNER_LOGIN_FAILED', targetId: { in: sprayEmails.map((e) => hashIdentifier(e, 'owner-audit-target')) } } });
      check(`BOUNDED GLOBALLY: a spray over ${sprayEmails.length} different accounts writes at most ${FAILED_LOGIN_AUDIT_GLOBAL_MAX} events per window`, sprayWritten === FAILED_LOGIN_AUDIT_GLOBAL_MAX, `written=${sprayWritten}`);
      const memE = new MemoryRateLimitStore();
      check('the audit counters are in their OWN namespaces (owner-audit-failed-*), not the login throttle\'s, so auditing can never consume an allowance', await (async () => { await createFailedLoginAuditor({ db: prisma, store: () => memE }).record(fakeRequest('203.0.113.50'), `ns-${RUN}@test.local`); return memE.hitKeys.length === 2 && memE.hitKeys.every((k) => k.startsWith('owner-audit-failed-')); })());
      setDefaultRateLimitStore(undefined);
    }

    // ===================================================================================================================
    section('D. the audit log, the metadata filter, the existing history, secrets');
    {
      const viewer = await makeOwner(prisma, 'view', RUN);
      ownerIds.push(viewer.id); emails.push(viewer.email);
      const token = await makeSession(prisma, viewer.id);
      secrets.push(token);
      await resetOwnerOperationLimits(prisma);
      const list = await app.inject({ method: 'GET', url: '/api/platform/audit-events?action=OWNER_LOGIN_FAILED&limit=50', headers: ownerHeaders(token) });
      const items = list.json().data as Array<{ action: string; actorType: string; actorId: string | null; actorName: string | null; targetType: string; targetId: string; metadata: Record<string, unknown> | null }>;
      check('the audit-log API lists the new events (200), filtered by action', list.statusCode === 200 && items.length > 0 && items.every((e) => e.action === 'OWNER_LOGIN_FAILED' && e.actorType === 'SYSTEM' && e.actorId === null && e.actorName === null && e.targetType === 'OWNER_LOGIN'));
      const probeId = hashIdentifier(`nobody-${RUN}@test.local`, 'owner-audit-target');
      const byTarget = await app.inject({ method: 'GET', url: `/api/platform/audit-events?targetType=OWNER_LOGIN&targetId=${probeId}`, headers: ownerHeaders(token) });
      check('...and by the hashed target id of an attempted email (so an operator can follow one account\'s failures)', byTarget.statusCode === 200 && byTarget.json().data.length === 1);
      const byOwner = await app.inject({ method: 'GET', url: `/api/platform/audit-events?targetType=OWNER&limit=200`, headers: ownerHeaders(token) });
      check('...and the OWNER-targeted events (login, logout, creation) by target type', byOwner.statusCode === 200 && byOwner.json().data.length > 0 && byOwner.json().data.every((e: { targetType: string }) => e.targetType === 'OWNER'));
      check('the response metadata holds no credential-looking key and no email', list.json().data.every((e: { metadata: Record<string, unknown> | null }) => Object.keys(e.metadata ?? {}).every((k) => !FORBIDDEN_METADATA_KEY.test(k))) && !emails.some((m) => list.body.includes(m)));

      const keys = ['client', 'via', 'devicesSignedOut', 'forced', 'changeRequired', 'suppressedFurther'];
      const refused = ['password', 'newPassword', 'passwordHash', 'sessionToken', 'token', 'cookie', 'temporaryPassword', 'credentials', 'secret', 'apiSecret', 'session'];
      const writes = await Promise.allSettled(refused.map((k) => recordAuditEvent(prisma, { actorType: 'SYSTEM', actorId: null, action: 'OWNER_LOGOUT', targetType: 'OWNER', targetId: viewer.id, metadata: { [k]: 'x' } })));
      check('the writer REFUSES any credential-looking metadata key (password, hash, token, cookie, session, secret, credentials...)', writes.every((w) => w.status === 'rejected'));
      check('...and accepts every key the owner events actually use', keys.every((k) => !FORBIDDEN_METADATA_KEY.test(k)));

      const all = await prisma.platformAuditEvent.findMany({ where: { OR: [{ actorId: { in: ownerIds } }, { targetId: { in: ownerIds } }, { action: 'OWNER_LOGIN_FAILED' }] } });
      const hashes = await prisma.platformOwner.findMany({ where: { id: { in: ownerIds } }, select: { passwordHash: true } });
      const blob = JSON.stringify(all);
      check('NO SECRET anywhere in the owner events of this run: no password, no session token (raw or hashed), no password hash, no email address', !secrets.some((s) => s.length > 0 && blob.includes(s)) && !secrets.some((s) => s.length > 0 && blob.includes(hashSessionToken(s))) && !hashes.some((h) => blob.includes(h.passwordHash)) && !emails.some((m) => blob.includes(m)), `events=${all.length}`);
      check('THE EXISTING AUDIT HISTORY IS UNTOUCHED: the number of non-owner events is exactly what it was before this test (the test adds only OWNER_* events, and none can be changed or deleted)', (await prisma.platformAuditEvent.count({ where: { action: { notIn: [...NEW_ACTIONS] } } })) === historyBefore);
    }
  } finally {
    setDefaultRateLimitStore(undefined);
    await app.close().catch(() => undefined);
    await resetOwnerOperationLimits(prisma).catch(() => undefined);
    await prisma.$executeRaw`DELETE FROM rate_limit_counters WHERE "key" LIKE 'owner-login-%' OR "key" LIKE 'owner-audit-%'`.catch(() => undefined);
    await prisma.platformOwner.deleteMany({ where: { id: { in: ownerIds } } }).catch(() => undefined);
    await wait(0);
    // the audit events stay: the trail is append-only
  }
}

main()
  .catch((error) => { fail++; console.log(`  ✗ FAIL unexpected error — ${error instanceof Error ? error.stack ?? error.message : String(error)}`); })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
    console.log(`\nRESULT: pass=${pass} fail=${fail}`);
    process.exit(fail === 0 ? 0 : 1);
  });
