// School administrator self-registration with one-time invitation codes (2026-12-11), against the real database and the real Fastify app (inject).
// Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-registration-invitations.ts
//
//   A  migration: admins.name optional, school_setup_tokens.revokedAt and its CHECK, the new audit actions
//   B  owner creation issues a code (shown once, hash only); invitation status (never the code)
//   C  registration: valid, then login; every refusal (malformed or unknown school id, malformed or wrong code, another school's code, consumed, expired,
//      revoked, weak password, invalid email) and that a refusal never burns the code; name optional; setupToken alias
//   D  the school must admit administrators: suspension and subscription restrictions (checked only with a valid code; the code survives)
//   E  first administrator only (SCHOOL_HAS_ADMIN), duplicate email rules, tenant isolation, untrusted fields ignored
//   F  owner operations: only the owner, generate / revoke / regenerate, no two active codes, status lifecycle
//   G  concurrency: one code used ten times at once; revoke racing a registration; concurrent generations
//   H  rate limiting of the public registration endpoint: per SCHOOL (not per client address) under a platform-wide ceiling
//   I  audit events and secrecy (no code or password in the audit trail, the responses or the logs)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { setDefaultRateLimitStore } from './src/middleware/rate-limit.distributed.js';
import { PlatformOwnerService } from './src/modules/platform-auth/platform-owner.service.js';
import { generateSetupToken, hashSetupToken, SETUP_TOKEN_PATTERN } from './src/modules/school/setup-token.js';
import { invitationStatus } from './src/modules/registration-invitation/registration-invitation.service.js';
import { hashPassword } from './src/utils/password.js';
import { resetOwnerOperationLimits } from './test-fixtures/owner-limit-reset.js';
import { resetRegistrationLimits } from './test-fixtures/registration-limit-reset.js';
import { registrationFailureAuditor } from './src/modules/admin/registration-failure-audit.js';

process.env.NODE_ENV = 'production';
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const ADMIN_ORIGIN = 'https://admin.example.com';
const SCHOOL_ORIGIN = 'https://school.example.com';
const RUN = Date.now().toString(36).toUpperCase();
const OWNER_PASSWORD = 'Owner#Pass-2031-xY';
const PASSWORD = 'Chosen#Reg-Pass-2031';
const COOKIE = '__Host-owner_session';
const A = (Math.random() * 200 | 0) + 20;
const B = (Math.random() * 250 | 0) + 1;
let ipN = 0;
const nextIp = (): string => { ipN++; return `172.${A}.${B + (ipN >> 8) % 4}.${ipN & 255}`; };
const baseEnv = { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: SCHOOL_ORIGIN, PLATFORM_ADMIN_URL: ADMIN_ORIGIN, TRUST_PROXY: 'loopback', PUBLIC_SCHOOL_REGISTRATION: 'disabled' };
const cookieLine = (h: unknown): string => (Array.isArray(h) ? h.join('|') : String(h ?? ''));
const tokenFrom = (setCookie: unknown, name: string): string => new RegExp(`${name.replace(/[-_]/g, '\\$&')}=([^;]*)`).exec(cookieLine(setCookie))?.[1] ?? '';
const dayStr = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const UNKNOWN_SCHOOL = '00000000-0000-4000-8000-00000000abcd';

type App = Awaited<ReturnType<typeof buildApp>>;
type Json = { success: boolean; message: string; code?: string; errors?: Record<string, string[]>; data?: any };
const createdSchoolIds: string[] = [];
const createdOwnerEmails: string[] = [];

/** stdout and stderr of everything written while `work` runs (pino logs to stdout). */
const captured = async <T,>(work: () => Promise<T>): Promise<{ result: T; output: string }> => {
  const chunks: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: unknown) => { chunks.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => { chunks.push(String(c)); return true; }) as typeof process.stderr.write;
  try { return { result: await work(), output: chunks.join('') }; } finally { process.stdout.write = out; process.stderr.write = err; }
};

