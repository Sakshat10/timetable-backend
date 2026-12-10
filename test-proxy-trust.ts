// H2 (Phase 5B): proxy trust and the client address that the owner login limiter sees. NO DATABASE: in-memory counters, a counted stub for password
// verification, and DATABASE_URL pointing at a closed port so that any accidental database use fails at once.
//   npx tsx test-proxy-trust.ts          (safe anywhere; it never connects to a database)
//
//   A  TRUST_PROXY parsing hardened: trust-everyone spellings, over-broad ranges, unspecified addresses and IPv4-mapped ranges all stop startup
//   B  the startup posture (what is logged, what is warned about, and that no address is ever echoed)
//   C  forwarded-header SPOOFING against the owner login under every supported configuration (none, one address, a range, a keyword, a hop count)
//   D  what a trusted proxy changes: per-client buckets behind it; and the two documented limits (a hop count is only as safe as the topology; no TRUST_PROXY behind
//      a proxy means one shared bucket, which fails SAFE: it can block, never bypass)
process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:9/never_connect';
process.env.DOTENV_CONFIG_PATH = '/nonexistent/proxy-trust-test-no-dotenv';
process.env.NODE_ENV = 'production';

import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import { MemoryRateLimitStore } from './test-fixtures/memory-rate-limit-store.js';

const { buildApp } = await import('./src/app.js');
const { describeTrustProxy, parseTrustProxy } = await import('./src/config/security.js');
const { setDefaultRateLimitStore } = await import('./src/middleware/rate-limit.distributed.js');
const { platformOwnerService, invalidOwnerCredentials } = await import('./src/modules/platform-auth/platform-owner.service.js');
const { adminService } = await import('./src/modules/admin/admin.service.js');
const { AppError } = await import('./src/utils/errors.js');

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);
const throwsWith = (fn: () => unknown, re: RegExp): boolean => { try { fn(); return false; } catch (e) { return re.test((e as Error).message); } };
const rejectsWith = async (p: Promise<unknown>, re: RegExp): Promise<boolean> => { try { await p; return false; } catch (e) { return re.test((e as Error).message); } };

