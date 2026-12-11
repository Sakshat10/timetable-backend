// Platform owner operations (backend Phase 3): school lifecycle, subscription management, school administrators, analytics, audit log, health, and the fail-closed
// access rule. Disposable e2e database only, through e2e.sh exec:
//   E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-platform-owner-operations.ts
//
//   A  missing-school access hardening
//   B  every new endpoint is owner-only
//   C  suspend / reactivate
//   D  subscriptions
//   E  school administrators (deactivate, reactivate, reset password)
//   F  analytics     G  audit log     H  health     I  OpenAPI and documentation
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { buildApp } from './src/app.js';
import prisma from './src/config/database.js';
import { setDefaultRateLimitStore } from './src/middleware/rate-limit.distributed.js';
import { AdminService } from './src/modules/admin/admin.service.js';
import { PlatformOwnerService } from './src/modules/platform-auth/platform-owner.service.js';
import { scrubMetadata } from './src/modules/platform-audit/platform-audit.query.js';
import { PlatformHealthService } from './src/modules/platform-health/platform-health.service.js';
import { evaluateSchoolAccess, getSubscriptionGraceDays, setSubscriptionGraceDays } from './src/modules/school-access/school-access.js';
import { hashPassword } from './src/utils/password.js';
import { resetOwnerOperationLimits } from './test-fixtures/owner-limit-reset.js';

process.env.NODE_ENV = 'production';
let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const ADMIN_ORIGIN = 'https://admin.example.com';
const RUN = Date.now().toString(36).toUpperCase();
const OWNER_PASSWORD = 'Owner#Pass-2031-xY';
const NEW_PASSWORD = 'Brand#New-Pass-77';
const FIRST_PASSWORD = 'First#Chosen-Pass-31';
const A = (Math.random() * 200 | 0) + 20;
const B = (Math.random() * 250 | 0) + 1;
let ipN = 0;
const nextIp = (): string => { ipN++; return `196.${A}.${B}.${ipN}`; };
const COOKIE = '__Host-owner_session';
const env = { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: 'https://school.example.com', PLATFORM_ADMIN_URL: ADMIN_ORIGIN, TRUST_PROXY: 'loopback' };
const tokenFrom = (h: unknown, name: string): string => new RegExp(`${name.replace(/[-_]/g, '\\$&')}=([^;]*)`).exec(Array.isArray(h) ? h.join('|') : String(h ?? ''))?.[1] ?? '';
const dayStr = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const SECRETISH = /pbkdf2|passwordHash|tokenHash|sessionToken|session_token=|DATABASE_URL|postgres(ql)?:\/\//i;
const UUID0 = '00000000-0000-4000-8000-000000000001';

