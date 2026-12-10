// Platform Owner authentication (backend Phase 1): a separate identity, session, cookie and route namespace from school admins.
// Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-platform-owner-auth.ts
//
//   A  schema: the two tables, their CHECK constraints, Admin.schoolId still required
//   B  owner creation: service rules + the operator CLI (piped input, interactive no-echo prompt on a real pseudo-terminal)
//   C  login: success, cookie properties, session storage (only the hash), generic failures, inactive owner, case-insensitive email
//   D  session lifecycle: /me, missing / garbage / unknown / expired / revoked / inactive-owner sessions, logout
//   E  separation: school sessions vs owner sessions in both directions, request.admin / request.owner, default protection of /api/platform/*
//   F  same-origin (CSRF) and CORS
//   G  rate limiting: separate namespace, per-IP failures, per-email delay, no enumeration, fail closed
//   H  documentation: the OpenAPI document lists the owner routes with their own security scheme
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { resolvePlatformAdminOrigin } from './src/config/security.js';
import { setDefaultRateLimitStore } from './src/middleware/rate-limit.distributed.js';
import { PlatformOwnerService, OWNER_SESSION_MS } from './src/modules/platform-auth/platform-owner.service.js';
import { hashPassword } from './src/utils/password.js';
import { type RateLimitStore } from './src/middleware/rate-limit.store.js';

process.env.NODE_ENV = 'production'; // the controllers read it when they answer
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const ADMIN_ORIGIN = 'https://admin.example.com';
const SCHOOL_ORIGIN = 'https://school.example.com';
const RUN = Date.now().toString(36);
const OWNER_PASSWORD = 'Owner#Pass-2031-xY';
const WRONG = 'Wrong#Password-9-zz';
const SCHOOL_PASSWORD = 'Flow#Pass-2031';
const A = (Math.random() * 200 | 0) + 20;
const B = (Math.random() * 250 | 0) + 1;
let ipN = 0;
const nextIp = (): string => { ipN++; return `198.${A}.${B}.${ipN}`; };
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const COOKIE = '__Host-owner_session';

const baseEnv = { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: SCHOOL_ORIGIN, PLATFORM_ADMIN_URL: ADMIN_ORIGIN, TRUST_PROXY: 'loopback' };
const cookieLine = (h: unknown): string => (Array.isArray(h) ? h.join('|') : String(h ?? ''));
const tokenFrom = (setCookie: unknown, name = COOKIE): string => new RegExp(`${name.replace(/[-_]/g, '\\$&')}=([^;]*)`).exec(cookieLine(setCookie))?.[1] ?? '';

const service = new PlatformOwnerService(prisma);
const createdOwnerEmails: string[] = [];
async function newOwner(label: string, opts: { active?: boolean } = {}): Promise<{ email: string; id: string }> {
  const email = `owner-${label}-${RUN}@test.local`;
  const r = await service.createOwner({ name: `Owner ${label}`, email, password: OWNER_PASSWORD });
  if (!r.ok) throw new Error('could not create test owner');
  createdOwnerEmails.push(email);
  if (opts.active === false) await prisma.platformOwner.update({ where: { id: r.owner.id }, data: { isActive: false } });
  return { email, id: r.owner.id };
}

type App = Awaited<ReturnType<typeof buildApp>>;
const login = (app: App, email: string, password: string, extra: { origin?: string | null; ip?: string } = {}) =>
  app.inject({
    method: 'POST', url: '/api/platform/auth/login', remoteAddress: extra.ip ?? nextIp(),
    headers: extra.origin === null ? {} : { origin: extra.origin ?? ADMIN_ORIGIN },
    payload: { email, password },
  });
const asOwner = (token: string, name = COOKIE) => ({ cookie: `${name}=${token}` });

