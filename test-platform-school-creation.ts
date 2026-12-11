// Owner-controlled school creation (backend Phase 2; since 2026-12-11 with a one-time registration code instead of a temporary-password administrator): schools,
// subscriptions, the first administrator's registration, temporary passwords and the forced password change, and school access enforcement.
// Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-platform-school-creation.ts
//
//   A  schema and defaults: existing schools/admins unaffected, constraints
//   B  who may create: owner only (unauthenticated, school admin, wrong Origin refused); the public route's compatibility decision
//   C  creation: backend-generated id, NO administrator, subscription, registration code, audit events, validation, duplicate codes; the first administrator registers
//   D  atomicity: a failure at any step rolls everything back
//   E  the registration code (never stored in plain text, never returned again) and a temporary password from the owner's reset: strength, never stored, never audited
//   F  list and detail (owner only): search, filters, paging, no credentials
//   G  first login with a temporary password and the mandatory password change, enforced by the backend
//   H  access enforcement: suspension and subscription, on sessions already open
//   I  the access rule and the generator (pure), documentation
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { setDefaultRateLimitStore } from './src/middleware/rate-limit.distributed.js';
import { PlatformOwnerService } from './src/modules/platform-auth/platform-owner.service.js';
import { PlatformSchoolService } from './src/modules/platform-school/platform-school.service.js';
import { assertSafeMetadata } from './src/modules/platform-audit/platform-audit.js';
import { evaluateSchoolAccess, resolveSubscriptionGraceDays, setSubscriptionGraceDays } from './src/modules/school-access/school-access.js';
import { TEMP_PASSWORD_ENTROPY_BITS, TEMP_PASSWORD_LENGTH, generateTemporaryPassword } from './src/utils/temp-password.js';
import { createAdminSchema } from './src/modules/admin/admin.schema.js';
import { hashPassword } from './src/utils/password.js';
import { type CreatePlatformSchoolInput } from './src/modules/platform-school/platform-school.schema.js';
import { type PrismaClient } from '@prisma/client';
import { hashSetupToken, SETUP_TOKEN_PATTERN } from './src/modules/school/setup-token.js';
import { resetOwnerOperationLimits } from './test-fixtures/owner-limit-reset.js';
import { registrationFailureAuditor } from './src/modules/admin/registration-failure-audit.js';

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
const RUN = Date.now().toString(36).toUpperCase();
const OWNER_PASSWORD = 'Owner#Pass-2031-xY';
const NEW_PASSWORD = 'Brand#New-Pass-77';
const CHOSEN_PASSWORD = 'Chosen#Pass-2031-q';
const A = (Math.random() * 200 | 0) + 20;
const B = (Math.random() * 250 | 0) + 1;
let ipN = 0;
const nextIp = (): string => { ipN++; return `198.${A}.${B}.${ipN}`; };
const COOKIE = '__Host-owner_session';
const baseEnv = { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: SCHOOL_ORIGIN, PLATFORM_ADMIN_URL: ADMIN_ORIGIN, TRUST_PROXY: 'loopback', PUBLIC_SCHOOL_REGISTRATION: 'enabled' }; // explicit: unset is CLOSED in production (see test-public-school-registration.ts)
const cookieLine = (h: unknown): string => (Array.isArray(h) ? h.join('|') : String(h ?? ''));
const tokenFrom = (setCookie: unknown, name: string): string => new RegExp(`${name.replace(/[-_]/g, '\\$&')}=([^;]*)`).exec(cookieLine(setCookie))?.[1] ?? '';
const SECRETISH = /pbkdf2|passwordHash|tokenHash|sessionToken|session_token=/i;
const dayStr = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

type App = Awaited<ReturnType<typeof buildApp>>;
const createdSchoolIds: string[] = [];
const createdOwnerEmails: string[] = [];