type App = Awaited<ReturnType<typeof buildApp>>;
type Json = { success: boolean; message: string; code?: string; errors?: Record<string, string[]>; data?: any; meta?: any };
const createdSchoolIds: string[] = [];
let ownerId = '';

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);

  const app: App = await buildApp({ env });
  const ownerEmail = `p3-owner-${RUN.toLowerCase()}@test.local`;
  const o = await new PlatformOwnerService(prisma).createOwner({ name: 'Phase3 Owner', email: ownerEmail, password: OWNER_PASSWORD });
  if (!o.ok) throw new Error('owner');
  ownerId = o.owner.id;
  const login = await app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: nextIp(), headers: { origin: ADMIN_ORIGIN }, payload: { email: ownerEmail, password: OWNER_PASSWORD } });
  const ownerTok = tokenFrom(login.headers['set-cookie'], COOKIE);
  const cookie = `${COOKIE}=${ownerTok}`;

  const own = async (method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, headers: Record<string, string> = {}) => {
    await resetOwnerOperationLimits(prisma); // one owner drives far more operations than the per-owner limits allow; the limits themselves are tested in test-owner-rate-limits.ts
    const res = await app.inject({ method, url, remoteAddress: nextIp(), headers: { cookie, origin: ADMIN_ORIGIN, ...headers }, ...(body !== undefined ? { payload: body as object } : {}) });
    let json: Json = { success: false, message: '' };
    try { json = res.json() as Json; } catch { /* not json */ }
    return { res, status: res.statusCode, json };
  };
  const schoolLogin = async (schoolId: string, email: string, password: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: nextIp(), payload: { schoolId, email, password } });
    return { res, status: res.statusCode, token: tokenFrom(res.headers['set-cookie'], 'session_token'), json: res.json() as Json };
  };
  const reach = async (token: string): Promise<{ status: number; code?: string }> => {
    const r = await app.inject({ method: 'GET', url: '/api/teachers', headers: { cookie: `session_token=${token}` } });
    return { status: r.statusCode, code: (r.json() as Json).code };
  };

  /** A school created by the owner, its first administrator registered with the one-time code, signed in and past a password change: a NORMAL working session. */
  const makeSchool = async (n: string, extra: Record<string, unknown> = {}) => {
    const body = {
      schoolName: `Phase3 School ${n}`, shortCode: `P3-${RUN}-${n}`, schoolType: 'SECONDARY',
      subscriptionPlan: 'STANDARD', subscriptionStartDate: dayStr(-1), subscriptionEndDate: dayStr(365), ...extra,
    };
    const r = await own('POST', '/api/platform/schools', body);
    if (r.status !== 201) throw new Error(`school ${n}: ${r.status} ${JSON.stringify(r.json)}`);
    const d = r.json.data;
    createdSchoolIds.push(d.schoolId);
    const email = `principal-${n.toLowerCase()}-${RUN.toLowerCase()}@test.local`;
    const registrationCode = d.registrationInvitation.registrationCode as string;
    const reg = await app.inject({ method: 'POST', url: '/api/admin/register', remoteAddress: nextIp(), payload: { schoolId: d.schoolId, registrationCode, email, password: FIRST_PASSWORD } });
    if (reg.statusCode !== 201) throw new Error(`register ${n}: ${reg.statusCode} ${reg.body.slice(0, 200)}`);
    const first = await schoolLogin(d.schoolId, email, FIRST_PASSWORD);
    await app.inject({ method: 'POST', url: '/api/admin/change-password', remoteAddress: nextIp(), headers: { cookie: `session_token=${first.token}` }, payload: { currentPassword: FIRST_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD } });
    return { id: d.schoolId as string, adminId: (reg.json() as Json).data.id as string, email, token: first.token, registrationCode };
  };
  const auditCount = (where: object) => prisma.platformAuditEvent.count({ where });

  // a LEGACY school: created the old way (no subscription row)
  const legacy = await prisma.school.create({ data: { name: 'Phase3 Legacy', code: `LEG3-${RUN}` } });
  createdSchoolIds.push(legacy.id);
  const legacyPassword = 'Legacy#Pass-2031';
  const legacyAdmin = await prisma.admin.create({ data: { schoolId: legacy.id, name: 'Legacy Admin', email: `legacy3-${RUN.toLowerCase()}@test.local`, passwordHash: await hashPassword(legacyPassword) } });
  const legacySession = (await schoolLogin(legacy.id, legacyAdmin.email, legacyPassword)).token;

  try {
    // =====================================================================================================================================
    section('A. a missing school record always denies access');
    const allowedActive = { status: 'ACTIVE' as const, subscription: { status: 'ACTIVE' as const, startDate: new Date(`${dayStr(-5)}T00:00:00Z`), endDate: new Date(`${dayStr(5)}T00:00:00Z`) } };
    const verdict = (i: Parameters<typeof evaluateSchoolAccess>[0]) => { const v = evaluateSchoolAccess(i); return v.allowed ? 'ALLOW' : v.code; };
    check('a missing school (no status at all) is refused: undefined, null, an empty input, or an unknown value', ['SCHOOL_NOT_FOUND'].every((c) => verdict({}) === c && verdict({ status: undefined }) === c && verdict({ status: null }) === c && verdict({ status: 'DELETED' as never }) === c));
    check('...even when it carries a perfectly valid subscription (a subscription cannot stand in for the school)', verdict({ status: undefined, subscription: allowedActive.subscription }) === 'SCHOOL_NOT_FOUND');
    check('a SUSPENDED school is refused (SCHOOL_SUSPENDED), subscription notwithstanding', verdict({ status: 'SUSPENDED', subscription: allowedActive.subscription }) === 'SCHOOL_SUSPENDED');
    check('an ACTIVE school with valid access stays accessible', verdict(allowedActive) === 'ALLOW');
    check('an ACTIVE school WITHOUT a subscription row keeps its compatibility behaviour (allowed); null and undefined subscription alike', verdict({ status: 'ACTIVE' }) === 'ALLOW' && verdict({ status: 'ACTIVE', subscription: null }) === 'ALLOW');
    check('an ACTIVE school with an expired subscription is still refused', verdict({ status: 'ACTIVE', subscription: { ...allowedActive.subscription, endDate: new Date(`${dayStr(-2)}T00:00:00Z`) } }) === 'SUBSCRIPTION_EXPIRED');

    // the session check and the login, with the school row missing (a stubbed database: a real row cannot be missing because of the foreign key)
    const sessionRow = (school: unknown) => ({ id: 's1', expiresAt: new Date(Date.now() + 3_600_000), lastUsedAt: new Date(), admin: { id: 'a1', isActive: true, schoolId: 'x', passwordHash: 'h', school } });
    const stub = (school: unknown, extra: Record<string, unknown> = {}) => ({ adminSession: { findUnique: async () => sessionRow(school), updateMany: async () => ({ count: 1 }), deleteMany: async () => ({ count: 1 }) }, ...extra }) as never;
    const refusal = (fn: () => Promise<unknown>) => fn().then(() => 'ALLOWED', (e: { statusCode?: number; code?: string }) => `${e.statusCode}:${e.code}`);
    check('validateSession with the school row MISSING (null) is refused 403 SCHOOL_NOT_FOUND', (await refusal(() => new AdminService(stub(null)).validateSession('t'.repeat(64)))) === '403:SCHOOL_NOT_FOUND');
    check('...and with the school relation absent (undefined) too', (await refusal(() => new AdminService(stub(undefined)).validateSession('t'.repeat(64)))) === '403:SCHOOL_NOT_FOUND');
    check('...a present ACTIVE school passes through the same code path (control)', (await refusal(() => new AdminService(stub({ status: 'ACTIVE', subscription: null })).validateSession('t'.repeat(64)))) === 'ALLOWED');
    check('...a present SUSPENDED school is refused (control)', (await refusal(() => new AdminService(stub({ status: 'SUSPENDED', subscription: null })).validateSession('t'.repeat(64)))) === '403:SCHOOL_SUSPENDED');
    const goodHash = await hashPassword('Right#Password-12');
    const loginStub = (school: unknown) => new AdminService({ admin: { findUnique: async () => ({ id: 'a1', isActive: true, passwordHash: goodHash, school }) } } as never);
    check('loginAdmin with the school row missing is refused 403 SCHOOL_NOT_FOUND after the password is proven, and creates no session', (await refusal(() => loginStub(null).loginAdmin({ schoolId: 'x', email: 'a@b.co', password: 'Right#Password-12' }))) === '403:SCHOOL_NOT_FOUND');
    check('existing schools without a subscription row still sign in and work (HTTP, legacy school)', (await reach(legacySession)).status === 200 && (await schoolLogin(legacy.id, legacyAdmin.email, legacyPassword)).status === 200);

    // =====================================================================================================================================
    section('B. every new endpoint is owner-only');
    const S1 = await makeSchool('S1');
    const adminTokenCookie = { cookie: `session_token=${S1.token}`, origin: ADMIN_ORIGIN };
    const ownerCookieNameAsSchool = { cookie: `${COOKIE}=${S1.token}`, origin: ADMIN_ORIGIN };
    const routes: Array<[string, 'GET' | 'POST' | 'PATCH', string, unknown?]> = [
      ['suspend', 'PATCH', `/api/platform/schools/${S1.id}/suspend`],
      ['reactivate', 'PATCH', `/api/platform/schools/${S1.id}/reactivate`],
      ['get subscription', 'GET', `/api/platform/schools/${S1.id}/subscription`],
      ['create subscription', 'POST', `/api/platform/schools/${S1.id}/subscription`, { plan: 'X', startDate: dayStr(0), endDate: dayStr(30) }],
      ['update subscription', 'PATCH', `/api/platform/schools/${S1.id}/subscription`, { plan: 'HACKED' }],
      ['extend subscription', 'POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 10 }],
      ['list admins', 'GET', `/api/platform/schools/${S1.id}/admins`],
      ['get admin', 'GET', `/api/platform/schools/${S1.id}/admins/${S1.adminId}`],
      ['deactivate admin', 'PATCH', `/api/platform/schools/${S1.id}/admins/${S1.adminId}/deactivate`],
      ['reactivate admin', 'PATCH', `/api/platform/schools/${S1.id}/admins/${S1.adminId}/reactivate`],
      ['reset password', 'POST', `/api/platform/schools/${S1.id}/admins/${S1.adminId}/reset-password`],
      ['analytics', 'GET', '/api/platform/analytics'],
      ['audit events', 'GET', '/api/platform/audit-events'],
      ['health', 'GET', '/api/platform/health'],
    ];
    const statuses = async (headers: Record<string, string>) => Promise.all(routes.map(async ([, m, u, b]) => (await app.inject({ method: m, url: u, remoteAddress: nextIp(), headers, ...(b !== undefined ? { payload: b as object } : {}) })).statusCode));
    check(`all ${routes.length} endpoints refuse an unauthenticated caller (401)`, (await statuses({ origin: ADMIN_ORIGIN })).every((s) => s === 401));
    check('...a signed-in SCHOOL administrator (school cookie) (401)', (await statuses(adminTokenCookie)).every((s) => s === 401));
    check('...a school session token planted under the owner cookie name (401)', (await statuses(ownerCookieNameAsSchool)).every((s) => s === 401));
    const mutating = routes.filter(([, m]) => m !== 'GET');
    const badOrigin = await Promise.all(mutating.map(async ([, m, u, b]) => (await app.inject({ method: m, url: u, remoteAddress: nextIp(), headers: { cookie, origin: 'https://evil.example.com' }, ...(b !== undefined ? { payload: b as object } : {}) })).statusCode));
    const noOrigin = await Promise.all(mutating.map(async ([, m, u, b]) => (await app.inject({ method: m, url: u, remoteAddress: nextIp(), headers: { cookie }, ...(b !== undefined ? { payload: b as object } : {}) })).statusCode));
    check(`even the owner is refused on all ${mutating.length} state-changing endpoints without the console Origin (403)`, badOrigin.every((s) => s === 403) && noOrigin.every((s) => s === 403));
    const unchanged = await prisma.school.findUnique({ where: { id: S1.id }, include: { subscription: true } });
    check('none of the refused requests changed anything', unchanged!.status === 'ACTIVE' && unchanged!.subscription!.plan === 'STANDARD' && (await reach(S1.token)).status === 200);

    // =====================================================================================================================================
    section('C. suspend and reactivate');
    const adminsBefore = await prisma.admin.count({ where: { schoolId: S1.id } });
    const sus = await own('PATCH', `/api/platform/schools/${S1.id}/suspend`, { reason: 'Unpaid invoice (test)' });
    check('the owner suspends a school (200): status SUSPENDED, previousStatus ACTIVE, access refused with SCHOOL_SUSPENDED', sus.status === 200 && sus.json.data.status === 'SUSPENDED' && sus.json.data.previousStatus === 'ACTIVE' && sus.json.data.access.allowed === false && sus.json.data.access.code === 'SCHOOL_SUSPENDED');
    check('the response is a safe object: no hash, token, password or admin list', !SECRETISH.test(sus.res.body) && !('admins' in sus.json.data) && !/password/i.test(sus.res.body));
    const afterSus = await reach(S1.token);
    check('the school administrator\'s ALREADY-OPEN session is refused at once (403 SCHOOL_SUSPENDED) although its subscription is ACTIVE', afterSus.status === 403 && afterSus.code === 'SCHOOL_SUSPENDED');
    const susLogin = await schoolLogin(S1.id, S1.email, NEW_PASSWORD);
    check('and a new sign-in is refused (403 SCHOOL_SUSPENDED, no session cookie)', susLogin.status === 403 && susLogin.json.code === 'SCHOOL_SUSPENDED' && !susLogin.res.headers['set-cookie']);
    check('no data was deleted: administrator rows, subscription and the session itself are all still there', (await prisma.admin.count({ where: { schoolId: S1.id } })) === adminsBefore && (await prisma.schoolSubscription.count({ where: { schoolId: S1.id } })) === 1 && (await prisma.adminSession.count({ where: { adminId: S1.adminId } })) >= 1);
    const susEvent = await prisma.platformAuditEvent.findFirst({ where: { schoolId: S1.id, action: 'SCHOOL_SUSPENDED' } });
    check('an audit event records actor (the owner), action, target (the school), timestamp and the reason', !!susEvent && susEvent.actorType === 'PLATFORM_OWNER' && susEvent.actorId === ownerId && susEvent.targetType === 'SCHOOL' && susEvent.targetId === S1.id && susEvent.createdAt instanceof Date && (susEvent.metadata as Record<string, unknown>).reason === 'Unpaid invoice (test)' && (susEvent.metadata as Record<string, unknown>).previousStatus === 'ACTIVE');
    const dupe = await own('PATCH', `/api/platform/schools/${S1.id}/suspend`, {});
    check('suspending an already-suspended school is a 409 NO_CHANGE and writes no second audit event', dupe.status === 409 && dupe.json.code === 'NO_CHANGE' && (await auditCount({ schoolId: S1.id, action: 'SCHOOL_SUSPENDED' })) === 1);
    const race = await Promise.all([own('PATCH', `/api/platform/schools/${S1.id}/reactivate`), own('PATCH', `/api/platform/schools/${S1.id}/reactivate`)]);
    check('two concurrent reactivations: exactly one 200 and one 409, one audit event (the state change is conditional)', race.map((r) => r.status).sort().join(',') === '200,409' && (await auditCount({ schoolId: S1.id, action: 'SCHOOL_REACTIVATED' })) === 1);
    check('reactivation restores the SAME session without a new sign-in', (await reach(S1.token)).status === 200);
    check('reactivating a school that is not suspended is a 409 NO_CHANGE', (await own('PATCH', `/api/platform/schools/${S1.id}/reactivate`)).status === 409);
    check('an unknown school is 404 and a malformed id is 400, for both routes', (await own('PATCH', `/api/platform/schools/${UUID0}/suspend`)).status === 404 && (await own('PATCH', `/api/platform/schools/${UUID0}/reactivate`)).status === 404 && (await own('PATCH', '/api/platform/schools/not-a-uuid/suspend')).status === 400);
    check('an unknown body field, a blank reason and an over-long reason are 400 (and nothing changes)', (await Promise.all([own('PATCH', `/api/platform/schools/${S1.id}/suspend`, { status: 'SUSPENDED' }), own('PATCH', `/api/platform/schools/${S1.id}/suspend`, { reason: '   ' }), own('PATCH', `/api/platform/schools/${S1.id}/suspend`, { reason: 'x'.repeat(501) }), own('PATCH', `/api/platform/schools/${S1.id}/reactivate`, { force: true })])).every((r) => r.status === 400) && (await prisma.school.findUnique({ where: { id: S1.id } }))!.status === 'ACTIVE');

    // reactivation never bypasses the subscription
    const S2 = await makeSchool('S2');
    await own('PATCH', `/api/platform/schools/${S2.id}/suspend`, {});
    await prisma.schoolSubscription.update({ where: { schoolId: S2.id }, data: { endDate: new Date(`${dayStr(-1)}T00:00:00Z`), startDate: new Date(`${dayStr(-30)}T00:00:00Z`) } });
    const react = await own('PATCH', `/api/platform/schools/${S2.id}/reactivate`);
    check('reactivating a school whose subscription EXPIRED: the account is ACTIVE, but access stays refused (SUBSCRIPTION_EXPIRED) and the message says so', react.status === 200 && react.json.data.status === 'ACTIVE' && react.json.data.access.allowed === false && react.json.data.access.code === 'SUBSCRIPTION_EXPIRED' && /still refused/.test(react.json.message));
    const s2Reach = await reach(S2.token);
    check('...the school\'s session and sign-in are still refused with the subscription reason', s2Reach.status === 403 && s2Reach.code === 'SUBSCRIPTION_EXPIRED' && (await schoolLogin(S2.id, S2.email, NEW_PASSWORD)).json.code === 'SUBSCRIPTION_EXPIRED');
    await prisma.schoolSubscription.update({ where: { schoolId: S2.id }, data: { status: 'CANCELLED', endDate: new Date(`${dayStr(30)}T00:00:00Z`) } });
    await own('PATCH', `/api/platform/schools/${S2.id}/suspend`, {});
    const react2 = await own('PATCH', `/api/platform/schools/${S2.id}/reactivate`);
    check('...and likewise a CANCELLED subscription', react2.json.data.access.code === 'SUBSCRIPTION_CANCELLED' && (await reach(S2.token)).code === 'SUBSCRIPTION_CANCELLED');

    // =====================================================================================================================================
    section('D. subscription management');
    const sub0 = await own('GET', `/api/platform/schools/${S1.id}/subscription`);
    check("lists the school's subscription with the school state and access", sub0.status === 200 && sub0.json.data.schoolId === S1.id && sub0.json.data.schoolStatus === 'ACTIVE' && sub0.json.data.subscription.plan === 'STANDARD' && sub0.json.data.subscription.status === 'ACTIVE' && sub0.json.data.access.allowed === true);
    const subLegacy = await own('GET', `/api/platform/schools/${legacy.id}/subscription`);
    check('a legacy school shows subscription null and access allowed (unmetered)', subLegacy.status === 200 && subLegacy.json.data.subscription === null && subLegacy.json.data.access.allowed === true);
    check('an unknown school is 404 / malformed id 400', (await own('GET', `/api/platform/schools/${UUID0}/subscription`)).status === 404 && (await own('GET', '/api/platform/schools/x/subscription')).status === 400);

    const dup = await own('POST', `/api/platform/schools/${S1.id}/subscription`, { plan: 'SECOND', startDate: dayStr(0), endDate: dayStr(30) });
    check('creating a second subscription for a school that has one is a 409 SUBSCRIPTION_EXISTS (never a duplicate row)', dup.status === 409 && dup.json.code === 'SUBSCRIPTION_EXISTS' && (await prisma.schoolSubscription.count({ where: { schoolId: S1.id } })) === 1 && (await prisma.schoolSubscription.findUnique({ where: { schoolId: S1.id } }))!.plan === 'STANDARD');
    const created = await own('POST', `/api/platform/schools/${legacy.id}/subscription`, { plan: 'LEGACY_PLAN', status: 'TRIAL', startDate: dayStr(-1), endDate: dayStr(30) });
    check('a school with none gets one (201): the legacy school becomes metered, and the creation is audited', created.status === 201 && created.json.data.subscription.status === 'TRIAL' && created.json.data.subscription.plan === 'LEGACY_PLAN' && (await auditCount({ schoolId: legacy.id, action: 'SUBSCRIPTION_INITIALIZED', actorId: ownerId })) === 1);
    check('...and the legacy administrator still works inside the trial window', (await reach(legacySession)).status === 200);
    await prisma.schoolSubscription.delete({ where: { schoolId: legacy.id } }); // back to the unmetered legacy state for the later sections
    const L = await prisma.school.create({ data: { name: 'Phase3 Race', code: `RACE3-${RUN}` } });
    createdSchoolIds.push(L.id);
    const bothCreate = await Promise.all([1, 2].map((i) => own('POST', `/api/platform/schools/${L.id}/subscription`, { plan: `P${i}`, startDate: dayStr(0), endDate: dayStr(30) })));
    check('two concurrent creations: exactly one 201 and one 409 (the unique index and the handler agree), one row', bothCreate.map((r) => r.status).sort().join(',') === '201,409' && (await prisma.schoolSubscription.count({ where: { schoolId: L.id } })) === 1);

    const bad = await Promise.all([
      own('POST', `/api/platform/schools/${S2.id}/subscription`, { plan: 'bad plan!', startDate: dayStr(0), endDate: dayStr(30) }),
      own('POST', `/api/platform/schools/${L.id}/subscription`, { plan: 'X', startDate: '2030-02-30', endDate: '2030-03-01' }),
      own('POST', `/api/platform/schools/${L.id}/subscription`, { plan: 'X', startDate: dayStr(10), endDate: dayStr(5) }),
      own('POST', `/api/platform/schools/${L.id}/subscription`, { plan: 'X', status: 'EXPIRED', startDate: dayStr(0), endDate: dayStr(30) }),
      own('POST', `/api/platform/schools/${L.id}/subscription`, { plan: 'X', startDate: dayStr(0), endDate: dayStr(30), price: 99 }),
      own('POST', `/api/platform/schools/${L.id}/subscription`, { plan: 'X', startDate: dayStr(0), endDate: dayStr(30), schoolId: UUID0 }),
      own('POST', `/api/platform/schools/${L.id}/subscription`, {}),
    ]);
    check('creation validation: bad plan, impossible date, end before start, a status that cannot be created, a price field, a foreign schoolId, an empty body are all 400', bad.every((r) => r.status === 400), bad.map((r) => r.status).join(','));

    // updates
    const upd = await own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { plan: 'PREMIUM' });
    const updEvent = await prisma.platformAuditEvent.findFirst({ where: { schoolId: S1.id, action: 'SUBSCRIPTION_UPDATED' }, orderBy: { createdAt: 'desc' } });
    check('the plan can be changed (200, changedFields = plan) and the audit event holds the before and after', upd.status === 200 && upd.json.data.subscription.plan === 'PREMIUM' && upd.json.data.changedFields.join() === 'plan' && !!updEvent && (updEvent.metadata as Record<string, unknown>).previousPlan === 'STANDARD' && (updEvent.metadata as Record<string, unknown>).plan === 'PREMIUM' && updEvent.actorId === ownerId && updEvent.targetType === 'SUBSCRIPTION');
    const newDates = await own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { startDate: dayStr(-10), endDate: dayStr(100) });
    check('start and expiry dates can be changed together', newDates.status === 200 && newDates.json.data.subscription.startDate === dayStr(-10) && newDates.json.data.subscription.endDate === dayStr(100) && newDates.json.data.changedFields.sort().join() === 'endDate,startDate');
    for (const status of ['EXPIRED', 'CANCELLED', 'SUSPENDED']) {
      const r = await own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { status });
      const ses = await reach(S1.token);
      check(`status ${status}: accepted, and the school's open session is refused at once (403 SUBSCRIPTION_${status})`, r.status === 200 && r.json.data.subscription.status === status && ses.status === 403 && ses.code === `SUBSCRIPTION_${status}`, `${r.status} ${ses.status} ${ses.code}`);
    }
    const toTrial = await own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { status: 'TRIAL' });
    check('status TRIAL restores access; ACTIVE too', toTrial.status === 200 && (await reach(S1.token)).status === 200 && (await own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { status: 'ACTIVE' })).status === 200);
    const badUpd = await Promise.all([
      own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { status: 'PAID' }),
      own('PATCH', `/api/platform/schools/${S1.id}/subscription`, {}),
      own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { startDate: dayStr(10), endDate: dayStr(5) }),
      own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { endDate: dayStr(-60) }), // before the STORED start date (-10): the merged result is invalid
      own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { startDate: dayStr(200) }), // after the STORED end date (+100)
      own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { plan: 'bad plan' }),
      own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { price: 10 }),
      own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { startDate: 'tomorrow' }),
    ]);
    check('update validation: unknown status, empty body, reversed dates, a date that conflicts with the STORED other date (both ways), bad plan, a price field, a malformed date are all 400', badUpd.every((r) => r.status === 400), badUpd.map((r) => r.status).join(','));
    const same = await own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { plan: 'PREMIUM', status: 'ACTIVE' });
    check('an update that changes nothing is a 409 NO_CHANGE with no audit event', same.status === 409 && same.json.code === 'NO_CHANGE');
    check('updating or extending a school with no subscription is a 404 SUBSCRIPTION_NOT_FOUND', (await own('PATCH', `/api/platform/schools/${legacy.id}/subscription`, { plan: 'X' })).json.code === 'SUBSCRIPTION_NOT_FOUND' && (await own('POST', `/api/platform/schools/${legacy.id}/subscription/extend`, { days: 5 })).json.code === 'SUBSCRIPTION_NOT_FOUND');
    check('the database CHECK constraints are never what refuses these (validation answered 400, not 500): the rows are intact', (await prisma.schoolSubscription.findUnique({ where: { schoolId: S1.id } }))!.plan === 'PREMIUM');

    // extension
    const cur = (await prisma.schoolSubscription.findUnique({ where: { schoolId: S1.id } }))!;
    const ext1 = await own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 30 });
    const expectEnd = new Date(cur.endDate.getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
    check('extend by days adds them to the CURRENT end date, and is audited with previous and new end date', ext1.status === 200 && ext1.json.data.subscription.endDate === expectEnd && (await prisma.platformAuditEvent.findFirst({ where: { schoolId: S1.id, action: 'SUBSCRIPTION_EXTENDED' } }).then((e) => (e!.metadata as Record<string, unknown>).previousEndDate === day(cur.endDate) && (e!.metadata as Record<string, unknown>).endDate === expectEnd)));
    const ext2 = await own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { endDate: dayStr(400) });
    check('extend to a date sets it', ext2.status === 200 && ext2.json.data.subscription.endDate === dayStr(400));
    const extBad = await Promise.all([
      own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { endDate: dayStr(400) }), // not later
      own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { endDate: dayStr(10) }), // earlier
      own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 0 }),
      own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 4000 }),
      own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 1.5 }),
      own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 5, endDate: dayStr(500) }),
      own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, {}),
    ]);
    check('extension validation: not later, earlier, 0 days, too many days, fractional days, both fields, neither are all 400', extBad.every((r) => r.status === 400), extBad.map((r) => r.status).join(','));
    const before = (await prisma.schoolSubscription.findUnique({ where: { schoolId: S1.id } }))!.endDate;
    await Promise.all([own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 5 }), own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 5 })]);
    check('two concurrent extensions are serialized on the row (10 days in total, neither is lost)', (await prisma.schoolSubscription.findUnique({ where: { schoolId: S1.id } }))!.endDate.getTime() === before.getTime() + 10 * 86_400_000);
    // extension and expiry by date
    await prisma.schoolSubscription.update({ where: { schoolId: S1.id }, data: { startDate: new Date(`${dayStr(-60)}T00:00:00Z`), endDate: new Date(`${dayStr(-2)}T00:00:00Z`) } });
    const lapsed = await reach(S1.token);
    await own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 30 });
    check('an ACTIVE subscription that lapsed BY DATE is refused, and an extension admits the school again (no scheduled job involved)', lapsed.code === 'SUBSCRIPTION_EXPIRED' && (await reach(S1.token)).status === 200);
    await own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { status: 'EXPIRED' });
    await own('POST', `/api/platform/schools/${S1.id}/subscription/extend`, { days: 30 });
    check('extending a subscription whose STATUS is EXPIRED does not reinstate it (status is separate; PATCH is needed)', (await reach(S1.token)).code === 'SUBSCRIPTION_EXPIRED');
    await own('PATCH', `/api/platform/schools/${S1.id}/subscription`, { status: 'ACTIVE' });

    // the account and the subscription stay separate
    const S3 = await makeSchool('S3');
    await own('PATCH', `/api/platform/schools/${S3.id}/suspend`, { reason: 'test' });
    const setActive = await own('PATCH', `/api/platform/schools/${S3.id}/subscription`, { status: 'ACTIVE', plan: 'GOLD' });
    const ext3 = await own('POST', `/api/platform/schools/${S3.id}/subscription/extend`, { days: 90 });
    const s3 = await prisma.school.findUnique({ where: { id: S3.id } });
    check('changing or extending the subscription of a SUSPENDED school NEVER reactivates it: the account stays SUSPENDED and the session stays refused', setActive.status === 200 && ext3.status === 200 && s3!.status === 'SUSPENDED' && setActive.json.data.schoolStatus === 'SUSPENDED' && setActive.json.data.access.code === 'SCHOOL_SUSPENDED' && (await reach(S3.token)).code === 'SCHOOL_SUSPENDED');
    check('and the reverse: suspending the school leaves the subscription row untouched', (await prisma.schoolSubscription.findUnique({ where: { schoolId: S3.id } }))!.status === 'ACTIVE');
    check('no payment, price or revenue field exists anywhere in the subscription responses', !/price|amount|currency|invoice|revenue|payment/i.test(JSON.stringify([sub0.json, upd.json, ext1.json])));

    // =====================================================================================================================================
    section('E. school administrators');
    const S4 = await makeSchool('S4');
    const second = await prisma.admin.create({ data: { schoolId: S4.id, name: 'Second Admin', email: `second-${RUN.toLowerCase()}@test.local`, passwordHash: await hashPassword('Second#Pass-2031') } });
    const list = await own('GET', `/api/platform/schools/${S4.id}/admins`);
    check('lists the school\'s administrators with safe fields only', list.status === 200 && list.json.data.length === 2 && ['id', 'schoolId', 'name', 'email', 'isActive', 'mustChangePassword', 'passwordChangedAt', 'createdAt'].every((k) => k in list.json.data[0]) && !/passwordHash|pbkdf2|token/i.test(list.res.body));
    const one = await own('GET', `/api/platform/schools/${S4.id}/admins/${S4.adminId}`);
    check('one administrator\'s details: mustChangePassword false after the change, passwordChangedAt set', one.status === 200 && one.json.data.email === S4.email && one.json.data.mustChangePassword === false && one.json.data.passwordChangedAt !== null && !/passwordHash|pbkdf2|token/i.test(one.res.body));
    check('an administrator of ANOTHER school under this school\'s URL is a 404 (tenant isolation), and an unknown school 404, a malformed id 400', (await own('GET', `/api/platform/schools/${S1.id}/admins/${S4.adminId}`)).status === 404 && (await own('GET', `/api/platform/schools/${UUID0}/admins`)).status === 404 && (await own('GET', `/api/platform/schools/${S4.id}/admins/nope`)).status === 400);
    check('...and no action can reach another school\'s administrator through the wrong school URL', (await own('PATCH', `/api/platform/schools/${S1.id}/admins/${S4.adminId}/deactivate`)).status === 404 && (await own('POST', `/api/platform/schools/${S1.id}/admins/${S4.adminId}/reset-password`)).status === 404 && (await prisma.admin.findUnique({ where: { id: S4.adminId } }))!.isActive === true);

    const deact = await own('PATCH', `/api/platform/schools/${S4.id}/admins/${S4.adminId}/deactivate`);
    check('deactivation (200): the administrator is inactive, its sessions were removed', deact.status === 200 && deact.json.data.admin.isActive === false && deact.json.data.devicesSignedOut >= 1 && (await prisma.adminSession.count({ where: { adminId: S4.adminId } })) === 0);
    const deadSession = await app.inject({ method: 'GET', url: '/api/teachers', headers: { cookie: `session_token=${S4.token}` } });
    check('the administrator\'s existing session is dead at once (401)', deadSession.statusCode === 401);
    const deadLogin = await schoolLogin(S4.id, S4.email, NEW_PASSWORD);
    const wrongLogin = await schoolLogin(S4.id, S4.email, 'Wrong#Password-1');
    check('and it cannot sign in: the answer is identical to a wrong password (nothing reveals the account is disabled)', deadLogin.status === 401 && deadLogin.res.body === wrongLogin.res.body);
    check('the OTHER administrator of the same school is unaffected', (await schoolLogin(S4.id, second.email, 'Second#Pass-2031')).status === 200);
    const deactEvent = await prisma.platformAuditEvent.findFirst({ where: { schoolId: S4.id, action: 'ADMIN_DEACTIVATED' } });
    check('audited: actor, action, target administrator, timestamp', !!deactEvent && deactEvent.actorId === ownerId && deactEvent.targetType === 'ADMIN' && deactEvent.targetId === S4.adminId);
    check('deactivating again is a 409 NO_CHANGE (no second event)', (await own('PATCH', `/api/platform/schools/${S4.id}/admins/${S4.adminId}/deactivate`)).status === 409 && (await auditCount({ action: 'ADMIN_DEACTIVATED', targetId: S4.adminId })) === 1);

    await own('PATCH', `/api/platform/schools/${S4.id}/suspend`);
    const reactSuspended = await own('PATCH', `/api/platform/schools/${S4.id}/admins/${S4.adminId}/reactivate`);
    const stillRefused = await schoolLogin(S4.id, S4.email, NEW_PASSWORD);
    check('reactivating an administrator of a SUSPENDED school: the administrator is active again but the school still refuses it (403 SCHOOL_SUSPENDED); the response says so', reactSuspended.status === 200 && reactSuspended.json.data.admin.isActive === true && reactSuspended.json.data.schoolAccess.code === 'SCHOOL_SUSPENDED' && /still refused/.test(reactSuspended.json.message) && stillRefused.status === 403 && stillRefused.json.code === 'SCHOOL_SUSPENDED');
    await own('PATCH', `/api/platform/schools/${S4.id}/reactivate`);
    await prisma.schoolSubscription.update({ where: { schoolId: S4.id }, data: { status: 'CANCELLED' } });
    check('...and likewise a cancelled subscription', (await schoolLogin(S4.id, S4.email, NEW_PASSWORD)).json.code === 'SUBSCRIPTION_CANCELLED');
    await prisma.schoolSubscription.update({ where: { schoolId: S4.id }, data: { status: 'ACTIVE' } });
    const backIn = await schoolLogin(S4.id, S4.email, NEW_PASSWORD);
    check('once the school admits it, the reactivated administrator signs in again (fresh session)', backIn.status === 200 && (await reach(backIn.token)).status === 200);
    check('reactivating an active administrator is a 409 NO_CHANGE; ADMIN_REACTIVATED is audited', (await own('PATCH', `/api/platform/schools/${S4.id}/admins/${S4.adminId}/reactivate`)).status === 409 && (await auditCount({ action: 'ADMIN_REACTIVATED', targetId: S4.adminId })) === 1);

    const oldHash = (await prisma.admin.findUnique({ where: { id: S4.adminId } }))!.passwordHash;
    const sessionBeforeReset = (await schoolLogin(S4.id, S4.email, NEW_PASSWORD)).token;
    const reset = await own('POST', `/api/platform/schools/${S4.id}/admins/${S4.adminId}/reset-password`);
    const tmp = reset.json.data?.temporaryPassword as string;
    check('reset-password (200): a new temporary password is returned, mustChangePassword true, never cached', reset.status === 200 && typeof tmp === 'string' && tmp.length === 24 && reset.json.data.mustChangePassword === true && String(reset.res.headers['cache-control']).includes('no-store'));
    const rowAfter = await prisma.admin.findUnique({ where: { id: S4.adminId } });
    check('stored only as a new PBKDF2 hash; the flag is set; the old hash is replaced; the plaintext is not in the row', /^pbkdf2\$220000\$/.test(rowAfter!.passwordHash) && rowAfter!.passwordHash !== oldHash && rowAfter!.mustChangePassword === true && !JSON.stringify(rowAfter).includes(tmp));
    check('ALL the administrator\'s sessions were revoked', (await prisma.adminSession.count({ where: { adminId: S4.adminId } })) === 0 && (await app.inject({ method: 'GET', url: '/api/admin/me', headers: { cookie: `session_token=${sessionBeforeReset}` } })).statusCode === 401);
    const oldPw = await schoolLogin(S4.id, S4.email, NEW_PASSWORD);
    const newPw = await schoolLogin(S4.id, S4.email, tmp);
    check('the old password no longer works; the new one signs in as a RESTRICTED session that must change the password first', oldPw.status === 401 && newPw.status === 200 && newPw.json.data.mustChangePassword === true && (await reach(newPw.token)).code === 'PASSWORD_CHANGE_REQUIRED');
    const resetEvents = await prisma.platformAuditEvent.findMany({ where: { schoolId: S4.id, targetId: S4.adminId, action: { in: ['ADMIN_PASSWORD_RESET', 'TEMP_CREDENTIALS_ISSUED'] } } });
    check('audited (reset and credentials issued, by the owner) with no password and no hash anywhere in the trail', resetEvents.some((e) => e.action === 'ADMIN_PASSWORD_RESET' && e.actorId === ownerId) && resetEvents.some((e) => e.action === 'TEMP_CREDENTIALS_ISSUED') && !JSON.stringify(await prisma.platformAuditEvent.findMany({ where: { schoolId: S4.id } })).includes(tmp));
    const leakCount = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT (SELECT count(*) FROM admins WHERE "passwordHash" = ${tmp} OR name = ${tmp} OR email = ${tmp}) + (SELECT count(*) FROM platform_audit_events WHERE metadata::text LIKE ${'%' + tmp + '%'}) AS n`;
    const later = [await own('GET', `/api/platform/schools/${S4.id}/admins`), await own('GET', `/api/platform/schools/${S4.id}/admins/${S4.adminId}`), await own('GET', `/api/platform/schools/${S4.id}`), await own('GET', `/api/platform/audit-events?schoolId=${S4.id}`)];
    check('the plaintext exists nowhere else: no column, and no later owner API returns it', Number(leakCount[0]!.n) === 0 && later.every((r) => r.status === 200 && !r.res.body.includes(tmp)));
    check('a reset is repeatable (each issues a different password) and works for an unknown administrator as 404', (await own('POST', `/api/platform/schools/${S4.id}/admins/${S4.adminId}/reset-password`)).json.data.temporaryPassword !== tmp && (await own('POST', `/api/platform/schools/${S4.id}/admins/${UUID0}/reset-password`)).status === 404);
    check('state-changing admin routes take no body: a stray field is a 400', (await own('PATCH', `/api/platform/schools/${S4.id}/admins/${S4.adminId}/deactivate`, { force: true })).status === 400 && (await own('POST', `/api/platform/schools/${S4.id}/admins/${S4.adminId}/reset-password`, { password: 'Chosen#Pass-1' })).status === 400);

    // =====================================================================================================================================
    section('F. analytics');
    // one school in every subscription bucket
    const F = {
      trial: await makeSchool('F1'), expiredByDate: await makeSchool('F2'), cancelled: await makeSchool('F3'), subSuspended: await makeSchool('F4'), notStarted: await makeSchool('F5'),
    };
    await own('PATCH', `/api/platform/schools/${F.trial.id}/subscription`, { status: 'TRIAL' });
    await own('PATCH', `/api/platform/schools/${F.expiredByDate.id}/subscription`, { startDate: dayStr(-60), endDate: dayStr(-3) });
    await own('PATCH', `/api/platform/schools/${F.cancelled.id}/subscription`, { status: 'CANCELLED' });
    await own('PATCH', `/api/platform/schools/${F.subSuspended.id}/subscription`, { status: 'SUSPENDED' });
    await own('PATCH', `/api/platform/schools/${F.notStarted.id}/subscription`, { startDate: dayStr(10), endDate: dayStr(40) });
    await own('PATCH', `/api/platform/schools/${F.trial.id}/suspend`, {}); // an account suspension is a different axis

    // THE UTC-MIDNIGHT RACE. The analytics service and the independent recomputation below each read "today" (UTC) themselves, so a report taken just before 00:00 UTC and a
    // recomputation taken just after it would disagree through no fault of the service. Every report/recomputation pair therefore runs inside ONE UTC day: it does not
    // start in the last seconds before midnight (it waits for the new day instead), and if the day changed while it ran, the whole pair is taken again.
    const utcDay = (): string => new Date().toISOString().slice(0, 10);
    const onOneUtcDay = async <T>(work: () => Promise<T>): Promise<{ result: T; day: string }> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const msToMidnight = 86_400_000 - (Date.now() % 86_400_000);
        if (msToMidnight < 15_000) await new Promise((resolve) => setTimeout(resolve, msToMidnight + 1_000));
        const day = utcDay();
        const result = await work();
        if (utcDay() === day) return { result, day };
      }
      throw new Error('the UTC day changed during every attempt');
    };
    const independent = async () => {
      const schools = await prisma.school.findMany({ select: { status: true, createdAt: true, subscription: true } });
      const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
      const grace = getSubscriptionGraceDays();
      const bucket = { active: 0, trial: 0, expired: 0, notStarted: 0, cancelled: 0, suspended: 0, none: 0 };
      for (const s of schools) {
        const sub = s.subscription;
        if (!sub) { bucket.none++; continue; }
        if (sub.status === 'CANCELLED') bucket.cancelled++;
        else if (sub.status === 'SUSPENDED') bucket.suspended++;
        else if (sub.status === 'EXPIRED') bucket.expired++;
        else if (today < sub.startDate.getTime()) bucket.notStarted++;
        else if (today > sub.endDate.getTime() + grace * 86_400_000) bucket.expired++;
        else if (sub.status === 'ACTIVE') bucket.active++;
        else bucket.trial++;
      }
      const now = new Date();
      return {
        total: schools.length, active: schools.filter((s) => s.status === 'ACTIVE').length, suspended: schools.filter((s) => s.status === 'SUSPENDED').length, bucket,
        thisMonth: schools.filter((s) => s.createdAt.getUTCFullYear() === now.getUTCFullYear() && s.createdAt.getUTCMonth() === now.getUTCMonth()).length,
        lastMonth: ((): number => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)); return schools.filter((s) => s.createdAt.getUTCFullYear() === d.getUTCFullYear() && s.createdAt.getUTCMonth() === d.getUTCMonth()).length; })(),
      };
    };
    const { result: [an, exp], day: anDay } = await onOneUtcDay(async () => [await own('GET', '/api/platform/analytics'), await independent()] as const);
    const ad = an.json.data;
    check('analytics (200): totals, active and suspended schools equal the database', an.status === 200 && ad.schools.total === exp.total && ad.schools.active === exp.active && ad.schools.suspended === exp.suspended && ad.schools.active + ad.schools.suspended === ad.schools.total);
    check('subscription buckets (active, trial, expired, notStarted, cancelled, suspended, none) equal an independent computation from the rows', JSON.stringify(ad.subscriptions) === JSON.stringify(exp.bucket), `${JSON.stringify(ad.subscriptions)} vs ${JSON.stringify(exp.bucket)}`);
    check('...they are mutually exclusive and add up to the number of schools', Object.values(ad.subscriptions as Record<string, number>).reduce((a, b) => a + b, 0) === ad.schools.total);
    check('the fixtures are really there: every bucket in use is non-zero (trial, expired by date, cancelled, suspended, not started, none)', ad.subscriptions.trial >= 1 && ad.subscriptions.expired >= 1 && ad.subscriptions.cancelled >= 1 && ad.subscriptions.suspended >= 1 && ad.subscriptions.notStarted >= 1 && ad.subscriptions.none >= 1 && ad.subscriptions.active >= 1);
    const series = ad.schoolsCreatedByMonth as Array<{ month: string; count: number }>;
    const monthNow = new Date().toISOString().slice(0, 7);
    check('creation counts by month: 12 zero-filled calendar months in order, ending at the current UTC month, and matching the database', series.length === 12 && series.at(-1)!.month === monthNow && series.every((m, i) => i === 0 || m.month > series[i - 1]!.month) && series.at(-1)!.count === exp.thisMonth && series.at(-2)!.count === exp.lastMonth && series.every((m) => /^\d{4}-\d{2}$/.test(m.month) && m.count >= 0));
    check('the report states its boundaries: UTC, the as-of date, the grace days; and invents nothing (no revenue field)', ad.timeZone === 'UTC' && ad.asOfDate === anDay && ad.subscriptionGraceDays === getSubscriptionGraceDays() && !/revenue|payment|price|mrr|arr/i.test(an.res.body));
    const before3 = ad.schools.total;
    const Fx = await makeSchool('F6');
    const an2 = (await own('GET', '/api/platform/analytics?months=3')).json.data;
    check('creating a school moves the numbers: total +1 and this month\'s count +1; ?months=3 returns exactly 3 months', an2.schools.total === before3 + 1 && an2.schoolsCreatedByMonth.length === 3 && an2.schoolsCreatedByMonth.at(-1).count === exp.thisMonth + 1 && Fx.id.length > 0);
    check('invalid months (0, 61, 1.5, abc) and unknown parameters are 400', (await Promise.all(['?months=0', '?months=61', '?months=1.5', '?months=abc', '?foo=1'].map((q) => own('GET', `/api/platform/analytics${q}`)))).every((r) => r.status === 400));
    // Baseline and subject are taken back to back, from the same fixtures (every school in the database, whatever other sections or suites left behind), differing ONLY in the grace days.
    const { result: { noGrace, withGrace, expGrace } } = await onOneUtcDay(async () => {
      try {
        const noGrace = (await own('GET', '/api/platform/analytics')).json.data;
        setSubscriptionGraceDays(3);
        const withGrace = (await own('GET', '/api/platform/analytics')).json.data;
        const expGrace = await independent();
        return { noGrace, withGrace, expGrace };
      } finally {
        setSubscriptionGraceDays(0); // also when the attempt is repeated: every attempt starts from grace 0
      }
    });
    const B0 = noGrace.subscriptions as Record<string, number>;
    const B3 = withGrace.subscriptions as Record<string, number>;
    const moved = B0.expired! - B3.expired!; // schools that are past their end date by 1..3 days: expired at 0 grace, still active/trial at 3 (how many depends on the fixtures present, so it is not hard-coded)
    check('the effective counts honour SUBSCRIPTION_GRACE_DAYS exactly as the access rule does (a school 3 days past its end date is expired at 0 grace, active at 3)',
      withGrace.subscriptionGraceDays === 3 && noGrace.subscriptionGraceDays === 0 &&
      JSON.stringify(B3) === JSON.stringify(expGrace.bucket) && // the whole breakdown equals an independent computation from the rows (the real aggregation check)
      moved >= 1 && // this suite's own fixture (3 days past) is among them, so a report that ignores the grace days fails here
      B3.active! + B3.trial! - (B0.active! + B0.trial!) === moved && // exactly the schools that left "expired" arrived in active/trial...
      (['notStarted', 'cancelled', 'suspended', 'none'] as const).every((k) => B0[k] === B3[k]) && // ...and no other bucket moved
      Object.values(B0).reduce((a, b) => a + b, 0) === Object.values(B3).reduce((a, b) => a + b, 0), // ...and nobody was lost or counted twice
      `grace=${withGrace.subscriptionGraceDays} got=${JSON.stringify(B3)} exp=${JSON.stringify(expGrace.bucket)} baseline=${JSON.stringify(B0)}`);

    // =====================================================================================================================================
    section('G. audit log');
    const audit = (q = '') => own('GET', `/api/platform/audit-events${q}`);
    const all = await audit('?limit=200');
    check('lists events (200) newest first with actor, action, target, school, timestamp, metadata; meta.total counts all', all.status === 200 && all.json.data.length > 0 && all.json.meta.total >= all.json.data.length && all.json.data.every((e: any, i: number, a: any[]) => i === 0 || a[i - 1].createdAt >= e.createdAt) && ['id', 'action', 'actorType', 'actorId', 'actorName', 'targetType', 'targetId', 'schoolId', 'schoolName', 'schoolCode', 'metadata', 'createdAt'].every((k) => k in all.json.data[0]));
    const p1 = await audit(`?schoolId=${S1.id}&limit=3&offset=0`);
    const p2 = await audit(`?schoolId=${S1.id}&limit=3&offset=3`);
    const total1 = await auditCount({ schoolId: S1.id });
    check('pagination: limit and offset page without overlap, and meta.total is the full count for the filter', p1.json.data.length === 3 && p1.json.meta.limit === 3 && p1.json.meta.total === total1 && p2.json.data.every((e: any) => !p1.json.data.some((x: any) => x.id === e.id)) && p2.json.meta.offset === 3);
    const byAction = await audit(`?action=SCHOOL_SUSPENDED&schoolId=${S1.id}`);
    check('filter by action', byAction.json.data.length === 1 && byAction.json.data[0].action === 'SCHOOL_SUSPENDED' && byAction.json.data[0].metadata.reason === 'Unpaid invoice (test)');
    const byActor = await audit(`?actorId=${ownerId}&limit=200`);
    check('filter by actor (the owner): only that actor\'s events, with the actor\'s name', byActor.json.data.length > 10 && byActor.json.data.every((e: any) => e.actorId === ownerId && e.actorName === 'Phase3 Owner') && (await audit(`?actorId=${UUID0}`)).json.meta.total === 0);
    const bySchool = await audit(`?schoolId=${S4.id}&limit=200`);
    check('filter by target school: only that school\'s events, carrying its name and code', bySchool.json.data.length > 0 && bySchool.json.data.every((e: any) => e.schoolId === S4.id && e.schoolCode === `P3-${RUN}-S4`));
    check('filter by actor type and by target type/target id', (await audit('?actorType=SYSTEM&limit=200')).json.data.every((e: any) => e.actorType === 'SYSTEM') && (await audit('?actorType=SYSTEM')).json.meta.total === (await prisma.platformAuditEvent.count({ where: { actorType: 'SYSTEM' } })) && (await audit(`?targetType=ADMIN&targetId=${S4.adminId}&limit=200`)).json.data.every((e: any) => e.targetType === 'ADMIN' && e.targetId === S4.adminId) && (await audit(`?actorType=SCHOOL_ADMIN&schoolId=${S4.id}`)).json.data.map((e: any) => e.action).sort().join() === 'ADMIN_PASSWORD_CHANGED,SCHOOL_ADMIN_REGISTERED');
    const bySearch = await audit(`?search=${encodeURIComponent(`p3-${RUN}-s4`.toLowerCase())}&limit=200`);
    check('search by school code or name (case-insensitive): the events of the matching schools only', bySearch.json.data.length > 0 && bySearch.json.data.every((e: any) => e.schoolId === S4.id) && (await audit('?search=zzz-no-such-school-zzz')).json.meta.total === 0 && (await audit(`?search=${encodeURIComponent(`Phase3 School S4`)}`)).json.data.every((e: any) => e.schoolId === S4.id));
    const today = dayStr(0);
    const inRange = await audit(`?schoolId=${S4.id}&from=${today}&to=${today}&limit=200`);
    check('date range: a bare date covers the WHOLE UTC day (from and to inclusive)', inRange.json.meta.total === (await auditCount({ schoolId: S4.id })) && inRange.json.meta.total > 0);
    check('...yesterday-only and tomorrow-onward ranges are empty', (await audit(`?schoolId=${S4.id}&to=${dayStr(-1)}`)).json.meta.total === 0 && (await audit(`?schoolId=${S4.id}&from=${dayStr(1)}`)).json.meta.total === 0);
    const firstEvent = await prisma.platformAuditEvent.findFirst({ where: { schoolId: S4.id }, orderBy: { createdAt: 'asc' } });
    const iso = firstEvent!.createdAt.toISOString();
    check('...and an ISO instant is exact: from = an event\'s own instant includes it, one millisecond later excludes it', (await audit(`?schoolId=${S4.id}&from=${encodeURIComponent(iso)}&limit=200`)).json.data.some((e: any) => e.id === firstEvent!.id) && !(await audit(`?schoolId=${S4.id}&from=${encodeURIComponent(new Date(firstEvent!.createdAt.getTime() + 1).toISOString())}&limit=200`)).json.data.some((e: any) => e.id === firstEvent!.id));
    const badAudit = await Promise.all(['?action=NOPE', '?actorId=abc', '?schoolId=abc', '?targetId=abc', '?targetType=PLANET', '?from=yesterday', '?from=2026-02-30', '?to=2026-13-01', `?from=${dayStr(5)}&to=${dayStr(1)}`, '?limit=0', '?limit=201', '?offset=-1', '?foo=bar', '?search='].map((q) => audit(q)));
    check('invalid filters are 400: unknown action, malformed ids, bad or impossible dates, to before from, limit 0 or 201, negative offset, unknown parameter, empty search', badAudit.every((r) => r.status === 400), badAudit.map((r) => r.status).join(','));
    check('no credential, hash, token or temporary password is ever in the audit API, across ALL events', (await audit('?limit=200')).res.body.length > 0 && !SECRETISH.test(all.res.body) && !all.res.body.includes(tmp) && !all.res.body.includes(S1.registrationCode) && !/"temporaryPassword"|"password"/i.test(all.res.body));
    const planted = await prisma.platformAuditEvent.create({ data: { actorType: 'SYSTEM', action: 'SCHOOL_CREATED', targetType: 'SCHOOL', targetId: S4.id, schoolId: S4.id, metadata: { plan: 'OK', password: 'Planted#Secret-1', passwordHash: 'pbkdf2$planted', sessionToken: 'x', nested: { a: 1 } } } });
    const readPlanted = (await audit(`?actorType=SYSTEM&schoolId=${S4.id}`)).json.data.find((e: any) => e.id === planted.id);
    check('defence in depth: forbidden metadata keys planted straight into the table are still filtered out on READ', readPlanted?.metadata?.plan === 'OK' && Object.keys(readPlanted.metadata).join() === 'plan' && JSON.stringify(scrubMetadata({ password: 'x', Secret: 'y', plan: 'A', n: { a: 1 }, k: null })) === '{"plan":"A","k":null}');
    check('the log is read-only through the API: POST/PATCH/DELETE on it do not exist', (await app.inject({ method: 'POST', url: '/api/platform/audit-events', headers: { cookie, origin: ADMIN_ORIGIN }, payload: {} })).statusCode === 404 && (await app.inject({ method: 'DELETE', url: '/api/platform/audit-events', headers: { cookie, origin: ADMIN_ORIGIN } })).statusCode === 404);
    const evCount = await auditCount({});
    await own('GET', '/api/platform/analytics'); await own('GET', '/api/platform/health'); await audit('');
    check('reading (analytics, health, audit) writes no audit events', (await auditCount({})) === evCount);

    // =====================================================================================================================================
    section('H. health');
    const h = await own('GET', '/api/platform/health');
    const hd = h.json.data;
    const STATUS = ['healthy', 'degraded', 'unavailable'];
    check('owner health (200): overall status and backend, database and solver components, each with a status from the fixed set', h.status === 200 && STATUS.includes(hd.status) && ['backend', 'database', 'solver'].every((k) => STATUS.includes(hd.components[k].status)) && typeof hd.checkedAt === 'string');
    check('backend healthy with uptime; the database answers (healthy) with a latency', hd.components.backend.status === 'healthy' && hd.components.backend.uptimeSeconds >= 0 && hd.components.database.status === 'healthy' && typeof hd.components.database.latencyMs === 'number');
    check('the solver component reflects the real installation check (no scheduling job is run)', hd.components.solver.status === 'healthy' || hd.components.solver.status === 'unavailable');
    const dbUrl = process.env.DATABASE_URL ?? '';
    const urlBits = (() => { try { const u = new URL(dbUrl); return [u.hostname, u.username, u.password, u.pathname.slice(1), dbUrl].filter((x) => x.length > 3); } catch { return [dbUrl].filter((x) => x.length > 3); } })();
    const LEAKS = [/postgres(ql)?:\/\//i, /DATABASE_URL|COOKIE_SECRET|SOLVER_PYTHON|NODE_ENV|process\.env/, /\/Users\/|\/home\/|\/var\/|\/tmp\/|\.venv|solver\/main\.py|node_modules/, /\bat \S+ \(|stack|Error:/i, new RegExp(STRONG)];
    check('the health response leaks nothing: no database URL, host, user or name, no environment variable name or value, no file path, no stack trace, no secret', urlBits.every((b) => !h.res.body.includes(b)) && LEAKS.every((re) => !re.test(h.res.body)), h.res.body.slice(0, 300));
    const leakyDb = { $queryRaw: async () => { throw new Error(`connect ECONNREFUSED postgresql://admin:Sup3rSecret@db.internal:5432/prod /Users/ops/app/node_modules/pg/lib/client.js`); } };
    const leakySolver = () => { throw new Error('ENOENT /Users/ops/app/solver/.venv/bin/python secret-token-123'); };
    const downDb = await new PlatformHealthService(leakyDb as never, () => null).check();
    check('database down: overall UNAVAILABLE, the database component unavailable, and the error text (URL, password, paths) is nowhere in the answer', downDb.status === 'unavailable' && downDb.components.database.status === 'unavailable' && !/Sup3rSecret|postgresql:|\/Users|ECONNREFUSED|node_modules/.test(JSON.stringify(downDb)));
    const noSolver = await new PlatformHealthService({ $queryRaw: async () => [{ '?column?': 1 }] } as never, () => 'The Python interpreter python is not available (ENOENT) /Users/ops/solver').check();
    check('solver missing: overall DEGRADED (schools can still work), the solver component unavailable, with a fixed sentence and no path', noSolver.status === 'degraded' && noSolver.components.solver.status === 'unavailable' && noSolver.components.database.status === 'healthy' && !/Users|ENOENT|python/i.test(JSON.stringify(noSolver.components.solver)));
    const throwingSolver = await new PlatformHealthService({ $queryRaw: async () => [] } as never, leakySolver).check();
    check('a solver check that THROWS is contained: unavailable, with no message copied', throwingSolver.components.solver.status === 'unavailable' && !/secret-token|Users|ENOENT/.test(JSON.stringify(throwingSolver)));
    const slowDb = await new PlatformHealthService({ $queryRaw: () => new Promise((r) => setTimeout(() => r([]), 1200)) } as never, () => null).check();
    check('a slow database (over one second) is DEGRADED, not healthy', slowDb.components.database.status === 'degraded' && slowDb.status === 'degraded');
    const allGood = await new PlatformHealthService({ $queryRaw: async () => [] } as never, () => null).check();
    check('everything fine: overall healthy', allGood.status === 'healthy');
    check('the public liveness probe GET /health is unchanged and needs no session', (await app.inject({ method: 'GET', url: '/health' })).statusCode === 200);

    // =====================================================================================================================================
    section('I. OpenAPI and documentation');
    await app.ready();
    const spec = app.swagger() as { paths: Record<string, Record<string, { security?: Array<Record<string, unknown>>; tags?: string[]; description?: string }>> };
    const documented: Array<[string, string, string]> = [
      ['patch', '/api/platform/schools/{id}/suspend', 'Platform Schools'], ['patch', '/api/platform/schools/{id}/reactivate', 'Platform Schools'],
      ['get', '/api/platform/schools/{id}/subscription', 'Platform Subscriptions'], ['post', '/api/platform/schools/{id}/subscription', 'Platform Subscriptions'],
      ['patch', '/api/platform/schools/{id}/subscription', 'Platform Subscriptions'], ['post', '/api/platform/schools/{id}/subscription/extend', 'Platform Subscriptions'],
      ['get', '/api/platform/schools/{id}/admins', 'Platform School Admins'], ['get', '/api/platform/schools/{id}/admins/{adminId}', 'Platform School Admins'],
      ['patch', '/api/platform/schools/{id}/admins/{adminId}/deactivate', 'Platform School Admins'], ['patch', '/api/platform/schools/{id}/admins/{adminId}/reactivate', 'Platform School Admins'],
      ['post', '/api/platform/schools/{id}/admins/{adminId}/reset-password', 'Platform School Admins'],
      ['get', '/api/platform/analytics', 'Platform Analytics'], ['get', '/api/platform/audit-events', 'Platform Audit'], ['get', '/api/platform/health', 'Platform Health'],
    ];
    check(`all ${documented.length} new operations are documented with the owner security scheme, their tag and a description`, documented.every(([m, p, t]) => { const op = spec.paths[p]?.[m]; return !!op && !!op.security?.[0]?.ownerCookieAuth && op.tags?.includes(t) === true && (op.description ?? '').length > 40; }));
    check('every platform operation in the document (old and new) is owner-secured, none is school-cookie-secured', Object.entries(spec.paths).filter(([p]) => p.startsWith('/api/platform/') && p !== '/api/platform/auth/login').every(([, ops]) => Object.values(ops).every((op) => !!op.security?.[0]?.ownerCookieAuth && !op.security?.[0]?.cookieAuth)));
    check('no payment, invoice or revenue route exists', !Object.keys(spec.paths).some((p) => /invoice|payment|revenue|billing/i.test(p)));
  } finally {
    setDefaultRateLimitStore(undefined);
    setSubscriptionGraceDays(0);
    await app.close().catch(() => undefined);
    // The audit trail is append-only (a database trigger refuses UPDATE and DELETE, migration 20261210090000): this test's events stay behind, harmlessly (they reference no row, and the
    // disposable database is reset, not cleaned up). They are found by their random ids only.
    await prisma.school.deleteMany({ where: { OR: [{ id: { in: createdSchoolIds } }, { code: { startsWith: `P3-${RUN}` } }] } });
    await prisma.platformOwner.deleteMany({ where: { id: ownerId } });
    await prisma.$executeRaw`DELETE FROM rate_limit_counters WHERE "key" LIKE 'owner-login-%' OR "key" LIKE 'password-change:%'`;
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
const day = (d: Date): string => d.toISOString().slice(0, 10);
main().catch(async (e) => { console.error(e); await prisma.$disconnect().catch(() => undefined); process.exit(1); });