async function main(): Promise<void> {
  const dbName = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!dbName.includes('e2e_test')) throw new Error(`Refusing to run: database "${dbName}" is not the disposable e2e database`);

  const app: App = await buildApp({ env: baseEnv });
  const ownerEmail = `ri-owner-${RUN.toLowerCase()}@test.local`;
  const o = await new PlatformOwnerService(prisma).createOwner({ name: 'Invitation Owner', email: ownerEmail, password: OWNER_PASSWORD });
  if (!o.ok) throw new Error('owner');
  createdOwnerEmails.push(ownerEmail);
  const ownerLogin = await app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email: ownerEmail, password: OWNER_PASSWORD } });
  const ownerTok = tokenFrom(ownerLogin.headers['set-cookie'], COOKIE);
  const asOwner = { cookie: `${COOKIE}=${ownerTok}`, origin: ADMIN_ORIGIN };

  const json = (r: { body: string }): Json => { try { return JSON.parse(r.body) as Json; } catch { return { success: false, message: r.body }; } };
  const own = async (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = asOwner) => {
    await resetOwnerOperationLimits(prisma); // this test drives one owner far past the per-owner limits on purpose; the limits themselves are tested in test-owner-rate-limits.ts
    const r = await app.inject({ method, url, remoteAddress: nextIp(), headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: r.statusCode, json: json(r), res: r };
  };
  let schoolN = 0;
  const makeSchool = async (extra: Record<string, unknown> = {}) => {
    const n = ++schoolN;
    const r = await own('POST', '/api/platform/schools', {
      schoolName: `Invite School ${RUN} ${n}`, shortCode: `RI-${RUN}-${n}`, schoolType: 'PRIMARY', subscriptionPlan: 'STANDARD', subscriptionStartDate: dayStr(-1), subscriptionEndDate: dayStr(365), ...extra,
    });
    if (r.status !== 201) throw new Error(`school ${n}: ${r.status} ${r.res.body.slice(0, 200)}`);
    createdSchoolIds.push(r.json.data.schoolId);
    return { id: r.json.data.schoolId as string, code: r.json.data.registrationInvitation.registrationCode as string, data: r.json.data, res: r.res };
  };
  let emailN = 0;
  const newEmail = () => `reg-${++emailN}-${RUN.toLowerCase()}@test.local`;
  const rawRegister = async (body: Record<string, unknown>, ip = nextIp()) => {
    const r = await app.inject({ method: 'POST', url: '/api/admin/register', remoteAddress: ip, payload: body });
    return { status: r.statusCode, json: json(r), text: r.body };
  };
  // the registration limits are not under test outside section H (which uses rawRegister): clear them so this suite's many quick attempts are not limited
  const register = async (body: Record<string, unknown>, ip = nextIp()) => { await resetRegistrationLimits(prisma); return rawRegister(body, ip); };
  const reg = (schoolId: string, registrationCode: string, over: Record<string, unknown> = {}) => register({ schoolId, registrationCode, email: newEmail(), password: PASSWORD, ...over });
  const login = async (schoolId: string, email: string, password = PASSWORD) => {
    const res = await app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: nextIp(), payload: { schoolId, email, password } });
    return { status: res.statusCode, json: json(res), token: tokenFrom(res.headers['set-cookie'], 'session_token') };
  };
  const row = (schoolId: string) => prisma.schoolSetupToken.findUnique({ where: { schoolId } });
  const admins = (schoolId: string) => prisma.admin.count({ where: { schoolId } });
  const events = (schoolId: string, action?: string) => prisma.platformAuditEvent.findMany({ where: { schoolId, ...(action ? { action: action as never } : {}) }, orderBy: { createdAt: 'asc' } });
  const expire = (schoolId: string) => prisma.$executeRaw`UPDATE "school_setup_tokens" SET "createdAt" = now() - interval '2 days', "expiresAt" = now() - interval '1 minute' WHERE "schoolId" = ${schoolId}`;
  const everyCode: string[] = [];

  try {
    // =====================================================================================================================================
    section('A. migration');
    const nameCol = await prisma.$queryRaw<Array<{ is_nullable: string }>>`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'admins' AND column_name = 'name'`;
    check('admins.name is optional (nullable)', nameCol[0]?.is_nullable === 'YES');
    const revCol = await prisma.$queryRaw<Array<{ data_type: string; is_nullable: string }>>`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'school_setup_tokens' AND column_name = 'revokedAt'`;
    check('school_setup_tokens.revokedAt exists (timestamp with time zone, nullable)', revCol[0]?.data_type === 'timestamp with time zone' && revCol[0].is_nullable === 'YES');
    const enumVals = (await prisma.$queryRaw<Array<{ v: string }>>`SELECT unnest(enum_range(NULL::"PlatformAuditAction"))::text AS v`).map((r) => r.v);
    check('the five new audit actions exist', ['REGISTRATION_INVITATION_CREATED', 'REGISTRATION_INVITATION_REVOKED', 'REGISTRATION_INVITATION_REGENERATED', 'SCHOOL_ADMIN_REGISTERED', 'SCHOOL_ADMIN_REGISTRATION_FAILED'].every((v) => enumVals.includes(v)));
    const legacy = await prisma.school.create({ data: { name: `Legacy Invite ${RUN}`, code: `RI-${RUN}-LEG` } });
    createdSchoolIds.push(legacy.id);
    const legacyAdmin = await prisma.admin.create({ data: { schoolId: legacy.id, name: 'Legacy Admin', email: `legacy-${RUN.toLowerCase()}@test.local`, passwordHash: await hashPassword(PASSWORD) } });
    const legacyLogin = await login(legacy.id, legacyAdmin.email);
    check('an existing administrator (with a name, no forced change) signs in exactly as before and /me still shows the name', legacyLogin.status === 200 && legacyLogin.json.data.mustChangePassword === false && (await app.inject({ method: 'GET', url: '/api/admin/me', headers: { cookie: `session_token=${legacyLogin.token}` } })).json().data.name === 'Legacy Admin');

    // =====================================================================================================================================
    section('B. owner creation issues a code; status never shows it');
    const S1 = await makeSchool();
    everyCode.push(S1.code);
    const inv = S1.data.registrationInvitation;
    check('creation returns a PENDING invitation with a one-time code of the agreed format and an expiry about 24 hours away', SETUP_TOKEN_PATTERN.test(S1.code) && inv.status === 'PENDING' && Math.abs(Date.parse(inv.expiresAt) - Date.now() - 24 * 3_600_000) < 120_000 && inv.adminCount === 0 && inv.canGenerate === false);
    check('the creation response is never cacheable', String(S1.res.headers['cache-control']).includes('no-store'));
    const r1 = await row(S1.id);
    check('only the SHA-256 hash is stored; the row is unconsumed and unrevoked; the code is nowhere in it', r1?.tokenHash === hashSetupToken(S1.code) && r1.consumedAt === null && r1.revokedAt === null && !JSON.stringify(r1).includes(S1.code));
    const st = await own('GET', `/api/platform/schools/${S1.id}/registration-invitation`);
    check('GET status: PENDING with its dates, adminCount 0, canGenerate false; never the code or the hash', st.status === 200 && st.json.data.status === 'PENDING' && st.json.data.adminCount === 0 && st.json.data.canGenerate === false && !st.res.body.includes(S1.code) && !st.res.body.includes(hashSetupToken(S1.code)) && !('registrationCode' in st.json.data));
    check('GET status of a school without any invitation (created before this feature): NONE', (await own('GET', `/api/platform/schools/${legacy.id}/registration-invitation`)).json.data.status === 'NONE');
    check('GET status: unknown school 404, malformed id 400', (await own('GET', `/api/platform/schools/${UNKNOWN_SCHOOL}/registration-invitation`)).status === 404 && (await own('GET', '/api/platform/schools/nope/registration-invitation')).status === 400);

    // =====================================================================================================================================
    section('C. registration and every refusal');
    const S2 = await makeSchool();
    everyCode.push(S2.code);
    const refusals: Array<[string, Record<string, unknown>, number]> = [
      ['a malformed school id', { schoolId: 'not-a-uuid', registrationCode: S2.code, email: newEmail(), password: PASSWORD }, 400],
      ['an unknown school id', { schoolId: UNKNOWN_SCHOOL, registrationCode: S2.code, email: newEmail(), password: PASSWORD }, 401],
      ['a malformed code', { schoolId: S2.id, registrationCode: 'not-a-code', email: newEmail(), password: PASSWORD }, 400],
      ['a wrong code (right format)', { schoolId: S2.id, registrationCode: generateSetupToken(), email: newEmail(), password: PASSWORD }, 401],
      ["another school's valid code", { schoolId: S2.id, registrationCode: S1.code, email: newEmail(), password: PASSWORD }, 401],
      ['a weak password', { schoolId: S2.id, registrationCode: S2.code, email: newEmail(), password: 'weakpass' }, 400],
      ['an invalid email', { schoolId: S2.id, registrationCode: S2.code, email: 'not-an-email', password: PASSWORD }, 400],
      ['no code at all', { schoolId: S2.id, email: newEmail(), password: PASSWORD }, 400],
      ['both registrationCode and the setupToken alias', { schoolId: S2.id, registrationCode: S2.code, setupToken: S2.code, email: newEmail(), password: PASSWORD }, 400],
    ];
    const bodies401: string[] = [];
    for (const [label, body, expected] of refusals) {
      const r = await register(body);
      if (r.status === 401) bodies401.push(r.text);
      check(`${label}: ${expected}`, r.status === expected, `${r.status} ${r.text.slice(0, 160)}`);
    }
    check('every 401 is the IDENTICAL body (an unknown school, a wrong code and another school\'s code cannot be told apart)', bodies401.length === 3 && new Set(bodies401).size === 1 && JSON.parse(bodies401[0]!).message === 'Invalid or expired registration code' && Object.keys(JSON.parse(bodies401[0]!)).sort().join() === 'message,success');
    check('none of the refusals burned a code or created an administrator', (await row(S2.id))?.consumedAt === null && (await row(S1.id))?.consumedAt === null && (await admins(S2.id)) === 0 && (await admins(S1.id)) === 0);

    const email2 = newEmail();
    const ok = await register({ schoolId: S2.id, registrationCode: `  ${S2.code}  `, email: email2.toUpperCase(), password: PASSWORD, role: 'OWNER', isActive: false, mustChangePassword: true, passwordHash: 'x' });
    check('a valid registration (school id + code + email + password; spaces around the code ignored): 201', ok.status === 201, ok.text.slice(0, 200));
    const a2 = ok.json.data;
    check('the response: the administrator of THIS school, no name, lower-case email, active, mustChangePassword false, no password hash', a2.schoolId === S2.id && a2.name === null && a2.email === email2 && a2.isActive === true && a2.mustChangePassword === false && !('passwordHash' in a2));
    const a2row = (await prisma.admin.findUnique({ where: { id: a2.id } }))!;
    check('untrusted extra fields (role, isActive, mustChangePassword, passwordHash) were ignored: the stored row is active, not forced to change, PBKDF2-hashed', a2row.isActive === true && a2row.mustChangePassword === false && /^pbkdf2\$/.test(a2row.passwordHash) && a2row.name === null);
    const r2 = await row(S2.id);
    check('the code is CONSUMED by exactly that administrator', !!r2?.consumedAt && r2.consumedByAdminId === a2.id && r2.revokedAt === null);
    const l2 = await login(S2.id, email2);
    check('LOGIN after registration: 200 with mustChangePassword false, and the school APIs work at once (no forced change)', l2.status === 200 && l2.json.data.mustChangePassword === false && (await app.inject({ method: 'GET', url: '/api/teachers', headers: { cookie: `session_token=${l2.token}` } })).statusCode === 200);
    const me2 = await app.inject({ method: 'GET', url: '/api/admin/me', headers: { cookie: `session_token=${l2.token}` } });
    check('/api/admin/me returns name null (not an invented name, not an empty string)', me2.statusCode === 200 && me2.json().data.name === null && me2.json().data.email === email2);
    check('the code cannot be used again (already consumed: the same 401)', (await reg(S2.id, S2.code)).status === 401 && (await admins(S2.id)) === 1);
    check('the owner sees the invitation CONSUMED, adminCount 1, canGenerate false', await (async () => { const s = await own('GET', `/api/platform/schools/${S2.id}/registration-invitation`); return s.json.data.status === 'CONSUMED' && s.json.data.adminCount === 1 && s.json.data.canGenerate === false && s.json.data.consumedAt !== null; })());

    const S3 = await makeSchool();
    everyCode.push(S3.code);
    const named = await register({ schoolId: S3.id, setupToken: S3.code, name: '  Named Admin  ', email: newEmail(), password: PASSWORD });
    check('the deprecated setupToken alias still works, and an optional name is stored (trimmed)', named.status === 201 && named.json.data.name === 'Named Admin');

    const S4 = await makeSchool();
    everyCode.push(S4.code);
    await expire(S4.id);
    check('an EXPIRED code: the same 401, and the owner sees EXPIRED with canGenerate true', (await reg(S4.id, S4.code)).status === 401 && (await own('GET', `/api/platform/schools/${S4.id}/registration-invitation`)).json.data.status === 'EXPIRED' && (await own('GET', `/api/platform/schools/${S4.id}/registration-invitation`)).json.data.canGenerate === true);

    const S5 = await makeSchool();
    everyCode.push(S5.code);
    const rev = await own('POST', `/api/platform/schools/${S5.id}/registration-invitation/revoke`);
    check('the owner REVOKES the pending code (200, status REVOKED)', rev.status === 200 && rev.json.data.status === 'REVOKED' && rev.json.data.revokedAt !== null && rev.json.data.canGenerate === true);
    check('a REVOKED code: the same 401, nothing created', (await reg(S5.id, S5.code)).status === 401 && (await admins(S5.id)) === 0);

    // =====================================================================================================================================
    section('D. the school must admit administrators');
    const S6 = await makeSchool();
    everyCode.push(S6.code);
    await prisma.school.update({ where: { id: S6.id }, data: { status: 'SUSPENDED' } });
    const susp = await reg(S6.id, S6.code);
    check('a SUSPENDED school with a valid code: 403 SCHOOL_SUSPENDED, nothing created', susp.status === 403 && susp.json.code === 'SCHOOL_SUSPENDED' && (await admins(S6.id)) === 0);
    check('...and the code was NOT burned (the claim was rolled back)', (await row(S6.id))?.consumedAt === null);
    check('a suspended school with a WRONG code is the generic 401: the suspension is not revealed without the code', (await reg(S6.id, generateSetupToken())).status === 401);
    await prisma.school.update({ where: { id: S6.id }, data: { status: 'ACTIVE' } });
    check('after reactivation the same code registers the administrator (201)', (await reg(S6.id, S6.code)).status === 201);

    const subCases: Array<[string, Record<string, unknown>, string]> = [
      ['EXPIRED', { status: 'EXPIRED' }, 'SUBSCRIPTION_EXPIRED'],
      ['CANCELLED', { status: 'CANCELLED' }, 'SUBSCRIPTION_CANCELLED'],
      ['SUSPENDED', { status: 'SUSPENDED' }, 'SUBSCRIPTION_SUSPENDED'],
      ['ACTIVE but ended yesterday', { status: 'ACTIVE', startDate: new Date(`${dayStr(-30)}T00:00:00Z`), endDate: new Date(`${dayStr(-1)}T00:00:00Z`) }, 'SUBSCRIPTION_EXPIRED'],
      ['ACTIVE but starting tomorrow', { status: 'ACTIVE', startDate: new Date(`${dayStr(1)}T00:00:00Z`), endDate: new Date(`${dayStr(30)}T00:00:00Z`) }, 'SUBSCRIPTION_NOT_STARTED'],
    ];
    const S7 = await makeSchool();
    everyCode.push(S7.code);
    for (const [label, data, expected] of subCases) {
      await prisma.schoolSubscription.update({ where: { schoolId: S7.id }, data: data as never });
      const r = await reg(S7.id, S7.code);
      check(`subscription ${label}: 403 ${expected}, code not burned`, r.status === 403 && r.json.code === expected && (await row(S7.id))?.consumedAt === null && (await admins(S7.id)) === 0, `${r.status} ${r.json.code}`);
    }
    await prisma.schoolSubscription.update({ where: { schoolId: S7.id }, data: { status: 'TRIAL', startDate: new Date(`${dayStr(-1)}T00:00:00Z`), endDate: new Date(`${dayStr(30)}T00:00:00Z`) } });
    check('a TRIAL subscription within its dates admits the registration (201)', (await reg(S7.id, S7.code)).status === 201);

    // =====================================================================================================================================
    section('E. first administrator only, email rules, tenant isolation');
    const S8 = await makeSchool();
    everyCode.push(S8.code);
    const preExisting = await prisma.admin.create({ data: { schoolId: S8.id, name: 'Already There', email: `there-${RUN.toLowerCase()}@test.local`, passwordHash: await hashPassword(PASSWORD) } });
    const hasAdmin = await reg(S8.id, S8.code);
    check('a school that already has an administrator: 409 SCHOOL_HAS_ADMIN with a VALID code, and the code is not burned', hasAdmin.status === 409 && hasAdmin.json.code === 'SCHOOL_HAS_ADMIN' && (await row(S8.id))?.consumedAt === null && (await admins(S8.id)) === 1);
    check('...the same email as that administrator is refused the same way (no duplicate within the school)', (await reg(S8.id, S8.code, { email: preExisting.email })).status === 409 && (await admins(S8.id)) === 1);
    const S9 = await makeSchool();
    everyCode.push(S9.code);
    const sameEmail = await reg(S9.id, S9.code, { email: email2 });
    check('the same email in ANOTHER school is allowed (the existing rule: emails are unique per school)', sameEmail.status === 201 && sameEmail.json.data.schoolId === S9.id);
    check('...and each sign-in reaches only its own school: S2\'s session cannot read S9 (tenant isolation)', (await app.inject({ method: 'GET', url: `/api/schools/${S9.id}`, headers: { cookie: `session_token=${l2.token}` } })).statusCode !== 200 && (await app.inject({ method: 'GET', url: `/api/schools/${S2.id}`, headers: { cookie: `session_token=${l2.token}` } })).statusCode === 200);
    const l9 = await login(S9.id, email2);
    check('...signing in to S9 with that email and password gives an S9 session, never S2', l9.status === 200 && (await app.inject({ method: 'GET', url: '/api/admin/me', headers: { cookie: `session_token=${l9.token}` } })).json().data.schoolId === S9.id);

    // =====================================================================================================================================
    section('F. owner operations');
    const S10 = await makeSchool();
    everyCode.push(S10.code);
    const base = `/api/platform/schools/${S10.id}/registration-invitation`;
    const noSession = await own('POST', base, undefined, { origin: ADMIN_ORIGIN });
    const asSchoolAdmin = await own('POST', base, undefined, { cookie: `session_token=${l2.token}`, origin: ADMIN_ORIGIN });
    const plantedSchoolCookie = await own('POST', `${base}/revoke`, undefined, { cookie: `${COOKIE}=${l2.token}`, origin: ADMIN_ORIGIN });
    const noOrigin = await own('POST', `${base}/revoke`, undefined, { cookie: asOwner.cookie });
    const wrongOrigin = await own('POST', base, undefined, { cookie: asOwner.cookie, origin: SCHOOL_ORIGIN });
    const statusAsSchool = await own('GET', base, undefined, { cookie: `session_token=${l2.token}` });
    check('generate/revoke/status need the OWNER: no session 401, a school admin session 401 (also planted under the owner cookie name), status as a school admin 401',
      noSession.status === 401 && asSchoolAdmin.status === 401 && plantedSchoolCookie.status === 401 && statusAsSchool.status === 401);
    check('even the owner is refused without the console Origin (403) on generate and revoke', noOrigin.status === 403 && wrongOrigin.status === 403);
    check('none of the refused requests changed the invitation', (await row(S10.id))?.tokenHash === hashSetupToken(S10.code) && (await row(S10.id))?.revokedAt === null);
    const dupGen = await own('POST', base);
    check('generating while a code is PENDING: 409 INVITATION_PENDING (never two usable codes), the current code unchanged', dupGen.status === 409 && dupGen.json.code === 'INVITATION_PENDING' && (await row(S10.id))?.tokenHash === hashSetupToken(S10.code));
    check('a body on generate/revoke is a 400', (await own('POST', base, { ttlHours: 1 })).status === 400 && (await own('POST', `${base}/revoke`, { reason: 'x' })).status === 400);
    const rv = await own('POST', `${base}/revoke`);
    check('revoke: 200 REVOKED', rv.status === 200 && rv.json.data.status === 'REVOKED');
    const rv2 = await own('POST', `${base}/revoke`);
    check('revoking again: 409 NO_PENDING_INVITATION', rv2.status === 409 && rv2.json.code === 'NO_PENDING_INVITATION');
    const gen = await own('POST', base);
    const newCode = gen.json.data?.registrationCode as string;
    everyCode.push(newCode);
    check('regenerate after revoking: 201, a NEW pending code (shown once, no-store), different from the old one', gen.status === 201 && SETUP_TOKEN_PATTERN.test(newCode) && newCode !== S10.code && gen.json.data.status === 'PENDING' && String(gen.res.headers['cache-control']).includes('no-store'));
    const r10 = await row(S10.id);
    check('the row now holds the new hash, unrevoked; still ONE row for the school', r10?.tokenHash === hashSetupToken(newCode) && r10.revokedAt === null && r10.consumedAt === null && (await prisma.schoolSetupToken.count({ where: { schoolId: S10.id } })) === 1);
    check('the old (revoked) code stays refused; the new code registers (201)', (await reg(S10.id, S10.code)).status === 401 && (await reg(S10.id, newCode)).status === 201);
    const genWithAdmin = await own('POST', base);
    check('generating for a school that now has an administrator: 409 SCHOOL_HAS_ADMIN, and the consumed row is untouched (rolled back)', genWithAdmin.status === 409 && genWithAdmin.json.code === 'SCHOOL_HAS_ADMIN' && (await row(S10.id))?.tokenHash === hashSetupToken(newCode) && !!(await row(S10.id))?.consumedAt);
    check('revoking a consumed code: 409 NO_PENDING_INVITATION', (await own('POST', `${base}/revoke`)).json.code === 'NO_PENDING_INVITATION');
    const genExpired = await own('POST', `/api/platform/schools/${S4.id}/registration-invitation`);
    everyCode.push(genExpired.json.data?.registrationCode);
    check('generating for a school whose code EXPIRED replaces it directly (201)', genExpired.status === 201 && (await reg(S4.id, genExpired.json.data.registrationCode)).status === 201);
    const genLegacyNoAdmin = await prisma.school.create({ data: { name: `No Row ${RUN}`, code: `RI-${RUN}-NOROW` } });
    createdSchoolIds.push(genLegacyNoAdmin.id);
    const first = await own('POST', `/api/platform/schools/${genLegacyNoAdmin.id}/registration-invitation`);
    everyCode.push(first.json.data?.registrationCode);
    check('a school with no invitation row and no administrator gets its first code (201)', first.status === 201 && first.json.data.status === 'PENDING');
    check('generate for an unknown school: 404; a school with an administrator and no row (legacy): 409 SCHOOL_HAS_ADMIN, nothing written',
      (await own('POST', `/api/platform/schools/${UNKNOWN_SCHOOL}/registration-invitation`)).status === 404 && (await own('POST', `/api/platform/schools/${legacy.id}/registration-invitation`)).json.code === 'SCHOOL_HAS_ADMIN' && (await row(legacy.id)) === null);
    check('revoke for an unknown school: 404', (await own('POST', `/api/platform/schools/${UNKNOWN_SCHOOL}/registration-invitation/revoke`)).status === 404);
    check('the status function: NONE, PENDING, CONSUMED (wins over everything), REVOKED, EXPIRED', (() => {
      const now = new Date('2030-01-01T00:00:00Z');
      const base2 = { createdAt: new Date('2029-12-31T00:00:00Z'), expiresAt: new Date('2030-01-02T00:00:00Z'), consumedAt: null, revokedAt: null };
      return invitationStatus(null, now) === 'NONE' && invitationStatus(base2, now) === 'PENDING' && invitationStatus({ ...base2, consumedAt: now }, now) === 'CONSUMED'
        && invitationStatus({ ...base2, revokedAt: now }, now) === 'REVOKED' && invitationStatus({ ...base2, expiresAt: now }, now) === 'EXPIRED';
    })());
    const sqlFails = async (sql: () => Promise<unknown>): Promise<boolean> => { try { await sql(); return false; } catch (e) { return /check|constraint|violat/i.test(String((e as Error).message) + JSON.stringify((e as { meta?: unknown }).meta ?? {})); } };
    check('CHECK: a code can never be both consumed and revoked', await sqlFails(() => prisma.$executeRaw`UPDATE "school_setup_tokens" SET "revokedAt" = now() WHERE "schoolId" = ${S2.id}`));

    // =====================================================================================================================================
    section('G. concurrency');
    const S11 = await makeSchool();
    everyCode.push(S11.code);
    const burst = await Promise.all(Array.from({ length: 10 }, () => reg(S11.id, S11.code)));
    const codes = burst.map((r) => r.status).sort();
    check('TEN simultaneous registrations with ONE code: exactly one 201, nine 401, never a 500', codes.filter((c) => c === 201).length === 1 && codes.filter((c) => c === 401).length === 9, codes.join(','));
    check('...exactly ONE administrator exists and the code is consumed by that one', (await admins(S11.id)) === 1 && (await row(S11.id))?.consumedByAdminId === burst.find((r) => r.status === 201)!.json.data.id);

    let raceOk = true;
    const raceOutcomes: string[] = [];
    for (let i = 0; i < 4; i++) {
      const S = await makeSchool();
      everyCode.push(S.code);
      const [revoke, registration] = await Promise.all([own('POST', `/api/platform/schools/${S.id}/registration-invitation/revoke`), reg(S.id, S.code)]);
      const rr = await row(S.id);
      const adminsNow = await admins(S.id);
      raceOutcomes.push(`${revoke.status}/${registration.status}`);
      const revokedWon = revoke.status === 200 && registration.status === 401 && !!rr?.revokedAt && !rr.consumedAt && adminsNow === 0;
      const registerWon = registration.status === 201 && revoke.status === 409 && !!rr?.consumedAt && !rr.revokedAt && adminsNow === 1;
      if (!(revokedWon || registerWon)) raceOk = false;
    }
    check('revoke racing a registration of the same code (4 times): always exactly one wins; never revoked AND consumed, never an administrator from a revoked code', raceOk, raceOutcomes.join(' '));

    const S12 = await makeSchool();
    everyCode.push(S12.code);
    await own('POST', `/api/platform/schools/${S12.id}/registration-invitation/revoke`);
    await resetOwnerOperationLimits(prisma);
    const gens = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: `/api/platform/schools/${S12.id}/registration-invitation`, remoteAddress: nextIp(), headers: asOwner })));
    const genCodes = gens.map((g) => g.statusCode).sort();
    for (const g of gens) if (g.statusCode === 201) everyCode.push(g.json().data.registrationCode);
    check('five simultaneous generations (replacing a revoked code): exactly one 201, four 409 INVITATION_PENDING; one usable code', genCodes.join(',') === '201,409,409,409,409' && gens.filter((g) => g.statusCode === 409).every((g) => g.json().code === 'INVITATION_PENDING'), genCodes.join(','));
    const winner = gens.find((g) => g.statusCode === 201)!.json().data.registrationCode as string;
    check('...the stored hash is the winner\'s code', (await row(S12.id))?.tokenHash === hashSetupToken(winner));
    const noRow = await prisma.school.create({ data: { name: `No Row 2 ${RUN}`, code: `RI-${RUN}-NOROW2` } });
    createdSchoolIds.push(noRow.id);
    await resetOwnerOperationLimits(prisma);
    const firstGens = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: `/api/platform/schools/${noRow.id}/registration-invitation`, remoteAddress: nextIp(), headers: asOwner })));
    for (const g of firstGens) if (g.statusCode === 201) everyCode.push(g.json().data.registrationCode);
    check('five simultaneous FIRST generations (no row yet): exactly one 201, the others 409 INVITATION_PENDING, never a 500', firstGens.map((g) => g.statusCode).sort().join(',') === '201,409,409,409,409', firstGens.map((g) => g.statusCode).join(','));

    // =====================================================================================================================================
    section('H. rate limiting');
    const S13 = await makeSchool();
    everyCode.push(S13.code);
    const S14 = await makeSchool();
    everyCode.push(S14.code);
    await resetRegistrationLimits(prisma);
    const limited: number[] = [];
    for (let i = 0; i < 10; i++) limited.push((await rawRegister({ schoolId: S13.id, registrationCode: generateSetupToken(), email: newEmail(), password: PASSWORD })).status); // a different address each time
    const eleventh = await rawRegister({ schoolId: S13.id, registrationCode: S13.code, email: newEmail(), password: PASSWORD });
    check('10 registration attempts per SCHOOL per hour, whatever the client address: the 11th (even with the VALID code, from a new address) is 429, before the code is looked at', limited.every((st) => st === 401) && eleventh.status === 429, `${limited.join(',')},${eleventh.status}`);
    check('...so the code is still pending and no administrator was created', (await row(S13.id))?.consumedAt === null && (await admins(S13.id)) === 0);
    const fixedIp = `10.${A}.${B}.250`;
    check('ANOTHER school is not affected, even from the same address (one school\'s flood stays in its own bucket)', (await rawRegister({ schoolId: S14.id, registrationCode: S14.code, email: newEmail(), password: PASSWORD }, fixedIp)).status === 201);

    // =====================================================================================================================================
    section('I. audit events and secrecy');
    await registrationFailureAuditor.settle(); // refused registrations are audited after the answer, not awaited by the request
    const created = await events(S10.id, 'REGISTRATION_INVITATION_CREATED');
    const revokedEv = await events(S10.id, 'REGISTRATION_INVITATION_REVOKED');
    const regenerated = await events(S10.id, 'REGISTRATION_INVITATION_REGENERATED');
    const registeredEv = await events(S10.id, 'SCHOOL_ADMIN_REGISTERED');
    check('REGISTRATION_INVITATION_CREATED at creation, by the owner, target the school', created.length === 1 && created[0]!.actorType === 'PLATFORM_OWNER' && created[0]!.actorId === o.owner.id && created[0]!.targetType === 'SCHOOL' && created[0]!.targetId === S10.id);
    check('REGISTRATION_INVITATION_REVOKED once (the refused second revoke wrote nothing)', revokedEv.length === 1 && revokedEv[0]!.actorId === o.owner.id);
    check('REGISTRATION_INVITATION_REGENERATED once, recording the previous status REVOKED (the refused generations wrote nothing)', regenerated.length === 1 && (regenerated[0]!.metadata as { previousStatus?: string }).previousStatus === 'REVOKED');
    check('SCHOOL_ADMIN_REGISTERED: actor the new administrator, target that administrator, with the email', registeredEv.length === 1 && registeredEv[0]!.actorType === 'SCHOOL_ADMIN' && registeredEv[0]!.targetType === 'ADMIN' && registeredEv[0]!.actorId === registeredEv[0]!.targetId);
    const failedS2 = (await events(S2.id, 'SCHOOL_ADMIN_REGISTRATION_FAILED')).map((e) => (e.metadata as { reason: string }).reason).sort();
    check('refused attempts against an existing school are audited with a reason category only (wrong code, another school\'s code, consumed)', JSON.stringify(failedS2) === JSON.stringify(['CODE_CONSUMED', 'INVALID_CODE', 'INVALID_CODE']), failedS2.join(','));
    const reasons = async (id: string) => (await events(id, 'SCHOOL_ADMIN_REGISTRATION_FAILED')).map((e) => (e.metadata as { reason: string }).reason);
    check('...an expired code CODE_EXPIRED, a revoked one CODE_REVOKED, a refused school SCHOOL_ACCESS_REFUSED (with its access code), an existing admin SCHOOL_HAS_ADMIN',
      (await reasons(S4.id)).includes('CODE_EXPIRED') && (await reasons(S5.id)).includes('CODE_REVOKED') && (await reasons(S8.id)).includes('SCHOOL_HAS_ADMIN')
      && (await events(S6.id, 'SCHOOL_ADMIN_REGISTRATION_FAILED')).some((e) => (e.metadata as { reason: string; accessCode?: string }).reason === 'SCHOOL_ACCESS_REFUSED' && (e.metadata as { accessCode?: string }).accessCode === 'SCHOOL_SUSPENDED'));
    check('a failed attempt is by SYSTEM (no actor) and a validation error (400) writes nothing', (await events(S2.id, 'SCHOOL_ADMIN_REGISTRATION_FAILED')).every((e) => e.actorType === 'SYSTEM' && e.actorId === null) && (await events(S2.id, 'SCHOOL_ADMIN_REGISTRATION_FAILED')).length === 3);
    check('an unknown school id writes no audit event (random ids cannot fill the trail)', (await prisma.platformAuditEvent.count({ where: { targetId: UNKNOWN_SCHOOL } })) === 0);
    const allText = JSON.stringify(await prisma.platformAuditEvent.findMany({ where: { schoolId: { in: createdSchoolIds } } }));
    const leakedCodes = everyCode.filter((c) => c && (allText.includes(c) || allText.includes(c.slice(4)) || allText.includes(hashSetupToken(c))));
    check(`no code (${everyCode.length}), no code hash and no password anywhere in the audit trail`, leakedCodes.length === 0 && !allText.includes(PASSWORD) && !/pbkdf2|passwordHash|tokenHash/i.test(allText));
    const auditApi = await own('GET', `/api/platform/audit-events?schoolId=${S10.id}&limit=200`);
    check('the audit-log API lists and filters the new actions', auditApi.status === 200 && ['REGISTRATION_INVITATION_CREATED', 'REGISTRATION_INVITATION_REVOKED', 'REGISTRATION_INVITATION_REGENERATED', 'SCHOOL_ADMIN_REGISTERED'].every((a) => auditApi.json.data.some((e: { action: string }) => e.action === a))
      && (await own('GET', '/api/platform/audit-events?action=SCHOOL_ADMIN_REGISTRATION_FAILED&limit=5')).status === 200);
    const detail = await own('GET', `/api/platform/schools/${S10.id}`);
    check('no owner read (detail, status, list, audit) contains a code or its hash', [detail, auditApi, await own('GET', `/api/platform/schools/${S10.id}/registration-invitation`), await own('GET', `/api/platform/schools?search=RI-${RUN}&limit=200`)].every((r) => everyCode.every((c) => !c || (!r.res.body.includes(c) && !r.res.body.includes(hashSetupToken(c))))));

    const { result, output } = await captured(async () => {
      const loud = await buildApp({ env: { ...baseEnv, LOG_LEVEL: 'info' } });
      const send = async (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) => loud.inject({ method, url, remoteAddress: nextIp(), headers, ...(payload !== undefined ? { payload: payload as never } : {}) });
      await resetOwnerOperationLimits(prisma);
      const c = (await send('POST', '/api/platform/schools', { schoolName: `Log School ${RUN}`, shortCode: `RI-${RUN}-LOG`, schoolType: 'PRIMARY', subscriptionPlan: 'STANDARD', subscriptionStartDate: dayStr(-1), subscriptionEndDate: dayStr(30) }, asOwner)).json();
      const id = c.data.schoolId as string;
      const code1 = c.data.registrationInvitation.registrationCode as string;
      await send('POST', `/api/platform/schools/${id}/registration-invitation/revoke`, undefined, asOwner);
      const code2 = (await send('POST', `/api/platform/schools/${id}/registration-invitation`, undefined, asOwner)).json().data.registrationCode as string;
      const wrong = generateSetupToken();
      await send('POST', '/api/admin/register', { schoolId: id, registrationCode: wrong, email: 'log-a@test.local', password: PASSWORD });
      await send('POST', '/api/admin/register', { schoolId: id, registrationCode: code1, email: 'log-b@test.local', password: PASSWORD });
      await send('POST', '/api/admin/register', { schoolId: id, registrationCode: code2, email: 'log-c@test.local', password: 'weakpass' });
      await send('POST', '/api/admin/register', { schoolId: id, registrationCode: code2, email: 'log-d@test.local', password: PASSWORD });
      await send('POST', '/api/admin/login', { schoolId: id, email: 'log-d@test.local', password: PASSWORD });
      await loud.close();
      return { id, codes: [code1, code2, wrong] };
    });
    createdSchoolIds.push(result.id);
    everyCode.push(...result.codes);
    check('with logging ON, no issued, revoked or rejected code, no code hash and no password appears in the log output', output.length > 0 && result.codes.every((c) => !output.includes(c) && !output.includes(c.slice(4)) && !output.includes(hashSetupToken(c))) && !output.includes(PASSWORD) && !output.includes('weakpass'), `${output.length} bytes`);

    await app.ready();
    const spec = JSON.stringify(app.swagger());
    check('the OpenAPI document contains no real code (only the format)', everyCode.every((c) => !c || !spec.includes(c)));
  } finally {
    setDefaultRateLimitStore(undefined);
    await app.close().catch(() => undefined);
    // The audit trail is append-only (a database trigger refuses UPDATE and DELETE): this test's events stay behind, harmlessly. Schools cascade to their admins,
    // sessions, subscriptions and invitations.
    await prisma.school.deleteMany({ where: { OR: [{ id: { in: createdSchoolIds } }, { code: { startsWith: `RI-${RUN}` } }] } });
    await prisma.platformOwner.deleteMany({ where: { email: { in: createdOwnerEmails } } });
    await resetOwnerOperationLimits(prisma);
    await prisma.$executeRaw`DELETE FROM rate_limit_counters WHERE "key" LIKE 'owner-login-%'`;
    await prisma.$disconnect();
  }

  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect().catch(() => undefined); process.exit(1); });