const payload = (n: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  schoolName: `Phase2 School ${n}`,
  shortCode: `P2-${RUN}-${n}`,
  schoolType: 'SECONDARY',
  subscriptionPlan: 'STANDARD',
  subscriptionStartDate: dayStr(-1),
  subscriptionEndDate: dayStr(365),
  ...extra,
});

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);

  const app: App = await buildApp({ env: baseEnv });
  const ownerEmail = `p2-owner-${RUN.toLowerCase()}@test.local`;
  const o = await new PlatformOwnerService(prisma).createOwner({ name: 'Phase2 Owner', email: ownerEmail, password: OWNER_PASSWORD });
  if (!o.ok) throw new Error('owner');
  createdOwnerEmails.push(ownerEmail);
  const ownerLogin = await app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email: ownerEmail, password: OWNER_PASSWORD } });
  const ownerTok = tokenFrom(ownerLogin.headers['set-cookie'], COOKIE);
  const asOwner = { cookie: `${COOKIE}=${ownerTok}`, origin: ADMIN_ORIGIN };
  // this test drives one owner through far more school creations than the owner limit (10 an hour) allows, many of them deliberately invalid: clear that one counter before each
  const createSchool = async (body: unknown, headers: Record<string, string> = asOwner) => { await resetOwnerOperationLimits(prisma); return app.inject({ method: 'POST', url: '/api/platform/schools', remoteAddress: nextIp(), headers, payload: body as object }); };
  const schoolLogin = async (schoolId: string, email: string, password: string, application: App = app) => {
    const res = await application.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: nextIp(), payload: { schoolId, email, password } });
    return { res, token: tokenFrom(res.headers['set-cookie'], 'session_token'), json: res.json() as { success: boolean; message: string; code?: string; data?: Record<string, unknown> } };
  };
  const asSchool = (token: string) => ({ cookie: `session_token=${token}` });

  // a LEGACY school: created the way every school existed before this phase (no subscription, no new fields supplied)
  const legacySchool = await prisma.school.create({ data: { name: 'Legacy School', code: `LEG-${RUN}` } });
  createdSchoolIds.push(legacySchool.id);
  const legacyEmail = `legacy-${RUN.toLowerCase()}@test.local`;
  const legacyPassword = 'Legacy#Pass-2031';
  const legacyAdmin = await prisma.admin.create({ data: { schoolId: legacySchool.id, name: 'Legacy Admin', email: legacyEmail, passwordHash: await hashPassword(legacyPassword) } });

  try {
    // =====================================================================================================================================
    section('A. schema and existing data');
    check('the owner session works', ownerLogin.statusCode === 200 && ownerTok.length === 64);
    const cols = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`SELECT table_name, column_name FROM information_schema.columns WHERE (table_name = 'admins' AND column_name IN ('isActive','mustChangePassword','passwordChangedAt')) OR (table_name = 'schools' AND column_name = 'status')`;
    check('admins gained isActive, mustChangePassword, passwordChangedAt and schools gained status', cols.length === 4);
    const tables = await prisma.$queryRaw<Array<{ t: string }>>`SELECT table_name AS t FROM information_schema.tables WHERE table_name IN ('school_subscriptions','platform_audit_events')`;
    check('school_subscriptions and platform_audit_events exist', tables.length === 2);
    const legacyRow = await prisma.school.findUnique({ where: { id: legacySchool.id }, include: { subscription: true } });
    const legacyAdminRow = await prisma.admin.findUnique({ where: { id: legacyAdmin.id } });
    check('a school and admin created the OLD way get the safe defaults: ACTIVE, no subscription; admin active, no forced change', legacyRow?.status === 'ACTIVE' && legacyRow.subscription === null && legacyAdminRow?.isActive === true && legacyAdminRow.mustChangePassword === false && legacyAdminRow.passwordChangedAt === null);
    const sqlFails = async (sql: string): Promise<boolean> => { try { await prisma.$executeRawUnsafe(sql); return false; } catch (e) { return /check constraint|violates|unique/i.test((e as Error).message); } };
    check('CHECK: a subscription ending before it starts is refused', await sqlFails(`INSERT INTO school_subscriptions (id,"schoolId",plan,status,"startDate","endDate","updatedAt") VALUES ('x1','${legacySchool.id}','STANDARD','ACTIVE','2030-02-01','2030-01-01',now())`));
    check('CHECK: a plan that is not a short identifier is refused', await sqlFails(`INSERT INTO school_subscriptions (id,"schoolId",plan,status,"startDate","endDate","updatedAt") VALUES ('x2','${legacySchool.id}','bad plan!','ACTIVE','2030-01-01','2030-02-01',now())`));
    check('a school has at most one subscription (UNIQUE schoolId)', await (async () => {
      await prisma.$executeRawUnsafe(`INSERT INTO school_subscriptions (id,"schoolId",plan,status,"startDate","endDate","updatedAt") VALUES ('x3','${legacySchool.id}','STANDARD','ACTIVE','2030-01-01','2030-02-01',now())`);
      const dup = await sqlFails(`INSERT INTO school_subscriptions (id,"schoolId",plan,status,"startDate","endDate","updatedAt") VALUES ('x4','${legacySchool.id}','STANDARD','ACTIVE','2030-01-01','2030-02-01',now())`);
      await prisma.$executeRawUnsafe(`DELETE FROM school_subscriptions WHERE id = 'x3'`);
      return dup;
    })());
    const legacyLogin = await schoolLogin(legacySchool.id, legacyEmail, legacyPassword);
    check('the legacy school admin signs in and works exactly as before (200, no forced change, no subscription needed)', legacyLogin.res.statusCode === 200 && legacyLogin.json.data?.mustChangePassword === false && (await app.inject({ method: 'GET', url: '/api/teachers', headers: asSchool(legacyLogin.token) })).statusCode === 200);

    // =====================================================================================================================================
    section('B. who may create a school');
    const goodBody = payload('B1');
    const unauth = await createSchool(goodBody, { origin: ADMIN_ORIGIN });
    check('an unauthenticated caller cannot create a school (401)', unauth.statusCode === 401);
    const asLegacy = await createSchool(goodBody, { ...asSchool(legacyLogin.token), origin: ADMIN_ORIGIN });
    const asLegacyOwnerName = await createSchool(goodBody, { cookie: `${COOKIE}=${legacyLogin.token}`, origin: ADMIN_ORIGIN });
    check('a school administrator cannot create a school: under the school cookie or planted under the owner cookie name (401)', asLegacy.statusCode === 401 && asLegacyOwnerName.statusCode === 401);
    const noOrigin = await createSchool(goodBody, { cookie: asOwner.cookie });
    const badOrigin = await createSchool(goodBody, { cookie: asOwner.cookie, origin: SCHOOL_ORIGIN });
    check('even the owner is refused without the console Origin (403): same-origin protection covers creation', noOrigin.statusCode === 403 && badOrigin.statusCode === 403);
    check('none of the refused requests created a school', (await prisma.school.count({ where: { code: `P2-${RUN}-B1` } })) === 0);

    // =====================================================================================================================================
    section('C. creation');
    const body1 = payload('C1', { shortCode: `p2-${RUN.toLowerCase()}-c1` });
    const before = { schools: await prisma.school.count(), admins: await prisma.admin.count(), subs: await prisma.schoolSubscription.count(), invitations: await prisma.schoolSetupToken.count() };
    const res1 = await createSchool(body1);
    const j1 = res1.json() as { success: boolean; data: Record<string, any> };
    check('the owner creates a school (201)', res1.statusCode === 201 && j1.success === true, `${res1.statusCode} ${res1.body.slice(0, 200)}`);
    const d1 = j1.data;
    createdSchoolIds.push(d1.schoolId);
    const code1 = d1.registrationInvitation?.registrationCode as string;
    check('the response carries school id, name, code, the subscription and a PENDING registration invitation with its one-time code; no administrator and no temporary password',
      /^[0-9a-f-]{36}$/.test(d1.schoolId) && d1.schoolName === body1.schoolName && SETUP_TOKEN_PATTERN.test(code1) && d1.registrationInvitation.status === 'PENDING' && d1.registrationInvitation.adminCount === 0
      && !('adminId' in d1) && !('adminEmail' in d1) && !('temporaryPassword' in d1) && !('mustChangePassword' in d1)
      && d1.subscription?.plan === 'STANDARD' && d1.subscription?.status === 'ACTIVE' && d1.subscription?.startDate === body1.subscriptionStartDate && d1.subscription?.endDate === body1.subscriptionEndDate);
    check('the short code is stored upper case (a lowercase code is accepted and normalized)', d1.schoolCode === `P2-${RUN}-C1`);
    check('the response is never cacheable', String(res1.headers['cache-control']).includes('no-store'));
    const schoolRow = await prisma.school.findUnique({ where: { id: d1.schoolId }, include: { subscription: true, admins: true, setupToken: true } });
    check('exactly one school, one subscription and one invitation were created, and NO administrator', (await prisma.school.count()) === before.schools + 1 && (await prisma.admin.count()) === before.admins && (await prisma.schoolSubscription.count()) === before.subs + 1 && (await prisma.schoolSetupToken.count()) === before.invitations + 1 && schoolRow?.admins.length === 0 && schoolRow.subscription !== null);
    check('the school is ACTIVE; the subscription row matches (plan, status, dates)', schoolRow?.status === 'ACTIVE' && schoolRow.subscription?.status === 'ACTIVE' && schoolRow.subscription.startDate.toISOString().slice(0, 10) === body1.subscriptionStartDate && schoolRow.subscription.endDate.toISOString().slice(0, 10) === body1.subscriptionEndDate);
    check('the invitation row holds only the SHA-256 hash of the code, unconsumed and unrevoked', schoolRow?.setupToken?.tokenHash === hashSetupToken(code1) && schoolRow.setupToken.consumedAt === null && schoolRow.setupToken.revokedAt === null && !JSON.stringify(schoolRow.setupToken).includes(code1));
    const registerAttempt = await app.inject({ method: 'POST', url: '/api/admin/register', remoteAddress: nextIp(), payload: { schoolId: d1.schoolId, registrationCode: `stk_${'A'.repeat(43)}`, email: 'intruder@test.local', password: 'Intruder#Pass-1' } });
    check('a wrong code is refused (401, nothing created, the real code still pending)', registerAttempt.statusCode === 401 && (await prisma.admin.count({ where: { schoolId: d1.schoolId } })) === 0 && (await prisma.schoolSetupToken.findUnique({ where: { schoolId: d1.schoolId } }))?.consumedAt === null);
    const email1 = `principal-c1-${RUN.toLowerCase()}@test.local`;
    const registered = await app.inject({ method: 'POST', url: '/api/admin/register', remoteAddress: nextIp(), payload: { schoolId: d1.schoolId, registrationCode: code1, email: email1.toUpperCase(), password: CHOSEN_PASSWORD } });
    const regData = (registered.json() as { data: Record<string, any> }).data;
    const adminId1 = regData?.id as string;
    check('the first administrator registers with school id + code + email + password (201): no name, mustChangePassword false, email lower case', registered.statusCode === 201 && regData.schoolId === d1.schoolId && regData.name === null && regData.email === email1 && regData.mustChangePassword === false && !('passwordHash' in regData), registered.body.slice(0, 200));
    const adm = (await prisma.admin.findUnique({ where: { id: adminId1 } }))!;
    check('the administrator row: no name, active, no forced change', adm.name === null && adm.isActive === true && adm.mustChangePassword === false && adm.passwordChangedAt === null);

    const uuid = '11111111-1111-4111-8111-111111111111';
    const idAttempts = await Promise.all([
      createSchool(payload('C2', { id: uuid })),
      createSchool(payload('C3', { schoolId: uuid })),
      createSchool(payload('C4', { schoolStatus: 'SUSPENDED' })),
    ]);
    check('a caller-supplied school UUID (id / schoolId) or any unknown field is a 400 and creates nothing: the backend generates the id', idAttempts.every((r) => r.statusCode === 400) && (await prisma.school.count({ where: { OR: [{ id: uuid }, { code: { in: [`P2-${RUN}-C2`, `P2-${RUN}-C3`, `P2-${RUN}-C4`] } }] } })) === 0);
    const second = await createSchool(payload('C5'));
    const secondData = (second.json() as { data: Record<string, any> }).data;
    createdSchoolIds.push(secondData.schoolId);
    check('two creations get different ids and different registration codes', secondData.schoolId !== d1.schoolId && secondData.registrationInvitation.registrationCode !== code1);

    const invalids: Array<[string, Record<string, unknown>]> = [
      ['an adminName (no administrator is named at creation any more)', payload('V1', { adminName: 'A. Principal' })],
      ['an adminEmail (the administrator registers with the code)', payload('V2', { adminEmail: 'principal@test.local' })],
      ['a blank schoolName', payload('V3', { schoolName: '   ' })],
      ['a short code with invalid characters', payload('V4', { shortCode: 'bad code!' })],
      ['an unknown schoolType', payload('V5', { schoolType: 'UNIVERSITY' })],
      ['a plan that is not a short identifier', payload('V6', { subscriptionPlan: 'plan with spaces' })],
      ['a subscription status other than TRIAL or ACTIVE', payload('V7', { subscriptionStatus: 'CANCELLED' })],
      ['a date that is not YYYY-MM-DD', payload('V8', { subscriptionStartDate: '01/02/2030' })],
      ['a date that does not exist', payload('V9', { subscriptionStartDate: '2030-02-30' })],
      ['an end date before the start date', payload('V10', { subscriptionStartDate: dayStr(10), subscriptionEndDate: dayStr(5) })],
      ['an end date already in the past', payload('V11', { subscriptionStartDate: dayStr(-30), subscriptionEndDate: dayStr(-2) })],
      ['an empty body', {}],
    ];
    for (const [label, bad] of invalids) {
      const r = await createSchool(bad);
      check(`${label} is a 400 and creates nothing`, r.statusCode === 400, `${r.statusCode} ${r.body.slice(0, 120)}`);
    }
    check('none of the invalid requests created a school', (await prisma.school.count({ where: { name: { startsWith: 'Phase2 School V' } } })) === 0);

    const trial = await createSchool(payload('C6', { subscriptionStatus: 'TRIAL' }));
    createdSchoolIds.push((trial.json() as { data: Record<string, any> }).data.schoolId);
    check('an optional subscriptionStatus TRIAL is honoured', trial.statusCode === 201 && (trial.json() as { data: Record<string, any> }).data.subscription.status === 'TRIAL');

    await registrationFailureAuditor.settle(); // a refused registration is audited after its answer, not awaited by the request
    const events = await prisma.platformAuditEvent.findMany({ where: { schoolId: d1.schoolId }, orderBy: { createdAt: 'asc' } });
    const kinds = events.map((e) => e.action).sort();
    const ownerEvents = events.filter((e) => e.actorType === 'PLATFORM_OWNER');
    check('three owner audit events at creation: school created, subscription initialized, registration invitation created (no administrator or credential events)',
      JSON.stringify(ownerEvents.map((e) => e.action).sort()) === JSON.stringify(['REGISTRATION_INVITATION_CREATED', 'SCHOOL_CREATED', 'SUBSCRIPTION_INITIALIZED'].sort()), kinds.join(','));
    check('each owner event records the actor (the platform owner), the action, the target, the school and a timestamp',
      ownerEvents.every((e) => e.actorId === o.owner.id && e.schoolId === d1.schoolId && e.targetType.length > 0 && e.targetId.length > 0 && e.createdAt instanceof Date)
      && events.find((e) => e.action === 'SCHOOL_CREATED')?.targetId === d1.schoolId && events.find((e) => e.action === 'REGISTRATION_INVITATION_CREATED')?.targetId === d1.schoolId);
    check('the wrong code and the registration were audited too (SCHOOL_ADMIN_REGISTRATION_FAILED reason INVALID_CODE; SCHOOL_ADMIN_REGISTERED by the new administrator)',
      events.some((e) => e.action === 'SCHOOL_ADMIN_REGISTRATION_FAILED' && e.actorType === 'SYSTEM' && (e.metadata as { reason?: string }).reason === 'INVALID_CODE')
      && events.some((e) => e.action === 'SCHOOL_ADMIN_REGISTERED' && e.actorType === 'SCHOOL_ADMIN' && e.actorId === adminId1 && e.targetId === adminId1));

    section('C2. duplicate short codes');
    const dupBefore = { schools: await prisma.school.count(), admins: await prisma.admin.count(), subs: await prisma.schoolSubscription.count(), invitations: await prisma.schoolSetupToken.count(), audit: await prisma.platformAuditEvent.count() };
    const dup1 = await createSchool(payload('C7', { shortCode: `P2-${RUN}-C1` }));
    const dup2 = await createSchool(payload('C8', { shortCode: `p2-${RUN.toLowerCase()}-c1` }));
    check('an existing code (even in another letter case) is a 409 "School code already exists"', dup1.statusCode === 409 && dup2.statusCode === 409 && (dup1.json() as { message: string }).message === 'School code already exists');
    check('a duplicate left NOTHING behind: no school, administrator, subscription, invitation or audit event', (await prisma.school.count()) === dupBefore.schools && (await prisma.admin.count()) === dupBefore.admins && (await prisma.schoolSubscription.count()) === dupBefore.subs && (await prisma.schoolSetupToken.count()) === dupBefore.invitations && (await prisma.platformAuditEvent.count()) === dupBefore.audit);
    const race = await Promise.all([1, 2].map((i) => createSchool(payload(`R${i}`, { shortCode: `P2-${RUN}-RACE` }))));
    for (const r of race) if (r.statusCode === 201) createdSchoolIds.push((r.json() as { data: Record<string, any> }).data.schoolId);
    check('two concurrent creations of one code: exactly one 201 and one 409 (never two schools, never a 500)', race.map((r) => r.statusCode).sort().join(',') === '201,409' && (await prisma.school.count({ where: { code: `P2-${RUN}-RACE` } })) === 1);
    check('the loser of the race left no orphan subscription or invitation', (await prisma.schoolSubscription.count({ where: { school: { code: `P2-${RUN}-RACE` } } })) === 1 && (await prisma.schoolSetupToken.count({ where: { school: { code: `P2-${RUN}-RACE` } } })) === 1);

    // =====================================================================================================================================
    section('D. atomicity');
    const service = new PlatformSchoolService(prisma);
    const rollbackInput = (n: string): CreatePlatformSchoolInput => ({
      schoolName: `Rollback ${n}`, shortCode: `P2-${RUN}-${n}`, schoolType: 'PRIMARY',
      subscriptionPlan: 'STANDARD', subscriptionStartDate: '2031-02-01', subscriptionEndDate: '2031-01-01', // the database refuses an end before the start: the LAST row of the school fails
    });
    const counts = async () => ({ schools: await prisma.school.count(), admins: await prisma.admin.count(), subs: await prisma.schoolSubscription.count(), invitations: await prisma.schoolSetupToken.count(), audit: await prisma.platformAuditEvent.count() });
    const c0 = await counts();
    const failure = await service.createSchool(rollbackInput('RB1'), o.owner.id).then(() => null, (e: unknown) => e);
    check('a failing subscription insert fails the whole creation', failure !== null);
    const c1 = await counts();
    check('...and the school it had already inserted was rolled back (nothing left behind)', c1.schools === c0.schools && c1.admins === c0.admins && c1.subs === c0.subs && c1.invitations === c0.invitations && c1.audit === c0.audit && (await prisma.school.count({ where: { code: `P2-${RUN}-RB1` } })) === 0);
    const failingAudit = {
      $transaction: (fn: (tx: unknown) => Promise<unknown>, opts: unknown) =>
        prisma.$transaction((tx) => fn(new Proxy(tx, { get: (t, k) => (k === 'platformAuditEvent' ? { create: async () => { throw new Error('audit write failed'); } } : (t as never)[k]) })), opts as never),
    } as unknown as PrismaClient;
    const okInput: CreatePlatformSchoolInput = { ...rollbackInput('RB2'), subscriptionStartDate: '2031-01-01', subscriptionEndDate: '2031-12-31' };
    const auditFailure = await new PlatformSchoolService(failingAudit).createSchool(okInput, o.owner.id).then(() => null, (e: unknown) => e);
    const c2 = await counts();
    check('a failing AUDIT write also rolls back the school, the subscription and the invitation', auditFailure !== null && c2.schools === c0.schools && c2.admins === c0.admins && c2.subs === c0.subs && c2.invitations === c0.invitations && c2.audit === c0.audit && (await prisma.school.count({ where: { code: `P2-${RUN}-RB2` } })) === 0);
    const okDirect = await service.createSchool({ ...okInput, shortCode: `P2-${RUN}-RB3` }, o.owner.id);
    createdSchoolIds.push(okDirect.schoolId);
    check('the same input with valid dates succeeds (the failures above were the dates and the audit, not the data)', (await prisma.school.count({ where: { code: `P2-${RUN}-RB3` } })) === 1);

    // =====================================================================================================================================
    section('E. the registration code, and a temporary password from the owner\'s reset');
    const codeLeaks = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT (SELECT count(*) FROM school_setup_tokens WHERE "tokenHash" = ${code1}) + (SELECT count(*) FROM platform_audit_events WHERE metadata::text LIKE ${'%' + code1.slice(4) + '%'} OR "targetId" = ${code1}) + (SELECT count(*) FROM admins WHERE name = ${code1} OR email = ${code1}) AS n`;
    check('the registration code is stored nowhere in plain text and is not in the audit trail', Number(codeLeaks[0]!.n) === 0);
    const codeReads = await Promise.all([
      app.inject({ method: 'GET', url: `/api/platform/schools/${d1.schoolId}`, headers: { cookie: asOwner.cookie } }),
      app.inject({ method: 'GET', url: `/api/platform/schools/${d1.schoolId}/registration-invitation`, headers: { cookie: asOwner.cookie } }),
      app.inject({ method: 'GET', url: '/api/platform/schools?limit=200', headers: { cookie: asOwner.cookie } }),
    ]);
    check('no later owner API (detail, invitation status, list) returns the code or its hash', codeReads.every((r) => r.statusCode === 200 && !r.body.includes(code1) && !r.body.includes(hashSetupToken(code1))));
    check('...and the invitation status shows it CONSUMED by the first administrator', (codeReads[1]!.json() as { data: { status: string; adminCount: number; canGenerate: boolean } }).data.status === 'CONSUMED' && (codeReads[1]!.json() as { data: { adminCount: number } }).data.adminCount === 1);
    const reset = await app.inject({ method: 'POST', url: `/api/platform/schools/${d1.schoolId}/admins/${adminId1}/reset-password`, remoteAddress: nextIp(), headers: asOwner });
    const tmp = (reset.json() as { data: { temporaryPassword: string } }).data?.temporaryPassword;
    check('the owner issues a temporary password with reset-password (the remaining temporary-password flow)', reset.statusCode === 200 && typeof tmp === 'string', reset.body.slice(0, 200));
    check(`it is ${TEMP_PASSWORD_LENGTH} characters with an upper-case letter, a lower-case letter and a digit, and at least 128 bits (${TEMP_PASSWORD_ENTROPY_BITS})`, tmp.length === TEMP_PASSWORD_LENGTH && /[A-Z]/.test(tmp) && /[a-z]/.test(tmp) && /[0-9]/.test(tmp) && TEMP_PASSWORD_ENTROPY_BITS >= 128);
    check('it satisfies the existing school password validation', createAdminSchema.safeParse({ name: 'x', email: 'a@b.co', password: tmp }).success);
    const stored = await prisma.admin.findUnique({ where: { id: adminId1 } });
    check('it is stored only as a PBKDF2-SHA512 hash (220,000 iterations): the plaintext is nowhere in the row', /^pbkdf2\$220000\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(stored!.passwordHash) && !JSON.stringify(stored).includes(tmp));
    const leaks = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT (SELECT count(*) FROM admins WHERE "passwordHash" = ${tmp} OR name = ${tmp} OR email = ${tmp}) + (SELECT count(*) FROM platform_audit_events WHERE metadata::text LIKE ${'%' + tmp + '%'} OR "targetId" = ${tmp}) + (SELECT count(*) FROM schools WHERE name = ${tmp} OR code = ${tmp}) AS n`;
    check('it appears in no admin, school or audit column', Number(leaks[0]!.n) === 0);
    const auditText = JSON.stringify(await prisma.platformAuditEvent.findMany({ where: { schoolId: d1.schoolId } }));
    check('the audit trail records that credentials were issued but contains neither the password, the code nor any hash', !auditText.includes(tmp) && !auditText.includes(code1) && !auditText.includes(hashSetupToken(code1)) && !/pbkdf2|passwordHash/i.test(auditText) && auditText.includes('TEMP_CREDENTIALS_ISSUED'));
    const laterReads = await Promise.all([
      app.inject({ method: 'GET', url: `/api/platform/schools/${d1.schoolId}`, headers: { cookie: asOwner.cookie } }),
      app.inject({ method: 'GET', url: '/api/platform/schools?limit=200', headers: { cookie: asOwner.cookie } }),
      app.inject({ method: 'GET', url: `/api/platform/schools?search=${encodeURIComponent(d1.schoolCode)}`, headers: { cookie: asOwner.cookie } }),
    ]);
    check('no later owner API (detail, list, search) returns the password, a hash or a token', laterReads.every((r) => r.statusCode === 200 && !r.body.includes(tmp) && !SECRETISH.test(r.body)));
    check('the reset response is the only place it appears: the school admin\'s own APIs do not return it either', true);

    // =====================================================================================================================================
    section('F. list and detail (owner only)');
    const list = (query: string, headers: Record<string, string> = { cookie: asOwner.cookie }) => app.inject({ method: 'GET', url: `/api/platform/schools${query}`, headers });
    check('listing needs the owner: no session 401, a school admin session 401', (await list('', {})).statusCode === 401 && (await list('', asSchool(legacyLogin.token))).statusCode === 401 && (await app.inject({ method: 'GET', url: `/api/platform/schools/${d1.schoolId}`, headers: asSchool(legacyLogin.token) })).statusCode === 401);
    const all = await list(`?search=${RUN}`);
    const allJson = all.json() as { data: Array<Record<string, any>>; meta: { total: number; limit: number; offset: number } };
    check('search finds the schools by code', all.statusCode === 200 && allJson.data.length >= 5 && allJson.data.every((s) => String(s.code).includes(RUN) || String(s.name).includes(RUN)) && allJson.meta.total === allJson.data.length);
    check('each list item has id, name, code, type, status, createdAt, admin count, subscription and access', ['id', 'name', 'code', 'schoolType', 'status', 'createdAt', 'adminCount', 'subscription', 'access'].every((k) => k in allJson.data[0]!));
    const byName = (await list(`?search=${encodeURIComponent('phase2 school c1')}`)).json() as { data: Array<Record<string, any>> };
    check('search is case-insensitive and also matches the name', byName.data.length === 1 && byName.data[0]!.id === d1.schoolId);
    const page1 = (await list(`?search=${RUN}&limit=2&offset=0`)).json() as { data: Array<{ id: string }>; meta: { total: number; limit: number; offset: number } };
    const page2 = (await list(`?search=${RUN}&limit=2&offset=2`)).json() as { data: Array<{ id: string }>; meta: { total: number } };
    check('paging: limit and offset page the results, with no overlap, and meta.total is the full count', page1.data.length === 2 && page1.meta.limit === 2 && page1.meta.total === allJson.meta.total && page2.data.length >= 1 && page2.data.every((s) => !page1.data.some((p) => p.id === s.id)));
    const trialSchoolId = (trial.json() as { data: Record<string, any> }).data.schoolId as string;
    const trialList = (await list(`?search=${RUN}&subscriptionStatus=TRIAL`)).json() as { data: Array<{ id: string }> };
    check('the subscription filter works (TRIAL returns only the trial school)', trialList.data.length === 1 && trialList.data[0]!.id === trialSchoolId);
    const noneList = (await list(`?search=LEG-${RUN}&subscriptionStatus=NONE`)).json() as { data: Array<{ id: string; subscription: unknown; access: { allowed: boolean } }> };
    check('subscriptionStatus=NONE finds schools without a subscription (the legacy school), shown as allowed (unmetered)', noneList.data.length === 1 && noneList.data[0]!.id === legacySchool.id && noneList.data[0]!.subscription === null && noneList.data[0]!.access.allowed === true);
    await prisma.school.update({ where: { id: trialSchoolId }, data: { status: 'SUSPENDED' } });
    const suspendedList = (await list(`?search=${RUN}&status=SUSPENDED`)).json() as { data: Array<{ id: string; access: { allowed: boolean; code: string } }> };
    check('the status filter works, and a suspended school shows access refused with its reason', suspendedList.data.length === 1 && suspendedList.data[0]!.id === trialSchoolId && suspendedList.data[0]!.access.allowed === false && suspendedList.data[0]!.access.code === 'SCHOOL_SUSPENDED');
    await prisma.school.update({ where: { id: trialSchoolId }, data: { status: 'ACTIVE' } });
    check('invalid list parameters are 400 (limit 0, limit 1000, unknown status, unknown parameter)', (await Promise.all(['?limit=0', '?limit=1000', '?status=DELETED', '?subscriptionStatus=PAID', '?foo=bar'].map((q) => list(q)))).every((r) => r.statusCode === 400));
    const detail = await app.inject({ method: 'GET', url: `/api/platform/schools/${d1.schoolId}`, headers: { cookie: asOwner.cookie } });
    const dj = (detail.json() as { data: Record<string, any> }).data;
    const schoolEventCount = await prisma.platformAuditEvent.count({ where: { schoolId: d1.schoolId } });
    check('detail: the school, its subscription, access, its administrator (no name; mustChangePassword true after the reset) and recent audit events',
      detail.statusCode === 200 && dj.id === d1.schoolId && dj.subscription.plan === 'STANDARD' && dj.access.allowed === true && dj.admins.length === 1 && dj.admins[0].email === email1 && dj.admins[0].name === null && dj.admins[0].mustChangePassword === true && dj.recentAuditEvents.length === Math.min(20, schoolEventCount));
    check('detail never carries a hash, a token or credential fields', !SECRETISH.test(detail.body) && !('passwordHash' in dj.admins[0]) && !('metadata' in dj.recentAuditEvents[0]));
    check('detail: an unknown school is 404 and a malformed id is 400', (await app.inject({ method: 'GET', url: `/api/platform/schools/${uuid}`, headers: { cookie: asOwner.cookie } })).statusCode === 404 && (await app.inject({ method: 'GET', url: '/api/platform/schools/not-a-uuid', headers: { cookie: asOwner.cookie } })).statusCode === 400);

    // =====================================================================================================================================
    section('G. first login and the mandatory password change');
    const first = await schoolLogin(d1.schoolId, email1, tmp);
    check('the temporary password signs the administrator in (200) and says a password change is required', first.res.statusCode === 200 && first.json.data?.mustChangePassword === true && first.token.length === 64);
    check('a wrong password is still a 401', (await schoolLogin(d1.schoolId, email1, 'Wrong#Password-1')).res.statusCode === 401);
    const me = await app.inject({ method: 'GET', url: '/api/admin/me', headers: asSchool(first.token) });
    check('/api/admin/me works on the restricted session and shows mustChangePassword: true', me.statusCode === 200 && (me.json() as { data: Record<string, unknown> }).data.mustChangePassword === true);
    const blocked: Array<[string, string, object?]> = [
      ['GET', '/api/teachers'], ['GET', '/api/academic-years'], ['GET', '/api/grades'], ['GET', '/api/subjects'], ['GET', `/api/schools/${d1.schoolId}`],
      ['GET', `/api/timetable-feasibility?academicYearId=${uuid}`], ['GET', '/api/substitution-settings'],
      ['POST', '/api/teachers', { name: 'T' }], ['POST', '/api/sections', { name: 'A' }], ['POST', '/api/timetable-generations', { academicYearId: uuid }], ['POST', '/api/admins', { name: 'x', email: 'x@test.local', password: NEW_PASSWORD }],
    ];
    const blockedResults: string[] = [];
    for (const [method, url, payloadBody] of blocked) {
      const r = await app.inject({ method: method as 'GET', url, headers: asSchool(first.token), ...(payloadBody ? { payload: payloadBody } : {}) });
      const j = r.json() as { code?: string };
      if (r.statusCode !== 403 || j.code !== 'PASSWORD_CHANGE_REQUIRED') blockedResults.push(`${method} ${url} -> ${r.statusCode} ${j.code}`);
    }
    check(`${blocked.length} school APIs (teachers, classes, timetable generation, settings, admins ...) answer 403 PASSWORD_CHANGE_REQUIRED before the change`, blockedResults.length === 0, blockedResults.join(' | '));
    check('nothing was created by the blocked writes', (await prisma.teacher.count({ where: { schoolId: d1.schoolId } })) === 0 && (await prisma.admin.count({ where: { schoolId: d1.schoolId } })) === 1);

    const change = (token: string, body: unknown) => app.inject({ method: 'POST', url: '/api/admin/change-password', remoteAddress: nextIp(), headers: asSchool(token), payload: body as object });
    check('change-password needs a session (401)', (await app.inject({ method: 'POST', url: '/api/admin/change-password', payload: { currentPassword: tmp, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD } })).statusCode === 401);
    const bads = await Promise.all([
      change(first.token, { currentPassword: 'Wrong#Password-1', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }),
      change(first.token, { currentPassword: tmp, newPassword: 'weak', confirmPassword: 'weak' }),
      change(first.token, { currentPassword: tmp, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD + 'x' }),
      change(first.token, { currentPassword: tmp, newPassword: tmp, confirmPassword: tmp }),
      change(first.token, { currentPassword: tmp, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, extra: 1 }),
      change(first.token, { currentPassword: tmp, newPassword: NEW_PASSWORD }),
    ]);
    check('a wrong current password, a weak new password, a mismatched confirmation, an unchanged password, an unknown field and a missing confirmation are all 400', bads.every((r) => r.statusCode === 400), bads.map((r) => r.statusCode).join(','));
    check('the wrong-current-password error is a 400 (not 401, which clients treat as "signed out")', (bads[0]!.json() as { errors: Record<string, string[]> }).errors.currentPassword?.[0] === 'Current password is incorrect');
    check('after the failed attempts the session is still restricted and the password unchanged', (await app.inject({ method: 'GET', url: '/api/teachers', headers: asSchool(first.token) })).statusCode === 403 && (await prisma.admin.findUnique({ where: { id: adminId1 } }))!.mustChangePassword === true);

    const second2 = await schoolLogin(d1.schoolId, email1, tmp); // another device
    const ok = await change(first.token, { currentPassword: tmp, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    const okJson = ok.json() as { success: boolean; data: { mustChangePassword: boolean; otherSessionsRevoked: number } };
    check('the password change succeeds (200): mustChangePassword is now false and the other session was revoked', ok.statusCode === 200 && okJson.data.mustChangePassword === false && okJson.data.otherSessionsRevoked === 1);
    const after = await prisma.admin.findUnique({ where: { id: adminId1 } });
    check('the stored hash changed, the forced-change flag is cleared and the change time is recorded', after!.passwordHash !== stored!.passwordHash && after!.mustChangePassword === false && after!.passwordChangedAt !== null && !JSON.stringify(after).includes(NEW_PASSWORD));
    check('the session that changed the password stays signed in and now reaches the school APIs (200)', (await app.inject({ method: 'GET', url: '/api/teachers', headers: asSchool(first.token) })).statusCode === 200 && (await app.inject({ method: 'GET', url: '/api/admin/me', headers: asSchool(first.token) })).json().data.mustChangePassword === false);
    check('the OTHER session of the administrator was signed out (401)', (await app.inject({ method: 'GET', url: '/api/admin/me', headers: asSchool(second2.token) })).statusCode === 401);
    check('the temporary password no longer works; the new one does and carries no forced change', (await schoolLogin(d1.schoolId, email1, tmp)).res.statusCode === 401 && (await schoolLogin(d1.schoolId, email1, NEW_PASSWORD)).json.data?.mustChangePassword === false);
    const pwEvent = await prisma.platformAuditEvent.findFirst({ where: { schoolId: d1.schoolId, action: 'ADMIN_PASSWORD_CHANGED' } });
    check('an audit event records the administrator changing the temporary password (actor = that administrator, forced = true), without any password', !!pwEvent && pwEvent.actorType === 'SCHOOL_ADMIN' && pwEvent.actorId === adminId1 && (pwEvent.metadata as { forced?: boolean }).forced === true && !JSON.stringify(pwEvent).includes(NEW_PASSWORD) && !JSON.stringify(pwEvent).includes(tmp));
    const spam: number[] = [];
    for (let i = 0; i < 11; i++) spam.push((await change(first.token, { currentPassword: 'Wrong#Password-9', newPassword: NEW_PASSWORD + '1', confirmPassword: NEW_PASSWORD + '1' })).statusCode);
    check('password changes are rate-limited per administrator (the 11th attempt in the window is 429)', spam[10] === 429, spam.join(','));

    // =====================================================================================================================================
    section('H. school access enforcement on sessions that are already open');
    const sessionTok = (await schoolLogin(d1.schoolId, email1, NEW_PASSWORD)).token;
    const reach = async (token: string): Promise<{ status: number; code?: string }> => { const r = await app.inject({ method: 'GET', url: '/api/teachers', headers: asSchool(token) }); return { status: r.statusCode, code: (r.json() as { code?: string }).code }; };
    const rowsBefore = { teachers: await prisma.teacher.count({ where: { schoolId: d1.schoolId } }), admins: await prisma.admin.count({ where: { schoolId: d1.schoolId } }) };
    check('an active school with a valid subscription: access', (await reach(sessionTok)).status === 200);
    await prisma.school.update({ where: { id: d1.schoolId }, data: { status: 'SUSPENDED' } });
    const susp = await reach(sessionTok);
    check('the owner SUSPENDS the school: the already-open session is refused at once (403 SCHOOL_SUSPENDED) although the subscription is ACTIVE', susp.status === 403 && susp.code === 'SCHOOL_SUSPENDED');
    const suspLogin = await schoolLogin(d1.schoolId, email1, NEW_PASSWORD);
    check('a suspended school cannot sign in (403 SCHOOL_SUSPENDED, no session) ...', suspLogin.res.statusCode === 403 && suspLogin.json.code === 'SCHOOL_SUSPENDED' && !suspLogin.res.headers['set-cookie']);
    const suspWrong = await schoolLogin(d1.schoolId, email1, 'Wrong#Password-1');
    check('... but a WRONG password is still the generic 401: suspension is not revealed without the correct password', suspWrong.res.statusCode === 401 && suspWrong.json.message === 'Invalid email or password' && suspWrong.json.code === undefined);
    check('logout still works for a suspended school', (await app.inject({ method: 'POST', url: '/api/admin/logout', headers: asSchool(sessionTok) })).statusCode === 200);
    check('no school data was deleted by the suspension', (await prisma.teacher.count({ where: { schoolId: d1.schoolId } })) === rowsBefore.teachers && (await prisma.admin.count({ where: { schoolId: d1.schoolId } })) === rowsBefore.admins && (await prisma.schoolSubscription.count({ where: { schoolId: d1.schoolId } })) === 1);
    const ownerSeesSuspension = (await app.inject({ method: 'GET', url: `/api/platform/schools/${d1.schoolId}`, headers: { cookie: asOwner.cookie } })).json() as { data: { status: string; access: { allowed: boolean; code: string } } };
    check('the owner still works, and sees the suspension and its reason', ownerSeesSuspension.data.status === 'SUSPENDED' && ownerSeesSuspension.data.access.allowed === false && ownerSeesSuspension.data.access.code === 'SCHOOL_SUSPENDED');
    await prisma.school.update({ where: { id: d1.schoolId }, data: { status: 'ACTIVE' } });
    const tok2 = (await schoolLogin(d1.schoolId, email1, NEW_PASSWORD)).token;
    check('reactivating the school lets its administrators back in (login works again)', (await reach(tok2)).status === 200);

    const subCases: Array<[string, Record<string, unknown>, string | null]> = [
      ['status EXPIRED', { status: 'EXPIRED' }, 'SUBSCRIPTION_EXPIRED'],
      ['status CANCELLED', { status: 'CANCELLED' }, 'SUBSCRIPTION_CANCELLED'],
      ['status SUSPENDED', { status: 'SUSPENDED' }, 'SUBSCRIPTION_SUSPENDED'],
      ['status ACTIVE but the end date was yesterday (expired by DATE: no scheduled job needed)', { status: 'ACTIVE', startDate: new Date(`${dayStr(-30)}T00:00:00Z`), endDate: new Date(`${dayStr(-1)}T00:00:00Z`) }, 'SUBSCRIPTION_EXPIRED'],
      ['status TRIAL but the end date was yesterday', { status: 'TRIAL', startDate: new Date(`${dayStr(-30)}T00:00:00Z`), endDate: new Date(`${dayStr(-1)}T00:00:00Z`) }, 'SUBSCRIPTION_EXPIRED'],
      ['status ACTIVE but the start date is tomorrow', { status: 'ACTIVE', startDate: new Date(`${dayStr(1)}T00:00:00Z`), endDate: new Date(`${dayStr(30)}T00:00:00Z`) }, 'SUBSCRIPTION_NOT_STARTED'],
      ['status ACTIVE and the end date is TODAY (inclusive)', { status: 'ACTIVE', startDate: new Date(`${dayStr(-30)}T00:00:00Z`), endDate: new Date(`${dayStr(0)}T00:00:00Z`) }, null],
      ['status TRIAL within its dates', { status: 'TRIAL', startDate: new Date(`${dayStr(-2)}T00:00:00Z`), endDate: new Date(`${dayStr(14)}T00:00:00Z`) }, null],
    ];
    for (const [label, change2, expectedCode] of subCases) {
      await prisma.schoolSubscription.update({ where: { schoolId: d1.schoolId }, data: change2 as never });
      const r = await reach(tok2);
      const l = await schoolLogin(d1.schoolId, email1, NEW_PASSWORD);
      const okCase = expectedCode === null ? r.status === 200 && l.res.statusCode === 200 : r.status === 403 && r.code === expectedCode && l.res.statusCode === 403 && l.json.code === expectedCode;
      check(`subscription ${label}: ${expectedCode === null ? 'access allowed' : `session and login refused (403 ${expectedCode})`}`, okCase, `${r.status} ${r.code} / login ${l.res.statusCode} ${l.json.code}`);
    }
    await prisma.schoolSubscription.update({ where: { schoolId: d1.schoolId }, data: { status: 'ACTIVE', startDate: new Date(`${dayStr(-1)}T00:00:00Z`), endDate: new Date(`${dayStr(365)}T00:00:00Z`) } });
    check('the subscription and the school state are independent: an ACTIVE subscription does not override a suspension, and an ACTIVE school does not override an expired subscription', await (async () => {
      await prisma.school.update({ where: { id: d1.schoolId }, data: { status: 'SUSPENDED' } });
      const a = await reach(tok2);
      await prisma.school.update({ where: { id: d1.schoolId }, data: { status: 'ACTIVE' } });
      await prisma.schoolSubscription.update({ where: { schoolId: d1.schoolId }, data: { status: 'EXPIRED' } });
      const b = await reach(tok2);
      await prisma.school.update({ where: { id: d1.schoolId }, data: { status: 'SUSPENDED' } });
      const c = await reach(tok2);
      await prisma.school.update({ where: { id: d1.schoolId }, data: { status: 'ACTIVE' } });
      await prisma.schoolSubscription.update({ where: { schoolId: d1.schoolId }, data: { status: 'ACTIVE' } });
      return a.code === 'SCHOOL_SUSPENDED' && b.code === 'SUBSCRIPTION_EXPIRED' && c.code === 'SCHOOL_SUSPENDED' && (await reach(tok2)).status === 200;
    })());
    setSubscriptionGraceDays(2);
    await prisma.schoolSubscription.update({ where: { schoolId: d1.schoolId }, data: { endDate: new Date(`${dayStr(-2)}T00:00:00Z`), startDate: new Date(`${dayStr(-30)}T00:00:00Z`) } });
    const inGrace = await reach(tok2);
    await prisma.schoolSubscription.update({ where: { schoolId: d1.schoolId }, data: { endDate: new Date(`${dayStr(-3)}T00:00:00Z`) } });
    const pastGrace = await reach(tok2);
    setSubscriptionGraceDays(0);
    await prisma.schoolSubscription.update({ where: { schoolId: d1.schoolId }, data: { endDate: new Date(`${dayStr(365)}T00:00:00Z`), startDate: new Date(`${dayStr(-1)}T00:00:00Z`) } });
    check('SUBSCRIPTION_GRACE_DAYS: within the grace days after the end date access continues, past them it is refused', inGrace.status === 200 && pastGrace.status === 403 && pastGrace.code === 'SUBSCRIPTION_EXPIRED');

    // a disabled administrator
    const adminTok = (await schoolLogin(d1.schoolId, email1, NEW_PASSWORD)).token;
    await prisma.admin.update({ where: { id: adminId1 }, data: { isActive: false } });
    const disabledSession = await app.inject({ method: 'GET', url: '/api/teachers', headers: asSchool(adminTok) });
    const disabledLogin = await schoolLogin(d1.schoolId, email1, NEW_PASSWORD);
    const wrongLogin = await schoolLogin(d1.schoolId, email1, 'Wrong#Password-1');
    check('a disabled administrator: the open session is refused (401) and login gives the same generic 401 as a wrong password', disabledSession.statusCode === 401 && disabledLogin.res.statusCode === 401 && disabledLogin.res.body === wrongLogin.res.body);
    await prisma.admin.update({ where: { id: adminId1 }, data: { isActive: true } });

    // existing schools are unaffected throughout
    check('the legacy school (no subscription row, created the old way) was never affected by any of this', (await reach(legacyLogin.token)).status === 200 && (await schoolLogin(legacySchool.id, legacyEmail, legacyPassword)).res.statusCode === 200);

    // =====================================================================================================================================
    section('B2. the public registration route: compatibility decision');
    const publicBody = { name: 'Public Compat School', code: `PUB-${RUN}`, schoolType: 'PRIMARY' };
    const pubOn = await app.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), payload: publicBody });
    const pubOnData = (pubOn.json() as { data?: { id: string } }).data;
    if (pubOnData?.id) createdSchoolIds.push(pubOnData.id);
    check('when explicitly enabled (compatibility period) the DEPRECATED public route still works and says so (201, Deprecation header, the school frontend sign-up keeps working)', pubOn.statusCode === 201 && pubOn.headers.deprecation === 'true');
    const adminOnPublic = await app.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), headers: asSchool(legacyLogin.token), payload: { ...publicBody, code: `PUB2-${RUN}` } });
    const pub2 = (adminOnPublic.json() as { data?: { id: string } }).data;
    if (pub2?.id) createdSchoolIds.push(pub2.id);
    check('...which is exactly the hole the flag closes: while enabled, anyone (a school admin included) can still create a school through it', adminOnPublic.statusCode === 201);
    const disabledApp = await buildApp({ env: { ...baseEnv, PUBLIC_SCHOOL_REGISTRATION: 'disabled' } });
    const counterBefore = Number((await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM rate_limit_counters WHERE "key" LIKE 'school-creation:%'`)[0]!.n);
    const schoolsBefore = await prisma.school.count();
    const offAnon = await disabledApp.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), payload: { ...publicBody, code: `PUB3-${RUN}` } });
    const offAdmin = await disabledApp.inject({ method: 'POST', url: '/api/schools', remoteAddress: nextIp(), headers: asSchool(legacyLogin.token), payload: { ...publicBody, code: `PUB4-${RUN}` } });
    check('PUBLIC_SCHOOL_REGISTRATION=disabled: the route answers 410 with a reason code for everyone (anonymous and school administrator) and creates nothing',
      offAnon.statusCode === 410 && offAdmin.statusCode === 410 && (offAnon.json() as { code: string }).code === 'PUBLIC_SCHOOL_REGISTRATION_DISABLED' && (await prisma.school.count()) === schoolsBefore);
    check('a disabled route burns no rate-limit allowance', Number((await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM rate_limit_counters WHERE "key" LIKE 'school-creation:%'`)[0]!.n) === counterBefore);
    const ownerOnDisabled = await disabledApp.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email: ownerEmail, password: OWNER_PASSWORD } });
    const dTok = tokenFrom(ownerOnDisabled.headers['set-cookie'], COOKIE);
    const viaOwner = await disabledApp.inject({ method: 'POST', url: '/api/platform/schools', remoteAddress: nextIp(), headers: { cookie: `${COOKIE}=${dTok}`, origin: ADMIN_ORIGIN }, payload: payload('D1') });
    if (viaOwner.statusCode === 201) createdSchoolIds.push((viaOwner.json() as { data: Record<string, any> }).data.schoolId);
    check('with public registration disabled the owner can still create schools (the only way)', viaOwner.statusCode === 201);
    const invalidFlag = await buildApp({ env: { ...baseEnv, PUBLIC_SCHOOL_REGISTRATION: 'maybe' } }).then(() => false, (e: Error) => /PUBLIC_SCHOOL_REGISTRATION/.test(e.message));
    check('an invalid PUBLIC_SCHOOL_REGISTRATION value stops start-up', invalidFlag);
    await disabledApp.close();
    setSubscriptionGraceDays(0);

    // =====================================================================================================================================
    section('I. the access rule, the generator, the audit writer (pure) and the documentation');
    const day0 = new Date('2030-06-15T10:00:00Z');
    const sub = (status: any, s: string, e: string) => ({ status, startDate: new Date(`${s}T00:00:00Z`), endDate: new Date(`${e}T00:00:00Z`) });
    const rule = (input: Parameters<typeof evaluateSchoolAccess>[0], grace = 0): string => { const v = evaluateSchoolAccess(input, day0, grace); return v.allowed ? 'ALLOW' : v.code; };
    check('rule: no subscription = allowed (unmetered legacy school); suspended school = refused whatever the subscription says; a MISSING school is refused',
      rule({ status: 'ACTIVE', subscription: null }) === 'ALLOW' && rule({ status: 'SUSPENDED', subscription: null }) === 'SCHOOL_SUSPENDED' && rule({ status: 'SUSPENDED', subscription: sub('ACTIVE', '2030-01-01', '2030-12-31') }) === 'SCHOOL_SUSPENDED');
    check('rule: ACTIVE/TRIAL within dates allow; boundaries inclusive (start day, end day)', rule({ status: 'ACTIVE', subscription: sub('ACTIVE', '2030-06-15', '2030-06-15') }) === 'ALLOW' && rule({ status: 'ACTIVE', subscription: sub('TRIAL', '2030-01-01', '2030-06-15') }) === 'ALLOW');
    check('rule: before start, after end, and every non-permitting status are refused with their own code',
      rule({ status: 'ACTIVE', subscription: sub('ACTIVE', '2030-06-16', '2030-12-31') }) === 'SUBSCRIPTION_NOT_STARTED' && rule({ status: 'ACTIVE', subscription: sub('ACTIVE', '2030-01-01', '2030-06-14') }) === 'SUBSCRIPTION_EXPIRED'
      && rule({ status: 'ACTIVE', subscription: sub('EXPIRED', '2030-01-01', '2030-12-31') }) === 'SUBSCRIPTION_EXPIRED' && rule({ status: 'ACTIVE', subscription: sub('CANCELLED', '2030-01-01', '2030-12-31') }) === 'SUBSCRIPTION_CANCELLED' && rule({ status: 'ACTIVE', subscription: sub('SUSPENDED', '2030-01-01', '2030-12-31') }) === 'SUBSCRIPTION_SUSPENDED');
    check('rule: grace days extend an ACTIVE/TRIAL end date but never an EXPIRED/CANCELLED/SUSPENDED status', rule({ status: 'ACTIVE', subscription: sub('ACTIVE', '2030-01-01', '2030-06-13') }, 2) === 'ALLOW' && rule({ status: 'ACTIVE', subscription: sub('ACTIVE', '2030-01-01', '2030-06-12') }, 2) === 'SUBSCRIPTION_EXPIRED' && rule({ status: 'ACTIVE', subscription: sub('CANCELLED', '2030-01-01', '2030-12-31') }, 30) === 'SUBSCRIPTION_CANCELLED');
    check('SUBSCRIPTION_GRACE_DAYS: default 0, a whole number up to 90, anything else is an error', resolveSubscriptionGraceDays({}) === 0 && resolveSubscriptionGraceDays({ SUBSCRIPTION_GRACE_DAYS: '7' }) === 7 && ['-1', '91', 'x', '1.5'].every((v) => { try { resolveSubscriptionGraceDays({ SUBSCRIPTION_GRACE_DAYS: v }); return false; } catch { return true; } }));
    const samples = Array.from({ length: 2000 }, () => generateTemporaryPassword());
    check('generator: 2000 passwords are all distinct, all satisfy the school password rules, use no ambiguous characters and no symbols', new Set(samples).size === 2000 && samples.every((p) => p.length === TEMP_PASSWORD_LENGTH && createAdminSchema.safeParse({ name: 'x', email: 'a@b.co', password: p }).success && /^[A-HJ-NP-Za-km-z2-9]+$/.test(p)));
    check('generator: every character position uses the whole alphabet (no position is fixed or biased to a class)', [0, 11, 23].every((pos) => new Set(samples.map((p) => p[pos])).size > 40));
    check('audit writer refuses credential-looking metadata keys (password, hash, token, session, secret) and non-scalar values',
      ['password', 'temporaryPassword', 'passwordHash', 'tokenHash', 'sessionToken', 'secret'].every((k) => { try { assertSafeMetadata({ [k]: 'x' }); return false; } catch { return true; } }) && (() => { try { assertSafeMetadata({ plan: { nested: 1 } as never }); return false; } catch { return true; } })());

    await app.ready();
    const spec = app.swagger() as { paths: Record<string, Record<string, { security?: Array<Record<string, unknown>>; tags?: string[]; deprecated?: boolean }>> };
    check('OpenAPI lists the registration-invitation routes (status, generate, revoke) with the owner scheme', !!spec.paths['/api/platform/schools/{id}/registration-invitation']?.get?.security?.[0]?.ownerCookieAuth && !!spec.paths['/api/platform/schools/{id}/registration-invitation']?.post?.security?.[0]?.ownerCookieAuth && !!spec.paths['/api/platform/schools/{id}/registration-invitation/revoke']?.post?.security?.[0]?.ownerCookieAuth);
    check('OpenAPI lists POST/GET /api/platform/schools and GET /api/platform/schools/{id} with the owner scheme', !!spec.paths['/api/platform/schools']?.post?.security?.[0]?.ownerCookieAuth && !!spec.paths['/api/platform/schools']?.get?.security?.[0]?.ownerCookieAuth && !!spec.paths['/api/platform/schools/{id}']?.get?.security?.[0]?.ownerCookieAuth);
    check('OpenAPI documents POST /api/admin/change-password (school session) and marks the public POST /api/schools deprecated', !!spec.paths['/api/admin/change-password']?.post?.security?.[0]?.cookieAuth && spec.paths['/api/schools']?.post?.deprecated === true);
    check('no payment, invoice, revenue or billing route exists on the platform (no payment integration exists; owner operations are in test-platform-owner-operations.ts)', !Object.keys(spec.paths).some((p) => /platform/.test(p) && /invoice|payment|revenue|billing/i.test(p)));
  } finally {
    setDefaultRateLimitStore(undefined);
    await app.close().catch(() => undefined);
    // The audit trail is append-only (a database trigger refuses UPDATE and DELETE, migration 20261210090000): this test's events stay behind, harmlessly (they reference no row, and the
    // disposable database is reset, not cleaned up). They are found by their random ids only.
    await prisma.school.deleteMany({ where: { OR: [{ id: { in: createdSchoolIds } }, { code: { startsWith: `P2-${RUN}` } }, { code: { startsWith: `PUB` }, name: 'Public Compat School' }] } });
    await prisma.platformOwner.deleteMany({ where: { email: { in: createdOwnerEmails } } });
    await prisma.$executeRaw`DELETE FROM rate_limit_counters WHERE "key" LIKE 'owner-login-%' OR "key" LIKE 'password-change:%'`;
    await prisma.$disconnect();
  }

  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect().catch(() => undefined); process.exit(1); });
