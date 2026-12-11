// Phase 5D: owner password change, owner recovery, deactivation and session management. Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-owner-credentials.ts
//
//   A  POST /api/platform/auth/change-password: unauthorized, wrong current password, invalid new passwords, success (every session revoked INCLUDING the current one, fresh login
//      required, audit, no secret anywhere), a concurrent change, the rate limit
//   B  the temporary-password restriction (mustChangePassword): only change-password, /me and logout work until the owner chooses a password
//   C  the operator service: deactivate, reactivate, revoke sessions, recover, list; the last active owner can never be deactivated (also concurrently); every change and its
//      audit event are one transaction; nothing secret is stored or audited
//   D  the operator CLI: argument rules, deliberate confirmation, exit codes, recovery only on a real terminal (a pseudo-terminal here), the temporary password shown once and nowhere else
//   E  nothing is exposed over HTTP: no route manages owners, and a school administrator cannot reach any owner route
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { spawn } from 'node:child_process';
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { setDefaultRateLimitStore } from './src/middleware/rate-limit.distributed.js';
import { type PrismaClient } from '@prisma/client';
import { parseManageArgs, runManage } from './src/cli/manage-platform-owners.js';
import { PlatformOwnerOperatorService } from './src/modules/platform-auth/platform-owner-operator.service.js';
import { PlatformOwnerService } from './src/modules/platform-auth/platform-owner.service.js';
import { generateTemporaryPassword } from './src/utils/temp-password.js';
import { hashSessionToken } from './src/utils/crypto.js';
import { hashPassword, verifyPassword } from './src/utils/password.js';
import { resetOwnerOperationLimits } from './test-fixtures/owner-limit-reset.js';
import { ADMIN_ORIGIN, NEW_OWNER_PASSWORD, OWNER_COOKIE, OWNER_PASSWORD, appEnv, eventsFor, ipSource, makeOwner, makeSession, ownerHeaders, runId } from './test-fixtures/owner-test-kit.js';

process.env.NODE_ENV = 'production'; // the controllers read it when they answer (cookie name and attributes)
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const RUN = runId();
const nextIp = ipSource();
const WRONG = 'Wrong#Password-9-zz';
const SCHOOL_PASSWORD = 'Flow#Pass-2031';
const operator = new PlatformOwnerOperatorService(prisma);
const everySecretIn = (value: unknown, secrets: string[]): boolean => secrets.some((s) => s.length > 0 && JSON.stringify(value).includes(s));
const hashOf = async (id: string): Promise<string> => (await prisma.platformOwner.findUniqueOrThrow({ where: { id }, select: { passwordHash: true } })).passwordHash;
const liveSessions = (ownerId: string): Promise<number> => prisma.platformOwnerSession.count({ where: { ownerId, revokedAt: null } });

type App = Awaited<ReturnType<typeof buildApp>>;
const login = (app: App, email: string, password: string) =>
  app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email, password } });