const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const ADMIN_ORIGIN = 'https://admin.example.com';
const OWNER_EMAIL = 'owner@test.local';
const OWNER_PASSWORD = 'Owner#Pass-2031-xY';
const WRONG = 'Wrong#Password-9-zz';
const SCHOOL_ID = '11111111-1111-4111-8111-111111111111';
const SCHOOL_PASSWORD = 'Flow#Pass-2031';
const baseEnv = { NODE_ENV: 'production', COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', FRONTEND_URL: 'https://school.example.com', PLATFORM_ADMIN_URL: ADMIN_ORIGIN };

// ===========================================================================================================================================================
section('A. TRUST_PROXY parsing');
{
  const refused = (v: string): boolean => throwsWith(() => parseTrustProxy(v), /TRUST_PROXY/);
  check('"trust everyone" is refused in every spelling', ['true', 'TRUE', '*', '0.0.0.0/0', '::/0', '10.0.0.1,0.0.0.0/0', '10.0.0.0/0', '::ffff:0.0.0.0/0'].every(refused));
  check('ranges that cover a large part of the internet are refused (/1 .. /7 IPv4, /1 .. /6 IPv6): 0.0.0.0/1 + 128.0.0.0/1 would trust every IPv4 address', ['0.0.0.0/1', '128.0.0.0/1', '0.0.0.0/7', '64.0.0.0/2', '::/1', '8000::/1', '::/6'].every(refused));
  check('an IPv4-mapped IPv6 range that spans IPv4 space wider than /8 is refused (::ffff:0:0/96 is "all of IPv4")', ['::ffff:0:0/96', '::ffff:0.0.0.0/100', '0:0:0:0:0:ffff:0:0/96'].every(refused));
  check('the unspecified addresses name no proxy and are refused', ['0.0.0.0', '::', '10.0.0.1,0.0.0.0', '0:0:0:0:0:0:0:0'].every(refused));
  check('real proxy ranges are still accepted: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7, fd00::/8, ::ffff:10.0.0.0/104', JSON.stringify(parseTrustProxy('10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7, fd00::/8, ::ffff:10.0.0.0/104')) === '["10.0.0.0/8","172.16.0.0/12","192.168.0.0/16","fc00::/7","fd00::/8","::ffff:10.0.0.0/104"]');
  check('single addresses, the keywords and the documented defaults are unchanged', JSON.stringify(parseTrustProxy('10.0.0.1,::1,loopback')) === '["10.0.0.1","::1","loopback"]' && parseTrustProxy(undefined) === false && parseTrustProxy('1') === 1 && parseTrustProxy('10') === 10);
  check('hop counts outside 1..10 and malformed values are still refused', ['11', '-1', '1.5', 'false,loopback', '1,2', 'proxy.example.com', ''].filter((v) => v !== '').every(refused));
  const messages = ['0.0.0.0/1', '203.0.113.7/3', '203.0.113.99,0.0.0.0', '198.51.100.4/0'].map((v) => { try { parseTrustProxy(v); return ''; } catch (e) { return (e as Error).message; } });
  check('an error message never contains the rejected value', messages.every((m, i) => m !== '' && !m.includes(['0.0.0.0/1', '203.0.113.7', '203.0.113.99', '198.51.100.4'][i]!)), messages.join(' | '));
  check('startup stops (production AND development) for an over-broad range, before anything is served', await rejectsWith(buildApp({ env: { ...baseEnv, TRUST_PROXY: '0.0.0.0/1,128.0.0.0/1' } }), /TRUST_PROXY/) && await rejectsWith(buildApp({ env: { NODE_ENV: 'development', TRUST_PROXY: '::ffff:0:0/96' } }), /TRUST_PROXY/));
}

// ===========================================================================================================================================================
section('B. the startup posture');
{
  const none = describeTrustProxy(false, 'production');
  check('production with TRUST_PROXY unset warns that behind a proxy every client shares one allowance', none.mode === 'none' && /shares? ONE rate-limit allowance/.test(none.warning ?? '') && /docs\/rate-limiting-and-proxy-trust\.md/.test(none.warning ?? ''));
  check('an unset NODE_ENV counts as production (fail closed: the warning is shown)', describeTrustProxy(false, undefined).warning !== undefined);
  check('development and test do not warn (a developer machine is not a deployment)', describeTrustProxy(false, 'development').warning === undefined && describeTrustProxy(2, 'test').warning === undefined);
  const hops = describeTrustProxy(2, 'production');
  check('a hop count warns that every path must cross exactly that many hops and the API must not be reachable another way', hops.mode === 'hops' && /EVERY request path/.test(hops.warning ?? '') && /exactly 2/.test(hops.warning ?? ''));
  const listed = describeTrustProxy(['203.0.113.10', '10.0.0.0/8'], 'production');
  check('explicit proxy addresses need no warning and the summary never echoes an address', listed.mode === 'addresses' && listed.warning === undefined && !/203\.0\.113|10\.0\.0\.0/.test(listed.summary));
  check('no summary or warning contains a quote-able secret or address', [none, hops, listed].every((d) => !/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(d.summary + (d.warning ?? ''))));
}

// ===========================================================================================================================================================
section('C. spoofing the client address against the owner login');

let verifyCalls = 0;
const realLogin = platformOwnerService.login.bind(platformOwnerService);
(platformOwnerService as unknown as { login: unknown }).login = async (email: string, password: string) => {
  verifyCalls++;
  if (email === OWNER_EMAIL && password === OWNER_PASSWORD) {
    return { owner: { id: '22222222-2222-4222-8222-222222222222', email, name: 'Owner', lastLoginAt: null }, sessionToken: 'a'.repeat(64), expiresAt: new Date(Date.now() + 3_600_000) };
  }
  throw invalidOwnerCredentials();
};
const realLoginAdmin = adminService.loginAdmin.bind(adminService);
(adminService as unknown as { loginAdmin: unknown }).loginAdmin = async (data: { email: string; password: string }) => {
  if (data.email === 'admin@school.test' && data.password === SCHOOL_PASSWORD) return { admin: { id: 'a', schoolId: SCHOOL_ID, email: data.email, name: 'Admin' }, sessionToken: 'b'.repeat(64) };
  throw new AppError(401, 'Invalid credentials');
};

let mailN = 0;
const freshEmail = (): string => { mailN++; return `spoof-${mailN}@test.local`; };
let spoofN = 0;
/** A different claimed client address for every call, in EVERY header a browser or script can set. */
function spoofHeaders(): Record<string, string> {
  spoofN++;
  const ip = `192.0.2.${spoofN % 250 + 1}`;
  return {
    'x-forwarded-for': `${ip}, 192.0.2.${(spoofN * 7) % 250 + 1}`, 'x-real-ip': ip, forwarded: `for=${ip}`, 'cf-connecting-ip': ip, 'true-client-ip': ip,
    'x-vercel-forwarded-for': ip, 'x-client-ip': ip, 'x-original-forwarded-for': ip, 'fastly-client-ip': ip, 'x-cluster-client-ip': ip,
  };
}

interface Rig { app: Awaited<ReturnType<typeof buildApp>>; store: MemoryRateLimitStore }
async function rig(trustProxy: string | undefined): Promise<Rig> {
  const store = new MemoryRateLimitStore();
  setDefaultRateLimitStore(store);
  verifyCalls = 0;
  const env: Record<string, string | undefined> = { ...baseEnv };
  if (trustProxy !== undefined) env.TRUST_PROXY = trustProxy;
  return { app: await buildApp({ env }), store };
}
const ownerLogin = (r: Rig, peer: string, email: string, password: string, headers: Record<string, string> = {}) =>
  r.app.inject({ method: 'POST', url: '/api/platform/auth/login', remoteAddress: peer, headers: { origin: ADMIN_ORIGIN, ...headers }, payload: { email, password } });

/** 10 wrong guesses, each with different spoofed headers, then the correct password with yet another set. Returns the status codes and how many were verified. */
async function spoofCampaign(r: Rig, peer: string, headerSets: () => Record<string, string>): Promise<{ wrong: number[]; correct: number; verified: number }> {
  const wrong: number[] = [];
  for (let i = 0; i < 10; i++) wrong.push((await ownerLogin(r, peer, freshEmail(), WRONG, headerSets())).statusCode);
  const correct = (await ownerLogin(r, peer, OWNER_EMAIL, OWNER_PASSWORD, headerSets())).statusCode;
  return { wrong, correct, verified: verifyCalls };
}

try {
  const attacker = '203.0.113.50'; // a public address that is NOT a trusted proxy in any configuration below
  const peerCases: Array<[string, string | undefined]> = [
    ['TRUST_PROXY unset (trust nobody)', undefined],
    ['TRUST_PROXY=false', 'false'],
    ['TRUST_PROXY=10.0.0.1 (one proxy address)', '10.0.0.1'],
    ['TRUST_PROXY=10.0.0.0/8 (a range)', '10.0.0.0/8'],
    ['TRUST_PROXY=loopback (a keyword)', 'loopback'],
  ];
  for (const [label, value] of peerCases) {
    const r = await rig(value);
    const result = await spoofCampaign(r, attacker, spoofHeaders);
    check(`${label}: a client that is not a trusted proxy cannot choose its address: rotating every forwarding header, the 11th request (CORRECT password) is still refused 429`, result.wrong.every((c) => c === 401) && result.correct === 429 && result.verified === 10, JSON.stringify(result));
    const ip = r.store.countsByPrefix('owner-login-ip:');
    check(`${label}: all 11 requests used ONE address bucket (spoofed headers minted none)`, ip.length === 1, `${ip.length} buckets`);
    await r.app.close();
  }

  // a hop count never believes the headers other than X-Forwarded-For
  {
    const r = await rig('1');
    const onlyOtherHeaders = (): Record<string, string> => { const h = spoofHeaders(); delete h['x-forwarded-for']; return h; };
    const result = await spoofCampaign(r, attacker, onlyOtherHeaders);
    check('TRUST_PROXY=1: X-Real-IP, Forwarded, CF-Connecting-IP, True-Client-IP and friends are never believed (only X-Forwarded-For is read)', result.wrong.every((c) => c === 401) && result.correct === 429 && r.store.countsByPrefix('owner-login-ip:').length === 1, JSON.stringify(result));
    await r.app.close();
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------------
  section('D. behind a trusted proxy, and the documented limits');

  // a trusted proxy (10.0.0.1) in front: each real client has its own bucket; a client-supplied leftmost entry is never believed
  {
    const r = await rig('10.0.0.1');
    const proxy = '10.0.0.1';
    const realA = '198.51.100.1';
    const realB = '198.51.100.2';
    const viaProxy = (real: string, spoof: string) => ({ 'x-forwarded-for': `${spoof}, ${real}` });
    const wrong: number[] = [];
    for (let i = 0; i < 10; i++) wrong.push((await ownerLogin(r, proxy, freshEmail(), WRONG, viaProxy(realA, `192.0.2.${i + 1}`))).statusCode);
    const blockedA = await ownerLogin(r, proxy, OWNER_EMAIL, OWNER_PASSWORD, viaProxy(realA, '192.0.2.250'));
    check('behind a trusted proxy a client cannot mint fresh buckets by writing its own X-Forwarded-For entries (the proxy appends the real address on the right)', wrong.every((c) => c === 401) && blockedA.statusCode === 429 && verifyCalls === 10);
    const okB = await ownerLogin(r, proxy, OWNER_EMAIL, OWNER_PASSWORD, viaProxy(realB, '192.0.2.77'));
    check('...and a DIFFERENT client behind the same proxy is not affected by that block (per-client buckets)', okB.statusCode === 200);
    const schoolA = await r.app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: proxy, headers: viaProxy(realA, '192.0.2.9'), payload: { schoolId: SCHOOL_ID, email: 'admin@school.test', password: SCHOOL_PASSWORD } });
    check('...and the blocked client can still use the SCHOOL login: owner and school limits are independent behind a proxy too', schoolA.statusCode === 200);
    // direct school traffic (no proxy) is a different path: its own address, its own counters
    const directSchool = await r.app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: '203.0.113.60', payload: { schoolId: SCHOOL_ID, email: 'admin@school.test', password: SCHOOL_PASSWORD } });
    check('direct school traffic is keyed on its own socket address, independent of the proxied owner traffic', directSchool.statusCode === 200);
    await r.app.close();
  }

  // KNOWN LIMITATION, stated as a tested fact so nobody assumes otherwise: a hop count trusts "the socket peer is a proxy". A client that can reach the API
  // WITHOUT crossing the proxy is that peer, so it can write the header itself. Explicit proxy addresses do not have this weakness (cases above).
  {
    const r = await rig('1');
    const rotating = (): Record<string, string> => ({ 'x-forwarded-for': `192.0.2.${++spoofN % 250 + 1}` });
    const result = await spoofCampaign(r, attacker, rotating);
    check('KNOWN LIMITATION (documented): with a HOP COUNT, a client that reaches the API directly (bypassing the proxy) CAN choose its address and is never limited. Hop counts are safe only if the API is unreachable except through the proxy', result.wrong.every((c) => c === 401) && result.correct === 200 && result.verified === 11 && r.store.countsByPrefix('owner-login-ip:').length === 11, JSON.stringify(result));
    await r.app.close();
  }

  // FAIL-SAFE DEGRADATION: behind a proxy WITHOUT TRUST_PROXY every client is the proxy. That can block the owner (for at most one 15-minute window) but it can
  // never let anyone past a block.
  {
    const r = await rig(undefined);
    const portal = '10.9.9.9';
    const wrong: number[] = [];
    for (let i = 0; i < 10; i++) wrong.push((await ownerLogin(r, portal, freshEmail(), WRONG, { 'x-forwarded-for': `203.0.113.${i + 1}` })).statusCode);
    const owner = await ownerLogin(r, portal, OWNER_EMAIL, OWNER_PASSWORD, { 'x-forwarded-for': '198.51.100.99' });
    check('KNOWN LIMITATION (documented): without TRUST_PROXY behind a proxy, ten failures from ANY clients use up the one shared allowance and the owner is refused (429): it fails SAFE (blocks, never bypasses)', wrong.every((c) => c === 401) && owner.statusCode === 429 && r.store.countsByPrefix('owner-login-ip:').length === 1);
    r.store.advance(15 * 60_000 + 1_000);
    check('...and it is temporary: after the fixed window the owner signs in again', (await ownerLogin(r, portal, OWNER_EMAIL, OWNER_PASSWORD, { 'x-forwarded-for': '198.51.100.99' })).statusCode === 200);
    await r.app.close();
  }
} finally {
  (platformOwnerService as unknown as { login: unknown }).login = realLogin;
  (adminService as unknown as { loginAdmin: unknown }).loginAdmin = realLoginAdmin;
  setDefaultRateLimitStore(undefined);
}

console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