/** Run a child process, feed it stdin, collect everything it writes. */
function run(cmd: string, args: string[], stdin: string | null): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    if (stdin !== null) child.stdin.write(stdin);
    child.stdin.end();
  });
}
const CLI = ['--import', 'tsx', 'src/cli/create-platform-owner.ts'];

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);

  const school = await prisma.school.create({ data: { name: 'owner auth test school', code: `OWNAUTH_${RUN}` } });
  const schoolEmail = `school-admin-${RUN}@test.local`;
  await prisma.admin.create({ data: { schoolId: school.id, name: 'School Admin', email: schoolEmail, passwordHash: await hashPassword(SCHOOL_PASSWORD) } });

  const app = await buildApp({ env: baseEnv });
  // test-only probes: they show which identity a request carries, and prove that a NEW route under /api/platform/ is owner-protected by default
  app.get('/api/platform/test/whoami', async (request) => ({ admin: request.admin ?? null, owner: request.owner ?? null }));
  app.post('/api/platform/test/mutate', async () => ({ done: true }));
  app.get('/api/test-school/whoami', async (request) => ({ admin: request.admin ?? null, owner: request.owner ?? null }));

  try {
    // =====================================================================================================================================
    section('A. schema');
    const tables = await prisma.$queryRaw<Array<{ t: string }>>`SELECT table_name AS t FROM information_schema.tables WHERE table_name IN ('platform_owners','platform_owner_sessions')`;
    check('platform_owners and platform_owner_sessions exist', tables.length === 2);
    const nullable = await prisma.$queryRaw<Array<{ is_nullable: string }>>`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'admins' AND column_name = 'schoolId'`;
    check('Admin.schoolId is still NOT NULL (no owner role on Admin)', nullable[0]?.is_nullable === 'NO');
    const adminCols = await prisma.$queryRaw<Array<{ column_name: string }>>`SELECT column_name FROM information_schema.columns WHERE table_name = 'admins'`;
    check('admins has no role or owner column', !adminCols.some((c) => /role|owner|platform/i.test(c.column_name)));
    const constraintFails = async (sql: string): Promise<boolean> => { try { await prisma.$executeRawUnsafe(sql); return false; } catch (e) { return /check constraint|violates/i.test((e as Error).message); } };
    check('CHECK: an uppercase email is refused', await constraintFails(`INSERT INTO platform_owners (id,email,name,"passwordHash","updatedAt") VALUES ('c1','UPPER@test.local','x','pbkdf2$1$a$b',now())`));
    check('CHECK: a blank name is refused', await constraintFails(`INSERT INTO platform_owners (id,email,name,"passwordHash","updatedAt") VALUES ('c2','blank@test.local','   ','pbkdf2$1$a$b',now())`));
    check('CHECK: a password hash that is not the PBKDF2 format is refused', await constraintFails(`INSERT INTO platform_owners (id,email,name,"passwordHash","updatedAt") VALUES ('c3','plain@test.local','x','plaintext',now())`));
    const probe = await newOwner('schema');
    check('CHECK: a session token hash that is not 64 hex characters is refused', await constraintFails(`INSERT INTO platform_owner_sessions (id,"ownerId","tokenHash","expiresAt") VALUES ('s1','${probe.id}','not-a-hash',now() + interval '1 hour')`));
    check('CHECK: a session that expires before it was created is refused', await constraintFails(`INSERT INTO platform_owner_sessions (id,"ownerId","tokenHash","expiresAt") VALUES ('s2','${probe.id}','${'a'.repeat(64)}',now() - interval '1 hour')`));
    check('the owner email is unique', await (async () => { try { await prisma.$executeRawUnsafe(`INSERT INTO platform_owners (id,email,name,"passwordHash","updatedAt") VALUES ('c4','${probe.email}','x','pbkdf2$1$a$b',now())`); return false; } catch (e) { return /unique/i.test((e as Error).message); } })());

    // =====================================================================================================================================
    section('B. owner creation');
    const email1 = `Create-Me-${RUN}@Test.Local`;
    const created = await service.createOwner({ name: '  New Owner  ', email: email1, password: OWNER_PASSWORD });
    createdOwnerEmails.push(email1.toLowerCase());
    check('a valid owner is created, with the name trimmed and the email normalized to lowercase', created.ok && created.owner.email === email1.toLowerCase() && created.owner.name === 'New Owner');
    const row = await prisma.platformOwner.findUnique({ where: { email: email1.toLowerCase() } });
    check('the stored password is a PBKDF2 hash (220,000 iterations), never the password; the owner starts active', !!row && /^pbkdf2\$220000\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(row.passwordHash) && !row.passwordHash.includes(OWNER_PASSWORD) && row.isActive === true && row.lastLoginAt === null);
    check('the result carries no password or hash', created.ok && !('passwordHash' in created.owner) && !JSON.stringify(created).includes('pbkdf2'));
    const dup = await service.createOwner({ name: 'Dup', email: email1.toUpperCase(), password: OWNER_PASSWORD });
    check('the same email in another letter case is refused as a duplicate', !dup.ok && dup.reason === 'EMAIL_EXISTS');
    const race = await Promise.all([1, 2].map(() => service.createOwner({ name: 'Race', email: `race-${RUN}@test.local`, password: OWNER_PASSWORD })));
    createdOwnerEmails.push(`race-${RUN}@test.local`);
    check('two concurrent creations of one email: exactly one wins, the other is a duplicate (no 500)', race.filter((r) => r.ok).length === 1 && race.filter((r) => !r.ok).length === 1);
    const bad = async (input: { name: string; email: string; password: string }): Promise<boolean> => { try { await service.createOwner(input); return false; } catch { return true; } };
    check('weak passwords are refused (short, no uppercase, no lowercase, no digit)', (await Promise.all(['Short1aA', 'alllowercase123456', 'ALLUPPERCASE123456', 'NoDigitsHereAtAll'].map((password) => bad({ name: 'x', email: `w-${RUN}@test.local`, password })))).every(Boolean));
    check('an invalid email or a blank name is refused', await bad({ name: 'x', email: 'not-an-email', password: OWNER_PASSWORD }) && await bad({ name: '   ', email: `b-${RUN}@test.local`, password: OWNER_PASSWORD }));
    check('refused inputs created nothing', (await prisma.platformOwner.count({ where: { email: { in: [`w-${RUN}@test.local`, `b-${RUN}@test.local`, 'not-an-email'] } } })) === 0);

    // the operator CLI, piped input
    const cliEmail = `cli-${RUN}@test.local`;
    createdOwnerEmails.push(cliEmail);
    const cliOk = await run(process.execPath, CLI, `CLI Owner\n${cliEmail}\n${OWNER_PASSWORD}\n`);
    check('CLI (piped input): creates the owner, exit 0', cliOk.code === 0 && (await prisma.platformOwner.count({ where: { email: cliEmail } })) === 1, `${cliOk.code} ${cliOk.out.slice(0, 200)}`);
    const dbUrl = process.env.DATABASE_URL ?? '';
    const cliHash = (await prisma.platformOwner.findUnique({ where: { email: cliEmail } }))?.passwordHash ?? '?';
    check('CLI output never contains the password, its hash or the database URL', !cliOk.out.includes(OWNER_PASSWORD) && !cliOk.out.includes(cliHash) && !cliOk.out.includes('pbkdf2') && (dbUrl === '' || !cliOk.out.includes(dbUrl)));
    const cliDup = await run(process.execPath, CLI, `CLI Owner\n${cliEmail.toUpperCase()}\n${OWNER_PASSWORD}\n`);
    check('CLI: an existing email is refused with exit 3 and nothing changes', cliDup.code === 3 && (await prisma.platformOwner.count({ where: { email: cliEmail } })) === 1, `${cliDup.code}`);
    const cliWeak = await run(process.execPath, CLI, `Weak Owner\nweak-${RUN}@test.local\nshort\n`);
    check('CLI: a weak password is refused with exit 2, no owner created, the password not echoed', cliWeak.code === 2 && !cliWeak.out.includes('short\n') && (await prisma.platformOwner.count({ where: { email: `weak-${RUN}@test.local` } })) === 0, `${cliWeak.code}`);
    const cliArgs = await run(process.execPath, [...CLI, '--password', 'Secret#Value-123456'], null);
    check('CLI: a password on the command line is refused (exit 2) and never printed', cliArgs.code === 2 && !cliArgs.out.includes('Secret#Value-123456'), `${cliArgs.code}`);
    const cliEof = await run(process.execPath, CLI, `Only Name\n`);
    check('CLI: input that ends early aborts (exit 2) and creates nothing', cliEof.code === 2);
    const cliSignIn = await login(app, cliEmail, OWNER_PASSWORD);
    check('the owner the CLI created can sign in over HTTP', cliSignIn.statusCode === 200);

    // the interactive prompt on a REAL pseudo-terminal: the password must not be echoed
    const ptyEmail = `pty-${RUN}@test.local`;
    createdOwnerEmails.push(ptyEmail);
    const py = `
import os, pty, select, sys, time
node, script, name, email, pw = sys.argv[1:6]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(node, [node, '--import', 'tsx', script])
buf = b''
def pump(until, timeout=60):
    global buf
    end = time.time() + timeout
    while until not in buf and time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.5)
        if r:
            try: chunk = os.read(fd, 4096)
            except OSError: return
            if not chunk: return
            buf += chunk
steps = [(b'Owner name:', name), (b'Owner email:', email), (b'Password (input hidden):', pw), (b'Repeat the password:', pw)]
for marker, answer in steps:
    pump(marker)
    time.sleep(0.2)
    os.write(fd, (answer + '\\r').encode())
pump(b'Created platform owner', 60)
time.sleep(0.5)
try:
    while True:
        r, _, _ = select.select([fd], [], [], 0.5)
        if not r: break
        chunk = os.read(fd, 4096)
        if not chunk: break
        buf += chunk
except OSError:
    pass
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(buf)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 99)
`;
    const pty = await run('python3', ['-I', '-c', py, process.execPath, 'src/cli/create-platform-owner.ts', 'Pty Owner', ptyEmail, OWNER_PASSWORD], null);
    check('CLI (pseudo-terminal): the prompts appear and the owner is created', pty.code === 0 && /Owner name:/.test(pty.out) && /Password \(input hidden\)/.test(pty.out) && (await prisma.platformOwner.count({ where: { email: ptyEmail } })) === 1, `${pty.code} ${JSON.stringify(pty.out.slice(-200))}`);
    check('CLI (pseudo-terminal): the typed password is NEVER echoed to the terminal', !pty.out.includes(OWNER_PASSWORD) && !pty.out.includes(OWNER_PASSWORD.slice(0, 8)), 'the password text appeared in the terminal output');

    // =====================================================================================================================================
    section('C. login');
    const o1 = await newOwner('login');
    const ok = await login(app, o1.email.toUpperCase(), OWNER_PASSWORD);
    const set = cookieLine(ok.headers['set-cookie']);
    const body = ok.json() as { success: boolean; data: Record<string, unknown> };
    check('login succeeds (200), with the email matched case-insensitively', ok.statusCode === 200 && body.success === true, `${ok.statusCode} ${ok.body.slice(0, 120)}`);
    check('the response is a minimal profile: id, email, name, lastLoginAt - no hash, token or flags', JSON.stringify(Object.keys(body.data).sort()) === JSON.stringify(['email', 'id', 'lastLoginAt', 'name']) && !/pbkdf2|passwordHash|sessionToken|tokenHash|isActive/.test(ok.body));
    check(`the cookie is named ${COOKIE} and its value is a 64-hex token`, new RegExp(`^${COOKIE}=[0-9a-f]{64};`).test(set), set.replace(/=[^;]+/, '=…'));
    check('cookie: HttpOnly, Secure, SameSite=Strict, Path=/, no Domain, Max-Age 8 hours', /HttpOnly/i.test(set) && /;\s*Secure/i.test(set) && /SameSite=Strict/i.test(set) && /Path=\//.test(set) && !/Domain=/i.test(set) && new RegExp(`Max-Age=${OWNER_SESSION_MS / 1000}`, 'i').test(set), set);
    check('the token is in no response body and in no URL', !ok.body.includes(tokenFrom(set)));
    const token1 = tokenFrom(set);
    const stored = await prisma.platformOwnerSession.findMany({ where: { ownerId: o1.id } });
    check('exactly one session row: only the SHA-256 HASH of the token is stored, never the token', stored.length === 1 && stored[0]!.tokenHash === sha256(token1) && !JSON.stringify(stored).includes(token1));
    const lifetime = stored[0]!.expiresAt.getTime() - Date.now();
    check('the session expires about 8 hours from now (shorter than the 7-day school session)', lifetime > 7.9 * 3600e3 && lifetime <= 8 * 3600e3 + 5000, `${lifetime / 3600e3}h`);
    check('lastLoginAt was recorded', (await prisma.platformOwner.findUnique({ where: { id: o1.id } }))?.lastLoginAt !== null);

    const wrong = await login(app, o1.email, WRONG);
    const unknown = await login(app, `nobody-${RUN}@test.local`, WRONG);
    const inactive = await newOwner('inactive', { active: false });
    const inactiveGood = await login(app, inactive.email, OWNER_PASSWORD);
    check('a wrong password, an unknown email and an INACTIVE owner (with the right password) all get the same 401 and no cookie',
      [wrong, unknown, inactiveGood].every((r) => r.statusCode === 401 && r.body === wrong.body && !r.headers['set-cookie']) && (wrong.json() as { message: string }).message === 'Invalid email or password', `${wrong.statusCode}/${unknown.statusCode}/${inactiveGood.statusCode}`);
    check('an inactive owner got no session', (await prisma.platformOwnerSession.count({ where: { ownerId: inactive.id } })) === 0);
    check('invalid bodies are 400 (missing password, extra field, wrong types)', (await Promise.all([
      app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email: o1.email } }),
      app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email: o1.email, password: OWNER_PASSWORD, role: 'admin' } }),
      app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email: 123, password: ['x'] } }),
    ])).every((r) => r.statusCode === 400));

    // =====================================================================================================================================
    section('D. session lifecycle');
    const me = await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(token1) });
    check('/me with the session returns the owner profile', me.statusCode === 200 && (me.json() as { data: { email: string } }).data.email === o1.email && !/pbkdf2|tokenHash/.test(me.body));
    const noCookie = await app.inject({ method: 'GET', url: '/api/platform/auth/me' });
    const garbage = await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner('not-a-token') });
    const unknownTok = await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner('b'.repeat(64)) });
    check('/me without a cookie, with a garbage cookie and with an unknown token are all 401', [noCookie, garbage, unknownTok].every((r) => r.statusCode === 401));

    const exp = await login(app, o1.email, OWNER_PASSWORD);
    const expTok = tokenFrom(exp.headers['set-cookie']);
    await prisma.$executeRaw`UPDATE platform_owner_sessions SET "createdAt" = now() - interval '9 hours', "expiresAt" = now() - interval '1 minute' WHERE "tokenHash" = ${sha256(expTok)}`;
    check('an EXPIRED session is rejected (401)', (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(expTok) })).statusCode === 401);

    const rev = await login(app, o1.email, OWNER_PASSWORD);
    const revTok = tokenFrom(rev.headers['set-cookie']);
    check('before logout that session works', (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(revTok) })).statusCode === 200);
    const out = await app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: { ...asOwner(revTok), origin: ADMIN_ORIGIN } });
    const cleared = cookieLine(out.headers['set-cookie']);
    check('logout: 200, and the cookie is cleared with the same attributes (Secure, SameSite=Strict, HttpOnly, Path=/)', out.statusCode === 200 && new RegExp(`^${COOKIE}=;`).test(cleared) && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(cleared) && /Secure/i.test(cleared) && /SameSite=Strict/i.test(cleared) && /HttpOnly/i.test(cleared) && /Path=\//.test(cleared), cleared);
    check('after logout the session is REVOKED: 401, and the row is kept with revokedAt set', (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(revTok) })).statusCode === 401 && (await prisma.platformOwnerSession.findUnique({ where: { tokenHash: sha256(revTok) } }))?.revokedAt !== null);
    check('logout revoked ONLY that session: the first session still works', (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(token1) })).statusCode === 200);
    check('logging out twice is harmless (the second needs a session, so it is 401)', (await app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: { ...asOwner(revTok), origin: ADMIN_ORIGIN } })).statusCode === 401);

    const deact = await newOwner('deact');
    const dTok = tokenFrom((await login(app, deact.email, OWNER_PASSWORD)).headers['set-cookie']);
    check('a live session works', (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(dTok) })).statusCode === 200);
    await prisma.platformOwner.update({ where: { id: deact.id }, data: { isActive: false } });
    check('deactivating the owner invalidates its live sessions at once (401)', (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(dTok) })).statusCode === 401);
    check('and the deactivated owner cannot sign in again', (await login(app, deact.email, OWNER_PASSWORD)).statusCode === 401);

    // =====================================================================================================================================
    section('E. school and owner identities are separate');
    const schoolLogin = await app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: nextIp(), payload: { schoolId: school.id, email: schoolEmail, password: SCHOOL_PASSWORD } });
    const schoolTok = tokenFrom(schoolLogin.headers['set-cookie'], 'session_token');
    check('a school admin can still sign in and use the school API (regression)', schoolLogin.statusCode === 200 && (await app.inject({ method: 'GET', url: '/api/admin/me', headers: { cookie: `session_token=${schoolTok}` } })).statusCode === 200);

    const platformUnauth = await Promise.all([
      app.inject({ method: 'GET', url: '/api/platform/auth/me' }),
      app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: { origin: ADMIN_ORIGIN } }),
      app.inject({ method: 'GET', url: '/api/platform/test/whoami' }),
      app.inject({ method: 'POST', url: '/api/platform/test/mutate', headers: { origin: ADMIN_ORIGIN }, payload: {} }),
    ]);
    check('1. unauthenticated requests cannot reach protected platform routes (401), including a NEW route nobody protected explicitly', platformUnauth.every((r) => r.statusCode === 401), platformUnauth.map((r) => r.statusCode).join(','));

    const schoolOnPlatform = await Promise.all([
      app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: { cookie: `session_token=${schoolTok}` } }),
      app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: { cookie: `${COOKIE}=${schoolTok}` } }),
      app.inject({ method: 'GET', url: '/api/platform/test/whoami', headers: { cookie: `session_token=${schoolTok}; ${COOKIE}=${schoolTok}` } }),
      app.inject({ method: 'POST', url: '/api/platform/test/mutate', headers: { cookie: `session_token=${schoolTok}`, origin: ADMIN_ORIGIN }, payload: {} }),
    ]);
    check('2. a school admin session cannot reach platform routes: under its own cookie name, or planted under the owner cookie name', schoolOnPlatform.every((r) => r.statusCode === 401), schoolOnPlatform.map((r) => r.statusCode).join(','));

    const ownerTok = tokenFrom((await login(app, o1.email, OWNER_PASSWORD)).headers['set-cookie']);
    const ownerOnSchool = await Promise.all([
      app.inject({ method: 'GET', url: '/api/admin/me', headers: { cookie: `${COOKIE}=${ownerTok}` } }),
      app.inject({ method: 'GET', url: '/api/admin/me', headers: { cookie: `session_token=${ownerTok}` } }),
      app.inject({ method: 'GET', url: '/api/teachers', headers: { cookie: `${COOKIE}=${ownerTok}; session_token=${ownerTok}` } }),
      app.inject({ method: 'GET', url: '/api/test-school/whoami', headers: { cookie: `${COOKIE}=${ownerTok}; session_token=${ownerTok}` } }),
      app.inject({ method: 'POST', url: '/api/admins', headers: { cookie: `${COOKIE}=${ownerTok}` }, payload: { name: 'x', email: 'x@test.local', password: OWNER_PASSWORD } }),
    ]);
    check('3. an owner session cannot reach school routes: under the owner cookie name, or planted under the school cookie name', ownerOnSchool.every((r) => r.statusCode === 401), ownerOnSchool.map((r) => r.statusCode).join(','));

    const whoOwner = (await app.inject({ method: 'GET', url: '/api/platform/test/whoami', headers: asOwner(ownerTok) })).json() as { admin: unknown; owner: { email: string } | null };
    check('an owner session populates request.owner and NEVER request.admin', whoOwner.owner?.email === o1.email && whoOwner.admin === null);
    const whoSchool = (await app.inject({ method: 'GET', url: '/api/test-school/whoami', headers: { cookie: `session_token=${schoolTok}; ${COOKIE}=${ownerTok}` } })).json() as { admin: { email: string } | null; owner: unknown };
    check('a school request carrying BOTH cookies is the school admin only: request.owner is never set on school routes', whoSchool.admin?.email === schoolEmail && whoSchool.owner === null);
    check('a school session never populates request.owner on a platform route (it is refused before the handler)', (await app.inject({ method: 'GET', url: '/api/platform/test/whoami', headers: { cookie: `session_token=${schoolTok}` } })).statusCode === 401);

    const adminOut = await app.inject({ method: 'POST', url: '/api/admin/logout', headers: { cookie: `session_token=${schoolTok}; ${COOKIE}=${ownerTok}` } });
    check('7. logging out a school admin does not end the owner session', adminOut.statusCode === 200 && (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(ownerTok) })).statusCode === 200);
    const schoolTok2 = tokenFrom((await app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: nextIp(), payload: { schoolId: school.id, email: schoolEmail, password: SCHOOL_PASSWORD } })).headers['set-cookie'], 'session_token');
    const ownerOut = await app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: { cookie: `${COOKIE}=${ownerTok}; session_token=${schoolTok2}`, origin: ADMIN_ORIGIN } });
    check('6. logging out the owner does not end the school session', ownerOut.statusCode === 200 && (await app.inject({ method: 'GET', url: '/api/admin/me', headers: { cookie: `session_token=${schoolTok2}` } })).statusCode === 200);
    check('the owner session really ended, and the school admin row/sessions were not touched', (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(ownerTok) })).statusCode === 401 && (await prisma.adminSession.count({ where: { adminId: (await prisma.admin.findFirst({ where: { schoolId: school.id }, select: { id: true } }))!.id } })) >= 1);
    check('the two identities live in different tables (a school token is not an owner session and vice versa)', (await prisma.platformOwnerSession.count({ where: { tokenHash: sha256(schoolTok2) } })) === 0 && (await prisma.adminSession.count({ where: { sessionToken: sha256(ownerTok) } })) === 0);

    // =====================================================================================================================================
    section('F. same-origin (CSRF) and CORS');
    const o2 = await newOwner('origin');
    const noOrigin = await login(app, o2.email, OWNER_PASSWORD, { origin: null });
    const wrongOrigin = await login(app, o2.email, OWNER_PASSWORD, { origin: SCHOOL_ORIGIN });
    const evil = await login(app, o2.email, OWNER_PASSWORD, { origin: 'https://evil.example.com' });
    const lookalike = await login(app, o2.email, OWNER_PASSWORD, { origin: `${ADMIN_ORIGIN}.evil.com` });
    check('login without an Origin, from the school frontend, from another site, or from a look-alike origin is refused (403) and signs nobody in',
      [noOrigin, wrongOrigin, evil, lookalike].every((r) => r.statusCode === 403 && !r.headers['set-cookie']), [noOrigin, wrongOrigin, evil, lookalike].map((r) => r.statusCode).join(','));
    check('no session was created by the refused logins', (await prisma.platformOwnerSession.count({ where: { ownerId: o2.id } })) === 0);
    const good = await login(app, o2.email, OWNER_PASSWORD);
    const tok2 = tokenFrom(good.headers['set-cookie']);
    check('login from the exact owner-console origin works', good.statusCode === 200);
    const logoutNoOrigin = await app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: asOwner(tok2) });
    const logoutEvil = await app.inject({ method: 'POST', url: '/api/platform/auth/logout', headers: { ...asOwner(tok2), origin: 'https://evil.example.com' } });
    check('a state-changing request (logout, or any POST under /api/platform/) with a missing or foreign Origin is refused (403) and the session survives',
      logoutNoOrigin.statusCode === 403 && logoutEvil.statusCode === 403 && (await app.inject({ method: 'POST', url: '/api/platform/test/mutate', headers: { ...asOwner(tok2), origin: SCHOOL_ORIGIN }, payload: {} })).statusCode === 403 && (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(tok2) })).statusCode === 200);
    check('the same POST with the right Origin and a session is allowed', (await app.inject({ method: 'POST', url: '/api/platform/test/mutate', headers: { ...asOwner(tok2), origin: ADMIN_ORIGIN }, payload: {} })).statusCode === 200);
    check('reads (GET) need no Origin header', (await app.inject({ method: 'GET', url: '/api/platform/auth/me', headers: asOwner(tok2) })).statusCode === 200);

    const pre = (url: string, origin: string) => app.inject({ method: 'OPTIONS', url, headers: { origin, 'access-control-request-method': 'POST' } });
    const preOwner = await pre('/api/platform/auth/login', ADMIN_ORIGIN);
    check('CORS: the owner API answers the owner console origin, with credentials', preOwner.headers['access-control-allow-origin'] === ADMIN_ORIGIN && preOwner.headers['access-control-allow-credentials'] === 'true', JSON.stringify(preOwner.headers));
    check('CORS: the owner API does NOT answer the school frontend origin', (await pre('/api/platform/auth/login', SCHOOL_ORIGIN)).headers['access-control-allow-origin'] === undefined);
    check('CORS: the school API still answers the school frontend, and never grants the owner console origin',
      (await pre('/api/admin/login', SCHOOL_ORIGIN)).headers['access-control-allow-origin'] === SCHOOL_ORIGIN && (await pre('/api/admin/login', ADMIN_ORIGIN)).headers['access-control-allow-origin'] !== ADMIN_ORIGIN);

    const resolved = (v: Record<string, string | undefined>) => { try { return resolvePlatformAdminOrigin(v); } catch (e) { return (e as Error).message; } };
    check('PLATFORM_ADMIN_URL: normalized origin; development default; unset in production allows nobody (warned); wildcard, path and garbage are startup errors',
      (resolved({ PLATFORM_ADMIN_URL: 'https://admin.example.com/' }) as { origin: string }).origin === ADMIN_ORIGIN
      && (resolved({ NODE_ENV: 'development' }) as { origin: string }).origin === 'http://localhost:3001'
      && (resolved({ NODE_ENV: 'production' }) as { origin: null; warning: string }).origin === null && !!(resolved({ NODE_ENV: 'production' }) as { warning?: string }).warning
      && ['*', 'https://*.example.com', 'https://admin.example.com/path', 'https://user@admin.example.com', 'not a url'].every((v) => typeof resolved({ PLATFORM_ADMIN_URL: v }) === 'string'));
    const closedApp = await buildApp({ env: { ...baseEnv, PLATFORM_ADMIN_URL: undefined } });
    const closedLogin = await closedApp.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email: o2.email, password: OWNER_PASSWORD } });
    check('with PLATFORM_ADMIN_URL unset in production, owner login is refused (fail closed) and the school API is unaffected', closedLogin.statusCode === 403 && (await closedApp.inject({ method: 'GET', url: '/health' })).statusCode === 200);
    await closedApp.close();

    // development / test: the plain cookie name (browsers refuse "__Host-" over http), Lax, not Secure, and a default origin
    process.env.NODE_ENV = 'development';
    const devApp = await buildApp({ env: { NODE_ENV: 'development', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent' } });
    const devLogin = await devApp.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: 'http://localhost:3001' }, payload: { email: o2.email, password: OWNER_PASSWORD } });
    const devSet = cookieLine(devLogin.headers['set-cookie']);
    check('development: cookie "owner_session", HttpOnly, SameSite=Lax, not Secure; origin defaults to http://localhost:3001', devLogin.statusCode === 200 && /^owner_session=[0-9a-f]{64};/.test(devSet) && /HttpOnly/i.test(devSet) && /SameSite=Lax/i.test(devSet) && !/;\s*Secure/i.test(devSet), devSet.replace(/=[0-9a-f]{64}/, '=…'));
    check('development: the cookie authenticates /me', (await devApp.inject({ method: 'GET', url: '/api/platform/auth/me', headers: { cookie: `owner_session=${tokenFrom(devSet, 'owner_session')}` } })).statusCode === 200);
    await devApp.close();
    process.env.NODE_ENV = 'production';

    // =====================================================================================================================================
    section('G. rate limiting');
    const o3 = await newOwner('throttle');
    const ip = nextIp();
    const fails: number[] = [];
    for (let i = 0; i < 10; i++) fails.push((await login(app, o3.email, WRONG, { ip })).statusCode);
    check('10 failed logins from one address are answered 401 (the allowance)', fails.every((s) => s === 401), fails.join(','));
    const eleventh = await login(app, o3.email, WRONG, { ip });
    check('the 11th wrong password is answered 429 with Retry-After', eleventh.statusCode === 429 && Number(eleventh.headers['retry-after']) >= 1, `${eleventh.statusCode} ${eleventh.headers['retry-after']}`);
    // Phase 5B (H1): the address block is applied BEFORE the password is verified, so a correct password cannot bypass it (it used to sign in, which let a guesser
    // keep guessing: every guess past the limit that was right succeeded). The owner is not locked out: another address, or the end of the 15-minute window, works.
    const correct = await login(app, o3.email, OWNER_PASSWORD, { ip });
    check('the CORRECT password from a BLOCKED address is refused too (429, no session cookie): the block is applied before the password is verified', correct.statusCode === 429 && correct.headers['set-cookie'] === undefined, `${correct.statusCode}`);
    check('...and the owner is not locked out: the correct password from another address signs in', (await login(app, o3.email, OWNER_PASSWORD)).statusCode === 200);
    const keys = (await prisma.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM rate_limit_counters WHERE "key" LIKE 'owner-login-%'`).map((r) => r.key);
    check('owner counters live in their own namespaces (owner-login-ip, owner-login-account), separate from the school login counters', keys.some((k) => k.startsWith('owner-login-ip:')) && keys.some((k) => k.startsWith('owner-login-account:')));
    check('stored keys are keyed hashes: no raw email or address in any of them', keys.every((k) => !k.includes(o3.email) && !k.includes('@') && !k.includes(ip)));
    const schoolKeysBefore = (await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM rate_limit_counters WHERE "key" LIKE 'login-ip:%'`)[0]!.n;
    await login(app, o3.email, WRONG);
    check('an owner failure does not touch the school login counters', (await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM rate_limit_counters WHERE "key" LIKE 'login-ip:%'`)[0]!.n === schoolKeysBefore);
    const schoolStillOk = await app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: ip, payload: { schoolId: school.id, email: schoolEmail, password: SCHOOL_PASSWORD } });
    check('an address that exhausted its OWNER allowance can still use the school login (independent limits)', schoolStillOk.statusCode === 200);

    // per-email delay after wrong passwords, identical for a real and an unknown email (4th wrong: 1 s, 5th: 2 s)
    const timeIt = async (email: string): Promise<number[]> => {
      const ms: number[] = [];
      for (let i = 0; i < 5; i++) { const t0 = Date.now(); await login(app, email, WRONG); ms.push(Date.now() - t0); }
      return ms;
    };
    const o4 = await newOwner('delay');
    const realMs = await timeIt(o4.email);
    const ghostMs = await timeIt(`ghost-${RUN}@test.local`);
    check('wrong passwords for one email earn a progressive delay (the first three are fast)', realMs.slice(0, 3).every((m) => m < 900) && realMs[3]! >= 900 && realMs[4]! >= 1900, realMs.join(','));
    check('an UNKNOWN email earns exactly the same delays: the throttle reveals nothing about which owners exist', ghostMs.slice(0, 3).every((m) => m < 900) && ghostMs[3]! >= 900 && ghostMs[4]! >= 1900, ghostMs.join(','));
    const o3Good = await login(app, o4.email, OWNER_PASSWORD);
    check('a correct password is never delayed or refused because of earlier failures', o3Good.statusCode === 200);

    const failing: RateLimitStore = { hit: async () => { throw new Error('store down'); }, release: async () => { throw new Error('store down'); }, clear: async () => { throw new Error('store down'); } } as unknown as RateLimitStore;
    setDefaultRateLimitStore(failing);
    const outage = await login(app, o3.email, OWNER_PASSWORD);
    setDefaultRateLimitStore(undefined);
    check('if the shared counter store is down, owner login fails CLOSED (503), even with the correct password', outage.statusCode === 503 && !outage.headers['set-cookie'], `${outage.statusCode}`);

    // =====================================================================================================================================
    section('H. documentation');
    await app.ready();
    const spec = app.swagger() as { paths: Record<string, Record<string, { security?: Array<Record<string, unknown>>; tags?: string[] }>>; components?: { securitySchemes?: Record<string, { name?: string; in?: string }> } };
    check('the OpenAPI document lists login, logout and me under the Platform Auth tag', ['/api/platform/auth/login', '/api/platform/auth/logout', '/api/platform/auth/me'].every((p) => spec.paths[p] && Object.values(spec.paths[p]!).every((op) => op.tags?.includes('Platform Auth'))));
    check('logout and me declare the ownerCookieAuth scheme (not the school cookie); login declares none', !!spec.paths['/api/platform/auth/me']?.get?.security?.[0]?.ownerCookieAuth && !!spec.paths['/api/platform/auth/logout']?.post?.security?.[0]?.ownerCookieAuth && !spec.paths['/api/platform/auth/login']?.post?.security);
    check('the ownerCookieAuth scheme is a cookie named owner_session', spec.components?.securitySchemes?.ownerCookieAuth?.in === 'cookie' && spec.components?.securitySchemes?.ownerCookieAuth?.name === 'owner_session');
    check('no public owner registration route exists', !Object.keys(spec.paths).some((p) => /platform/.test(p) && /regist|signup|create/i.test(p)));
  } finally {
    setDefaultRateLimitStore(undefined);
    await app.close().catch(() => undefined);
    await prisma.platformOwner.deleteMany({ where: { email: { in: createdOwnerEmails } } });
    await prisma.school.delete({ where: { id: school.id } }).catch(() => undefined); // cascades to the admin and its sessions
    await prisma.$executeRaw`DELETE FROM rate_limit_counters WHERE "key" LIKE 'owner-login-%'`;
    await prisma.$disconnect();
  }

  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect().catch(() => undefined); process.exit(1); });