const me = (app: App, token: string) => app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: { cookie: `${OWNER_COOKIE}=${token}` } });
const change = (app: App, token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/platform/auth/change-password', remoteAddress: nextIp(), headers: token === null ? headers : ownerHeaders(token, headers), payload: body as object });

/** Run a child process, feed it nothing, collect everything it writes. stdout and stderr are PIPES (not a terminal). */
function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/manage-platform-owners.ts', ...args], { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}
/** The same command on a REAL pseudo-terminal (stdin, stdout and stderr are all the terminal), as an operator would run it. */
function runOnTerminal(args: string[]): Promise<{ code: number | null; out: string }> {
  const py = `
import os, pty, select, sys, time
node, script = sys.argv[1:3]
args = sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(node, [node, '--import', 'tsx', script] + args)
buf = b''
end = time.time() + 90
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 0.5)
    if r:
        try: chunk = os.read(fd, 4096)
        except OSError: break
        if not chunk: break
        buf += chunk
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(buf)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 99)
`;
  return new Promise((resolve) => {
    const child = spawn('python3', ['-I', '-c', py, process.execPath, 'src/cli/manage-platform-owners.ts', ...args], { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end();
  });
}

/** A Prisma stand-in whose audit insert FAILS: proves that a change and its audit event are one transaction (the change must roll back with it). */
function failingAuditDb(real: PrismaClient): PrismaClient {
  const bound = (target: object, prop: string | symbol): unknown => { const v = Reflect.get(target, prop); return typeof v === 'function' ? v.bind(target) : v; };
  return new Proxy(real, {
    get(target, prop) {
      if (prop === '$transaction') {
        return (fn: (tx: unknown) => Promise<unknown>) =>
          target.$transaction(async (tx) => fn(new Proxy(tx, { get: (t, p) => (p === 'platformAuditEvent' ? { create: async () => { throw new Error('audit store down'); } } : bound(t, p)) })));
      }
      return bound(target, prop);
    },
  }) as PrismaClient;
}

async function main(): Promise<void> {
  const dbName = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!dbName.includes('e2e_test')) throw new Error(`Refusing to run: database "${dbName}" is not the disposable e2e database`);

  const app = await buildApp({ env: appEnv });
  const schoolCode = `OWNCRED_${RUN}`;
  const school = await prisma.school.create({ data: { name: 'owner credentials test school', code: schoolCode } });
  const schoolEmail = `school-admin-${RUN}@test.local`;
  await prisma.admin.create({ data: { schoolId: school.id, name: 'School Admin', email: schoolEmail, passwordHash: await hashPassword(SCHOOL_PASSWORD) } });
  const schoolLogin = await app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: nextIp(), payload: { schoolId: school.id, email: schoolEmail, password: SCHOOL_PASSWORD } });
  const schoolToken = /session_token=([^;]+)/.exec(String(schoolLogin.headers['set-cookie']))?.[1] ?? '';
  const ownerIds: string[] = [];
  const parked: string[] = [];

  try {
    // ===================================================================================================================
    section('A. POST /api/platform/auth/change-password');
    {
      const o = await makeOwner(prisma, 'chg', RUN);
      ownerIds.push(o.id);
      const [a, b, c] = [await makeSession(prisma, o.id), await makeSession(prisma, o.id), await makeSession(prisma, o.id)] as [string, string, string];
      const startHash = await hashOf(o.id);
      const good = { currentPassword: OWNER_PASSWORD, newPassword: NEW_OWNER_PASSWORD };

      check('no session: 401 (and the password is not touched)', (await change(app, null, good, { origin: ADMIN_ORIGIN })).statusCode === 401 && (await hashOf(o.id)) === startHash);
      check('a school administrator session is not an owner session: 401', (await change(app, null, good, { origin: ADMIN_ORIGIN, cookie: `session_token=${schoolToken}` })).statusCode === 401);
      check('a garbage owner cookie: 401', (await change(app, 'f'.repeat(64), good)).statusCode === 401 && (await change(app, 'not-a-token', good)).statusCode === 401);
      check('a missing Origin or a foreign Origin is refused (CSRF): 403, nothing changed', (await app.inject({ method: 'POST', url: '/api/platform/auth/change-password', headers: { cookie: `${OWNER_COOKIE}=${a}` }, payload: good })).statusCode === 403 && (await change(app, a, good, { origin: 'https://evil.example.com' })).statusCode === 403 && (await hashOf(o.id)) === startHash);

      await resetOwnerOperationLimits(prisma);
      const wrong = await change(app, a, { currentPassword: WRONG, newPassword: NEW_OWNER_PASSWORD });
      check('a wrong CURRENT password: 400 with a generic field error that reveals nothing about the account', wrong.statusCode === 400 && wrong.json().errors?.currentPassword?.[0] === 'Current password is incorrect' && !/pbkdf2|hash|@|owner-chg/i.test(wrong.body), wrong.body);
      check('...the password is unchanged, no session was revoked, and no change event was recorded', (await hashOf(o.id)) === startHash && (await liveSessions(o.id)) === 3 && !(await eventsFor(prisma, o.id)).some((e) => e.action === 'OWNER_PASSWORD_CHANGED'));

      const invalid: Array<[string, unknown]> = [
        ['too short (11 chars)', { currentPassword: OWNER_PASSWORD, newPassword: 'Short1aShrt' }],
        ['no uppercase letter', { currentPassword: OWNER_PASSWORD, newPassword: 'alllowercase1234' }],
        ['no lowercase letter', { currentPassword: OWNER_PASSWORD, newPassword: 'ALLUPPERCASE1234' }],
        ['no digit', { currentPassword: OWNER_PASSWORD, newPassword: 'NoDigitsHereAtAll' }],
        ['longer than 100 characters', { currentPassword: OWNER_PASSWORD, newPassword: `Aa1${'x'.repeat(98)}` }],
        ['empty', { currentPassword: OWNER_PASSWORD, newPassword: '' }],
        ['not a string', { currentPassword: OWNER_PASSWORD, newPassword: 123456789012 }],
        ['missing newPassword', { currentPassword: OWNER_PASSWORD }],
        ['missing currentPassword', { newPassword: NEW_OWNER_PASSWORD }],
        ['an unknown field', { ...good, role: 'admin' }],
        ['an empty body', {}],
      ];
      const invalidResults: string[] = [];
      for (const [label, body] of invalid) {
        await resetOwnerOperationLimits(prisma);
        const r = await change(app, a, body);
        if (r.statusCode !== 400) invalidResults.push(`${label}: ${r.statusCode}`);
      }
      check('every invalid new password / malformed body is a 400 (the same policy as owner creation)', invalidResults.length === 0, invalidResults.join('; '));
      await resetOwnerOperationLimits(prisma);
      const same = await change(app, a, { currentPassword: OWNER_PASSWORD, newPassword: OWNER_PASSWORD });
      check('a new password equal to the current one is a 400', same.statusCode === 400 && same.json().errors?.newPassword?.[0]?.includes('different'), same.body);
      check('...after all those refusals the password is unchanged and all three sessions are still live', (await hashOf(o.id)) === startHash && (await liveSessions(o.id)) === 3);

      await resetOwnerOperationLimits(prisma);
      const ok = await change(app, a, good);
      const setCookie = String(ok.headers['set-cookie'] ?? '');
      check('the change succeeds: 200, the session cookie is cleared (expired), the response is never cacheable', ok.statusCode === 200 && setCookie.startsWith(`${OWNER_COOKIE}=;`) && /Expires=Thu, 01 Jan 1970|Max-Age=0/i.test(setCookie) && ok.headers['cache-control'] === 'no-store', `${ok.statusCode} ${setCookie}`);
      check('...it reports how many sessions were signed out (all three, including the one that made the request)', ok.json().data.devicesSignedOut === 3);
      const after = await prisma.platformOwner.findUniqueOrThrow({ where: { id: o.id } });
      check('...the stored hash is NEW, is PBKDF2, matches the new password only, and the password metadata is set (passwordChangedAt, mustChangePassword false)', after.passwordHash !== startHash && after.passwordHash.startsWith('pbkdf2$') && (await verifyPassword(NEW_OWNER_PASSWORD, after.passwordHash)) && !(await verifyPassword(OWNER_PASSWORD, after.passwordHash)) && after.passwordChangedAt !== null && after.mustChangePassword === false);
      check('...EVERY session is revoked in the database, the CURRENT one included', (await liveSessions(o.id)) === 0 && (await prisma.platformOwnerSession.count({ where: { ownerId: o.id, revokedAt: { not: null } } })) === 3);
      check('...and each old session is refused on its next request: a fresh login is required', (await Promise.all([a, b, c].map(async (t) => (await me(app, t)).statusCode))).every((s) => s === 401));
      const oldLogin = await login(app, o.email, OWNER_PASSWORD);
      const newLogin = await login(app, o.email, NEW_OWNER_PASSWORD);
      check('the OLD password no longer signs in (generic 401) and the NEW one does (200 with a new cookie)', oldLogin.statusCode === 401 && newLogin.statusCode === 200 && String(newLogin.headers['set-cookie']).includes(`${OWNER_COOKIE}=`));
      const events = (await eventsFor(prisma, o.id)).filter((e) => e.action === 'OWNER_PASSWORD_CHANGED');
      check('exactly ONE OWNER_PASSWORD_CHANGED event: actor and target are the owner, metadata holds only facts (client hash, forced flag, devices signed out)', events.length === 1 && events[0]!.actorType === 'PLATFORM_OWNER' && events[0]!.actorId === o.id && events[0]!.targetType === 'OWNER' && events[0]!.targetId === o.id && JSON.stringify(Object.keys(events[0]!.metadata as object).sort()) === JSON.stringify(['client', 'devicesSignedOut', 'forced']) && (events[0]!.metadata as { devicesSignedOut: number }).devicesSignedOut === 3 && (events[0]!.metadata as { forced: boolean }).forced === false, JSON.stringify(events));
      const newTokenCookie = /owner_session=([^;]+)/.exec(String(newLogin.headers['set-cookie']))?.[1] ?? '';
      check('NO secret is anywhere in the audit rows or the response: no password (old, new, wrong), no hash, no session token, no email', !everySecretIn(await prisma.platformAuditEvent.findMany({ where: { OR: [{ actorId: o.id }, { targetId: o.id }] } }), [OWNER_PASSWORD, NEW_OWNER_PASSWORD, WRONG, after.passwordHash, startHash, a, b, c, hashSessionToken(a), newTokenCookie, o.email]) && !ok.body.includes(NEW_OWNER_PASSWORD) && !ok.body.includes(OWNER_PASSWORD));

      // two simultaneous changes from two sessions: exactly one wins
      const o2 = await makeOwner(prisma, 'chg2', RUN);
      ownerIds.push(o2.id);
      const [s1, s2] = [await makeSession(prisma, o2.id), await makeSession(prisma, o2.id)] as [string, string];
      await resetOwnerOperationLimits(prisma);
      const P1 = 'First#Winner-1111-aA';
      const P2 = 'Second#Winner-2222-bB';
      const race = await Promise.all([change(app, s1, { currentPassword: OWNER_PASSWORD, newPassword: P1 }), change(app, s2, { currentPassword: OWNER_PASSWORD, newPassword: P2 })]);
      const winners = race.filter((r) => r.statusCode === 200).length;
      const finalHash = await hashOf(o2.id);
      const p1Wins = await verifyPassword(P1, finalHash);
      const p2Wins = await verifyPassword(P2, finalHash);
      check('two concurrent changes: EXACTLY one succeeds, the other is refused (400, 401 or 409), and the stored password is the winner\'s', winners === 1 && race.every((r) => [200, 400, 401, 409].includes(r.statusCode)) && p1Wins !== p2Wins, race.map((r) => r.statusCode).join());
      check('...one change event, no live session left', (await eventsFor(prisma, o2.id)).filter((e) => e.action === 'OWNER_PASSWORD_CHANGED').length === 1 && (await liveSessions(o2.id)) === 0);

      // the route's own rate limit: 5 per owner per 15 minutes, every request counts, a correct password cannot bypass it
      const o3 = await makeOwner(prisma, 'chg3', RUN);
      const o4 = await makeOwner(prisma, 'chg4', RUN);
      ownerIds.push(o3.id, o4.id);
      const t3 = await makeSession(prisma, o3.id);
      const t4 = await makeSession(prisma, o4.id);
      await resetOwnerOperationLimits(prisma);
      const five = [];
      for (let i = 0; i < 5; i++) five.push((await change(app, t3, { currentPassword: WRONG, newPassword: NEW_OWNER_PASSWORD })).statusCode);
      const sixth = await change(app, t3, good);
      check('the 5 allowed attempts are answered (400 each) and the 6th is a 429 with Retry-After, EVEN WITH the correct current password', five.every((s) => s === 400) && sixth.statusCode === 429 && Number(sixth.headers['retry-after']) >= 1, `${five.join()} then ${sixth.statusCode}`);
      check('...the refused request changed nothing (the password is still the old one, the session is still live)', (await verifyPassword(OWNER_PASSWORD, await hashOf(o3.id))) && (await liveSessions(o3.id)) === 1);
      check('...and another owner is not affected by it (its own allowance)', (await change(app, t4, good)).statusCode === 200);
    }

    // ===================================================================================================================
    section('B. a temporary password may only be used to choose a new one');
    {
      const o = await makeOwner(prisma, 'tmp', RUN, { mustChangePassword: true });
      ownerIds.push(o.id);
      const res = await login(app, o.email, OWNER_PASSWORD);
      const token = /owner_session=([^;]+)/.exec(String(res.headers['set-cookie']))?.[1] ?? '';
      check('the owner can sign in with the temporary password (200)', res.statusCode === 200 && token.length === 64);
      const meRes = await me(app, token);
      check('GET /me works and says a password change is pending', meRes.statusCode === 200 && meRes.json().data.mustChangePassword === true);
      const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie: `${OWNER_COOKIE}=${token}` } });
      const refused = await Promise.all(['/api/platform/schools', '/api/platform/analytics', '/api/platform/audit-events', '/api/platform/health', `/api/platform/schools/${school.id}/admins`].map(get));
      check('every other owner route is refused 403 with code PASSWORD_CHANGE_REQUIRED (reads)', refused.every((r) => r.statusCode === 403 && r.json().code === 'PASSWORD_CHANGE_REQUIRED'), refused.map((r) => `${r.statusCode} ${r.json().code}`).join());
      await resetOwnerOperationLimits(prisma);
      const create = await app.inject({ method: 'POST', url: '/api/platform/schools', remoteAddress: nextIp(), headers: ownerHeaders(token), payload: { schoolName: 'x', schoolCode: 'XXXX', adminName: 'x', adminEmail: 'x@test.local' } });
      const reset = await app.inject({ method: 'POST', url: `/api/platform/schools/${school.id}/admins/${school.id}/reset-password`, headers: ownerHeaders(token), payload: {} });
      check('...and every state-changing route (create a school, reset an administrator\'s password)', create.statusCode === 403 && create.json().code === 'PASSWORD_CHANGE_REQUIRED' && reset.statusCode === 403 && reset.json().code === 'PASSWORD_CHANGE_REQUIRED');
      check('...and a school was NOT created by the refused request', (await prisma.school.count({ where: { code: 'XXXX' } })) === 0);
      const second = await makeSession(prisma, o.id);
      const bad = await change(app, token, { currentPassword: OWNER_PASSWORD, newPassword: 'short' });
      check('change-password itself is reachable (here refused for a weak password: 400, not 403)', bad.statusCode === 400);
      const done = await change(app, token, { currentPassword: OWNER_PASSWORD, newPassword: NEW_OWNER_PASSWORD });
      check('choosing a new password works: 200, every session revoked (the temporary one included)', done.statusCode === 200 && (await liveSessions(o.id)) === 0 && done.json().data.devicesSignedOut === 2);
      const row = await prisma.platformOwner.findUniqueOrThrow({ where: { id: o.id } });
      check('...the owner is no longer flagged (mustChangePassword false, passwordChangedAt set)', row.mustChangePassword === false && row.passwordChangedAt !== null);
      const event = (await eventsFor(prisma, o.id)).find((e) => e.action === 'OWNER_PASSWORD_CHANGED');
      check('...and the event says it was the FORCED change', (event?.metadata as { forced?: boolean } | null)?.forced === true);
      const fresh = await login(app, o.email, NEW_OWNER_PASSWORD);
      const freshToken = /owner_session=([^;]+)/.exec(String(fresh.headers['set-cookie']))?.[1] ?? '';
      check('after a fresh login the owner has full access again (/me clean, the owner routes answer 200)', (await me(app, freshToken)).json().data.mustChangePassword === false && (await app.inject({ method: 'GET', url: '/api/platform/analytics', headers: { cookie: `${OWNER_COOKIE}=${freshToken}` } })).statusCode === 200 && second.length === 64);
      const logoutOwner = await makeOwner(prisma, 'tmp-logout', RUN, { mustChangePassword: true });
      ownerIds.push(logoutOwner.id);
      const lt = await makeSession(prisma, logoutOwner.id);
      const lo = await app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: ownerHeaders(lt) });
      check('a temporary-password session can always LOG OUT (200, the session is revoked)', lo.statusCode === 200 && (await liveSessions(logoutOwner.id)) === 0);
    }

    // ===================================================================================================================
    section('C. the operator service');
    {
      const X = await makeOwner(prisma, 'opx', RUN);
      const Y = await makeOwner(prisma, 'opy', RUN);
      ownerIds.push(X.id, Y.id);
      // every OTHER active owner (left by other tests) is set aside for this section, and restored at the end: the last-active-owner rule counts them all
      const others = await prisma.platformOwner.findMany({ where: { isActive: true, id: { notIn: [X.id, Y.id] } }, select: { id: true } });
      await prisma.platformOwner.updateMany({ where: { id: { in: others.map((x) => x.id) } }, data: { isActive: false } });
      parked.push(...others.map((x) => x.id));

      const xs = [await makeSession(prisma, X.id), await makeSession(prisma, X.id)] as [string, string];
      const listed = await operator.list();
      const rowX = listed.find((r) => r.id === X.id);
      check('list: every owner with its state and live session count, and NOTHING secret (the row has exactly these fields)', rowX?.liveSessions === 2 && rowX.isActive === true && JSON.stringify(Object.keys(rowX).sort()) === JSON.stringify(['email', 'id', 'isActive', 'lastLoginAt', 'liveSessions', 'mustChangePassword', 'name']));

      // deactivate
      const unknown = await operator.deactivate(`nobody-${RUN}@test.local`);
      check('an unknown owner is NOT_FOUND (nothing changed, no event)', !unknown.ok && unknown.reason === 'NOT_FOUND');
      const deact = await operator.deactivate(X.email);
      check('deactivate: ok, and both live sessions were revoked', deact.ok && deact.devicesSignedOut === 2 && (await liveSessions(X.id)) === 0 && (await prisma.platformOwner.findUniqueOrThrow({ where: { id: X.id } })).isActive === false);
      const sessionAfter = await me(app, xs[0]);
      check('the deactivated owner\'s existing session is invalid on the very NEXT request (401)', sessionAfter.statusCode === 401);
      const deactLogin = await login(app, X.email, OWNER_PASSWORD);
      const unknownLogin = await login(app, `nobody-${RUN}@test.local`, OWNER_PASSWORD);
      check('a deactivated owner cannot sign in, with the SAME generic 401 as an unknown email (even with the correct password)', deactLogin.statusCode === 401 && deactLogin.body === unknownLogin.body && !deactLogin.headers['set-cookie']);
      const deactEvents = (await eventsFor(prisma, X.id)).filter((e) => e.action === 'OWNER_DEACTIVATED');
      check('OWNER_DEACTIVATED recorded once: actor SYSTEM (the operator), target the owner, metadata via=cli and the number of sessions revoked, no email or secret', deactEvents.length === 1 && deactEvents[0]!.actorType === 'SYSTEM' && deactEvents[0]!.actorId === null && deactEvents[0]!.targetType === 'OWNER' && JSON.stringify(deactEvents[0]!.metadata) === JSON.stringify({ via: 'cli', devicesSignedOut: 2 }), JSON.stringify(deactEvents));
      const again = await operator.deactivate(X.email);
      check('deactivating an inactive owner is NO_CHANGE and records nothing more', !again.ok && again.reason === 'NO_CHANGE' && (await eventsFor(prisma, X.id)).filter((e) => e.action === 'OWNER_DEACTIVATED').length === 1);

      // the last active owner
      const lastOwner = await operator.deactivate(Y.email);
      check('SELF-LOCKOUT PREVENTED: the only ACTIVE owner cannot be deactivated (LAST_ACTIVE_OWNER), it stays active and no event is written', !lastOwner.ok && lastOwner.reason === 'LAST_ACTIVE_OWNER' && (await prisma.platformOwner.findUniqueOrThrow({ where: { id: Y.id } })).isActive === true && (await eventsFor(prisma, Y.id)).filter((e) => e.action === 'OWNER_DEACTIVATED').length === 0);

      // reactivate
      const react = await operator.reactivate(X.email);
      check('reactivate: ok; the owner has NO live session (it must sign in afresh) and signs in with its existing password', react.ok && (await liveSessions(X.id)) === 0 && (await login(app, X.email, OWNER_PASSWORD)).statusCode === 200);
      const reactAgain = await operator.reactivate(X.email);
      check('reactivating an active owner is NO_CHANGE; an unknown one NOT_FOUND', !reactAgain.ok && reactAgain.reason === 'NO_CHANGE' && !(await operator.reactivate(`nobody-${RUN}@test.local`)).ok);
      check('OWNER_REACTIVATED recorded once (actor SYSTEM, via cli)', (await eventsFor(prisma, X.id)).filter((e) => e.action === 'OWNER_REACTIVATED').length === 1);
      const yDeact = await operator.deactivate(Y.email);
      check('with two active owners, one can be deactivated (and the other is then the last)', yDeact.ok && !(await operator.deactivate(X.email)).ok);
      await operator.reactivate(Y.email);

      // concurrency: both active, both deactivated at once: exactly one wins, exactly one stays active
      const verdicts: string[] = [];
      for (let round = 0; round < 3; round++) {
        const results = await Promise.all([operator.deactivate(X.email), operator.deactivate(Y.email)]);
        const stillActive = await prisma.platformOwner.count({ where: { id: { in: [X.id, Y.id] }, isActive: true } });
        verdicts.push(`${results.filter((r) => r.ok).length}/${stillActive}`);
        await prisma.platformOwner.updateMany({ where: { id: { in: [X.id, Y.id] } }, data: { isActive: true } });
      }
      check('CONCURRENT deactivation of the two owners (3 rounds): exactly one succeeds, the other is refused LAST_ACTIVE_OWNER, and one owner is always left active', verdicts.every((v) => v === '1/1'), verdicts.join());

      // revoke sessions
      const ys = [await makeSession(prisma, Y.id), await makeSession(prisma, Y.id), await makeSession(prisma, Y.id)] as [string, string, string];
      const yHash = await hashOf(Y.id);
      const revoked = await operator.revokeSessions(Y.email);
      check('revoke-sessions: ok, three sessions revoked, each refused on its next request, and the account and password are unchanged', revoked.ok && revoked.devicesSignedOut === 3 && (await Promise.all(ys.map(async (t) => (await me(app, t)).statusCode))).every((s) => s === 401) && (await hashOf(Y.id)) === yHash && (await prisma.platformOwner.findUniqueOrThrow({ where: { id: Y.id } })).isActive === true);
      await operator.revokeSessions(Y.email);
      const revokedEvents = (await eventsFor(prisma, Y.id)).filter((e) => e.action === 'OWNER_SESSIONS_REVOKED');
      check('OWNER_SESSIONS_REVOKED is recorded each time the operator acts (even with nothing live: 3, then 0)', revokedEvents.length === 2 && JSON.stringify(revokedEvents.map((e) => (e.metadata as { devicesSignedOut: number }).devicesSignedOut)) === JSON.stringify([3, 0]), JSON.stringify(revokedEvents.map((e) => e.metadata)));
      check('revoke-sessions for an unknown owner is NOT_FOUND', !(await operator.revokeSessions(`nobody-${RUN}@test.local`)).ok);

      // recover
      const rs = [await makeSession(prisma, Y.id), await makeSession(prisma, Y.id)] as [string, string];
      const beforeRecover = await hashOf(Y.id);
      const rec = await operator.recover(Y.email);
      if (!rec.ok) throw new Error('recover failed');
      const temp = rec.temporaryPassword;
      const rowY = await prisma.platformOwner.findUniqueOrThrow({ where: { id: Y.id } });
      check('recover: a 24-character temporary password that satisfies the owner policy (12+, upper, lower, digit), generated by the CSPRNG', temp.length === 24 && /[A-Z]/.test(temp) && /[a-z]/.test(temp) && /[0-9]/.test(temp));
      check('...only its PBKDF2 hash is stored (never the plaintext); it replaces the old password, which stops working', rowY.passwordHash !== beforeRecover && rowY.passwordHash.startsWith('pbkdf2$') && !rowY.passwordHash.includes(temp) && (await verifyPassword(temp, rowY.passwordHash)) && !(await verifyPassword(OWNER_PASSWORD, rowY.passwordHash)));
      check('...the owner is flagged mustChangePassword and every session was revoked (each refused on its next request)', rowY.mustChangePassword === true && rec.devicesSignedOut === 2 && (await Promise.all(rs.map(async (t) => (await me(app, t)).statusCode))).every((s) => s === 401));
      const recEvents = (await eventsFor(prisma, Y.id)).filter((e) => e.action === 'OWNER_PASSWORD_RECOVERED');
      check('OWNER_PASSWORD_RECOVERED recorded once (actor SYSTEM, via cli, changeRequired, devices signed out)', recEvents.length === 1 && recEvents[0]!.actorType === 'SYSTEM' && JSON.stringify(recEvents[0]!.metadata) === JSON.stringify({ via: 'cli', changeRequired: true, devicesSignedOut: 2 }), JSON.stringify(recEvents));
      check('THE TEMPORARY PASSWORD IS NOWHERE: not in any audit row, not in the owner row, not as a session', !everySecretIn(await prisma.platformAuditEvent.findMany({ where: { OR: [{ actorId: Y.id }, { targetId: Y.id }] } }), [temp, OWNER_PASSWORD]) && !JSON.stringify(rowY).includes(temp));
      const rec2 = await operator.recover(Y.email);
      check('two recoveries give different passwords; 200 generated ones are all different (a CSPRNG, not a pattern)', rec2.ok && rec2.temporaryPassword !== temp && new Set(Array.from({ length: 200 }, () => generateTemporaryPassword())).size === 200);
      const rl = await login(app, Y.email, rec2.ok ? rec2.temporaryPassword : '');
      check('the temporary password signs in (200) and is then restricted to the password-change flow', rl.statusCode === 200 && (await app.inject({ method: 'GET', url: '/api/platform/analytics', headers: { cookie: `${OWNER_COOKIE}=${/owner_session=([^;]+)/.exec(String(rl.headers['set-cookie']))?.[1]}` } })).statusCode === 403);
      await prisma.platformOwner.update({ where: { id: Y.id }, data: { isActive: false } });
      const hashInactive = await hashOf(Y.id);
      const recInactive = await operator.recover(Y.email);
      check('recover refuses an INACTIVE owner (reactivating is its own deliberate step) and changes nothing', !recInactive.ok && recInactive.reason === 'INACTIVE' && (await hashOf(Y.id)) === hashInactive);
      check('recover for an unknown owner is NOT_FOUND', (await operator.recover(`nobody-${RUN}@test.local`)).ok === false);
      await prisma.platformOwner.updateMany({ where: { id: { in: [X.id, Y.id] } }, data: { isActive: true } });

      // atomicity: a failing audit write rolls the change back
      const broken = new PlatformOwnerOperatorService(failingAuditDb(prisma));
      const z = await makeOwner(prisma, 'opz', RUN);
      ownerIds.push(z.id);
      const zs = await makeSession(prisma, z.id);
      const zHash = await hashOf(z.id);
      const outcome = (work: () => Promise<unknown>): Promise<string> => work().then(() => 'resolved', () => 'rejected');
      const attempts = [
        await outcome(() => broken.deactivate(z.email)),
        await outcome(() => broken.revokeSessions(z.email)),
        await outcome(() => broken.recover(z.email)),
        await outcome(async () => { await prisma.platformOwner.update({ where: { id: z.id }, data: { isActive: false } }); try { return await broken.reactivate(z.email); } finally { await prisma.platformOwner.update({ where: { id: z.id }, data: { isActive: true } }); } }),
      ];
      check('ATOMIC: when the audit write fails, every operator action fails WITH it (deactivate, revoke, recover, reactivate all reject)', attempts.every((a) => a === 'rejected'), attempts.join());
      check('...and nothing was changed: still active, session live, password unchanged', (await prisma.platformOwner.findUniqueOrThrow({ where: { id: z.id } })).isActive === true && (await liveSessions(z.id)) === 1 && (await hashOf(z.id)) === zHash && (await me(app, zs)).statusCode === 200);
      // change-password has the same property
      const zToken = zs;
      const brokenOwnerService = new PlatformOwnerService(failingAuditDb(prisma));
      const chg = await brokenOwnerService.changePassword(z.id, OWNER_PASSWORD, NEW_OWNER_PASSWORD).then(() => 'resolved', () => 'rejected');
      check('ATOMIC: a change-password whose audit write fails is rolled back (password unchanged, session not revoked)', chg === 'rejected' && (await hashOf(z.id)) === zHash && (await me(app, zToken)).statusCode === 200);
      const gone = await brokenOwnerService.login(z.email, OWNER_PASSWORD, {}).then(() => 'resolved', () => 'rejected');
      check('ATOMIC: a login whose audit write fails does not leave a session behind', gone === 'rejected' && (await liveSessions(z.id)) === 1);
    }

    // ===================================================================================================================
    section('D. the operator CLI');
    {
      const P = parseManageArgs;
      const ok = P(['deactivate', '--email', 'Owner@Test.Local', '--confirm', 'owner@test.local']);
      check('arguments: the email is normalized (trim, lower case) and --confirm must equal --email', typeof ok !== 'string' && ok.command === 'deactivate' && 'email' in ok && ok.email === 'owner@test.local');
      check('list takes no arguments; a command is required; an unknown command is refused', JSON.stringify(P(['list'])) === '{"command":"list"}' && typeof P(['list', '--x']) === 'string' && typeof P([]) === 'string' && typeof P(['delete-everything']) === 'string');
      const bad = [['deactivate'], ['deactivate', '--email', 'a@b.co'], ['deactivate', '--email', 'a@b.co', '--confirm', 'c@d.co'], ['deactivate', '--confirm', 'a@b.co'], ['deactivate', '--email', 'not-an-email', '--confirm', 'not-an-email'], ['deactivate', '--email', 'a@b.co', '--confirm', 'a@b.co', '--force'], ['deactivate', '--email', 'a@b.co', '--email', 'a@b.co', '--confirm', 'a@b.co'], ['recover', '--email', '--confirm', 'a@b.co'], ['recover', '--password', 'Secret#1234abcd', '--email', 'a@b.co', '--confirm', 'a@b.co']];
      check('every unusable argument list is a message, never an action (missing/mismatched confirmation, bad email, unknown or repeated flags, a password on the command line)', bad.every((a) => typeof P(a) === 'string'), JSON.stringify(bad.map((a) => typeof P(a))));
      check('...and a message never echoes a password given by mistake', !String(P(['recover', '--password', 'Secret#1234abcd', '--email', 'a@b.co', '--confirm', 'a@b.co'])).includes('Secret#1234abcd'));

      // the runner with a fake service and fake terminal
      const calls: string[] = [];
      const fake = {
        list: async () => [], deactivate: async () => { calls.push('deactivate'); return { ok: false as const, reason: 'LAST_ACTIVE_OWNER' as const }; }, reactivate: async () => { calls.push('reactivate'); return { ok: true as const, ownerId: 'id1' }; },
        revokeSessions: async () => { calls.push('revoke'); return { ok: true as const, ownerId: 'id1', devicesSignedOut: 0 }; },
        recover: async () => { calls.push('recover'); return { ok: true as const, ownerId: 'id1', temporaryPassword: 'Temp0rary-Secret-Value-xx', devicesSignedOut: 1 }; },
      };
      const sink = () => { const w = { text: '', write(t: string) { this.text += t; } }; return w; };
      const o1 = sink(); const e1 = sink();
      const noTerminal = await runManage({ command: 'recover', email: 'a@b.co' }, { stdout: { ...o1, isTTY: false, write: (t) => o1.write(t) }, stderr: e1, stdinIsTTY: true }, fake);
      check('recover WITHOUT a terminal is refused before the service is even called (exit 2), and nothing is written to stdout', noTerminal === 2 && !calls.includes('recover') && o1.text === '' && /interactive terminal/.test(e1.text));
      const o2 = sink(); const e2 = sink();
      const withTerminal = await runManage({ command: 'recover', email: 'a@b.co' }, { stdout: { isTTY: true, write: (t) => o2.write(t) }, stderr: e2, stdinIsTTY: true }, fake);
      check('recover ON a terminal: exit 0; the password is written to stdout ONLY, exactly once, and the explanation (stderr) never contains it', withTerminal === 0 && o2.text === 'Temp0rary-Secret-Value-xx\n' && !e2.text.includes('Temp0rary-Secret-Value-xx') && /ONCE/.test(e2.text));
      const o3 = sink(); const e3 = sink();
      const refusedRun = await runManage({ command: 'deactivate', email: 'a@b.co' }, { stdout: { isTTY: true, write: (t) => o3.write(t) }, stderr: e3, stdinIsTTY: true }, fake);
      check('a refusal is exit 3 with an explanation and nothing on stdout', refusedRun === 3 && /only active owner/.test(e3.text) && o3.text === '');

      // the real command, as a process
      const A = await makeOwner(prisma, 'cliA', RUN);
      const B = await makeOwner(prisma, 'cliB', RUN);
      ownerIds.push(A.id, B.id);
      await prisma.platformOwner.updateMany({ where: { isActive: true, id: { notIn: [A.id, B.id] } }, data: { isActive: false } }); // (parked ones were restored below; these are the section C leftovers)
      const aSession = await makeSession(prisma, A.id);
      const list = await run(['list']);
      check('THE COMMAND: list prints the owners on stderr (exit 0) with no hash and nothing on stdout', list.code === 0 && list.stdout === '' && list.stderr.includes(A.email) && !/pbkdf2|passwordHash/.test(list.stderr), `${list.code} ${list.stderr.slice(0, 200)}`);
      const noConfirm = await run(['deactivate', '--email', A.email]);
      const mismatch = await run(['deactivate', '--email', A.email, '--confirm', B.email]);
      check('without --confirm, or with a different one: exit 2, and NOTHING changed', noConfirm.code === 2 && mismatch.code === 2 && (await prisma.platformOwner.findUniqueOrThrow({ where: { id: A.id } })).isActive === true && /Usage/.test(noConfirm.stderr));
      const deact = await run(['deactivate', '--email', A.email, '--confirm', A.email]);
      check('deactivate with a matching confirmation: exit 0, the owner is inactive and its session revoked', deact.code === 0 && (await prisma.platformOwner.findUniqueOrThrow({ where: { id: A.id } })).isActive === false && (await me(app, aSession)).statusCode === 401, `${deact.code} ${deact.stderr.slice(0, 200)}`);
      const last = await run(['deactivate', '--email', B.email, '--confirm', B.email]);
      check('deactivating the last active owner: exit 3, refused, still active', last.code === 3 && /only active owner/.test(last.stderr) && (await prisma.platformOwner.findUniqueOrThrow({ where: { id: B.id } })).isActive === true);
      const reactivate = await run(['reactivate', '--email', A.email, '--confirm', A.email]);
      check('reactivate: exit 0 (this is also how access is recovered if the only owner was locked out by a direct database edit: the CLI needs only the database)', reactivate.code === 0 && (await prisma.platformOwner.findUniqueOrThrow({ where: { id: A.id } })).isActive === true);
      const unknownOwner = await run(['revoke-sessions', '--email', `nobody-${RUN}@test.local`, '--confirm', `nobody-${RUN}@test.local`]);
      check('an unknown owner: exit 3, nothing printed on stdout', unknownOwner.code === 3 && unknownOwner.stdout === '');

      const hashBefore = await hashOf(B.id);
      const piped = await run(['recover', '--email', B.email, '--confirm', B.email]);
      check('RECOVER with output piped (not a terminal): exit 2, REFUSED, nothing on stdout, and the owner\'s password is untouched', piped.code === 2 && piped.stdout === '' && /interactive terminal/.test(piped.stderr) && (await hashOf(B.id)) === hashBefore && !(await prisma.platformOwner.findUniqueOrThrow({ where: { id: B.id } })).mustChangePassword);
      const bSession = await makeSession(prisma, B.id);
      const onTty = await runOnTerminal(['recover', '--email', B.email, '--confirm', B.email]);
      const lines = onTty.out.split(/\r?\n/).map((l) => l.trim());
      const printed = lines.filter((l) => /^[A-Za-z2-9]{24}$/.test(l));
      const temp = printed[0] ?? '';
      check('RECOVER on a real pseudo-terminal: exit 0 and exactly ONE line holds the temporary password (24 characters), shown once', onTty.code === 0 && printed.length === 1 && onTty.out.split(temp).length === 2, `exit=${onTty.code} out=${onTty.out.replace(temp, '<pw>').slice(0, 300)}`);
      const bRow = await prisma.platformOwner.findUniqueOrThrow({ where: { id: B.id } });
      check('...it is the real new password (the hash verifies it), only the hash is stored, the owner is flagged, the old session is dead', temp !== '' && (await verifyPassword(temp, bRow.passwordHash)) && !bRow.passwordHash.includes(temp) && bRow.mustChangePassword === true && (await me(app, bSession)).statusCode === 401);
      check('...and the temporary password is in NO audit row and no owner field', !everySecretIn(await prisma.platformAuditEvent.findMany({ where: { OR: [{ actorId: B.id }, { targetId: B.id }] } }), [temp]) && !JSON.stringify(bRow).includes(temp));
      const tl = await login(app, B.email, temp);
      check('...it signs in, and is then restricted: the owner routes answer 403 PASSWORD_CHANGE_REQUIRED until the password is changed', tl.statusCode === 200 && (await app.inject({ method: 'GET', url: '/api/platform/schools', headers: { cookie: `${OWNER_COOKIE}=${/owner_session=([^;]+)/.exec(String(tl.headers['set-cookie']))?.[1]}` } })).json().code === 'PASSWORD_CHANGE_REQUIRED');
      check('nothing a command printed contains a password hash, a session token or the database URL', ![list, deact, last, reactivate, piped].some((r) => /pbkdf2\$|postgres(ql)?:\/\//i.test(r.stdout + r.stderr)) && !/pbkdf2\$|postgres(ql)?:\/\//i.test(onTty.out));
      const created = await run(['--bogus']);
      check('an unknown command is exit 2 with the usage text (and needs no database)', created.code === 2 && /Usage/.test(created.stderr));
    }

    // ===================================================================================================================
    section('E. nothing is exposed over HTTP; a school administrator cannot reach any of it');
    {
      const o = await makeOwner(prisma, 'http', RUN);
      ownerIds.push(o.id);
      const token = await makeSession(prisma, o.id);
      const routes = app.printRoutes({ commonPrefix: false });
      const ownerPaths = routes.split('\n').filter((l) => /platform\//.test(l));
      check('no HTTP route manages owners: none mentions "owners", "recover", "deactivate" without a school and administrator, or "sessions"', !/platform\/owners?\b|\/recover|platform\/auth\/(deactivate|reactivate|recover|reset|revoke)|platform\/sessions/i.test(routes), ownerPaths.slice(0, 5).join(' | '));
      const probes: Array<[string, string]> = [['POST', '/api/platform/owners'], ['PATCH', `/api/platform/owners/${o.id}/deactivate`], ['PATCH', `/api/platform/owners/${o.id}/reactivate`], ['POST', `/api/platform/owners/${o.id}/revoke-sessions`], ['POST', '/api/platform/auth/recover'], ['POST', '/api/platform/auth/reset-password'], ['POST', '/api/platform/auth/forgot-password'], ['GET', '/api/platform/owners']];
      const asOwner = await Promise.all(probes.map(([method, url]) => app.inject({ method: method as 'GET', url, headers: ownerHeaders(token), payload: {} })));
      check('as the owner, every such path is a 404 (there is no public or authenticated password-reset, recovery or owner-management endpoint)', asOwner.every((r) => r.statusCode === 404), asOwner.map((r) => r.statusCode).join());
      const asSchool = await Promise.all([...probes, ['POST', '/api/platform/auth/change-password'] as [string, string], ['GET', '/api/platform/auth/me'] as [string, string], ['GET', '/api/platform/schools'] as [string, string]].map(([method, url]) => app.inject({ method: method as 'GET', url, remoteAddress: nextIp(), headers: { cookie: `session_token=${schoolToken}`, origin: ADMIN_ORIGIN }, payload: {} })));
      check('as a SCHOOL ADMINISTRATOR (valid school session): every owner path is refused (401 or 404), never served', asSchool.every((r) => r.statusCode === 401 || r.statusCode === 404) && asSchool.slice(-3).every((r) => r.statusCode === 401), asSchool.map((r) => r.statusCode).join());
      const anon = await Promise.all(probes.map(([method, url]) => app.inject({ method: method as 'GET', url, remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: {} })));
      check('unauthenticated, none of them is served (401 or 404)', anon.every((r) => r.statusCode === 401 || r.statusCode === 404));
    }
  } finally {
    if (parked.length > 0) await prisma.platformOwner.updateMany({ where: { id: { in: parked } }, data: { isActive: true } }).catch(() => undefined);
    setDefaultRateLimitStore(undefined);
    await app.close().catch(() => undefined);
    await resetOwnerOperationLimits(prisma).catch(() => undefined);
    await prisma.$executeRaw`DELETE FROM rate_limit_counters WHERE "key" LIKE 'owner-login-%' OR "key" LIKE 'owner-audit-%' OR "key" LIKE 'login-ip:%' OR "key" LIKE 'login-account:%'`.catch(() => undefined);
    await prisma.school.deleteMany({ where: { id: school.id } }).catch(() => undefined);
    await prisma.platformOwner.deleteMany({ where: { id: { in: ownerIds } } }).catch(() => undefined);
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
