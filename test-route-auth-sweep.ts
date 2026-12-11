// Every registered route is called WITHOUT a session (and with a malformed and an unknown session cookie): each must answer 401 and touch nothing,
// except the explicit allowlist of public routes. A new route that forgets authentication fails this test.
// Run: bash e2e/dashboard/e2e.sh exec npx tsx test-route-auth-sweep.ts
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run (the auth hook READS the sessions table)
import { buildApp } from './src/app.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };

const PUBLIC = new Set(['POST /api/admin/logout', 'GET /health', 'GET /health/ready', 'POST /api/admin/register', 'POST /api/admin/login', 'POST /api/schools', 'POST /api/platform/auth/login']);
const UUID = '00000000-0000-4000-8000-000000000001';

function routesOf(tree: string): Array<{ method: string; url: string }> {
  const out: Array<{ method: string; url: string }> = [];
  const stack: string[] = [];
  for (const line of tree.split('\n')) {
    const m = /^((?:│   |    )*)(?:├── |└── )(.+) \(([A-Z, ]+)\)$/.exec(line);
    if (!m) continue;
    const depth = m[1]!.length / 4;
    stack.length = depth;
    const seg = m[2]!.split('|')[0]!;
    stack[depth] = seg;
    const url = stack.join('').replace(/\/+/g, '/').replace(/:[A-Za-z]+/g, UUID);
    for (const method of m[3]!.split(', ')) if (method !== 'HEAD' && method !== 'OPTIONS') out.push({ method, url });
  }
  return out;
}

const app = await buildApp({ env: { ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' } });
await app.ready();
const routes = routesOf(app.printRoutes({ commonPrefix: false }));
check(`the route table was read (${routes.length} method+path pairs)`, routes.length > 80, String(routes.length));
const problems: string[] = [];
for (const r of routes) {
  if (r.url.startsWith('/documentation')) continue;
  const key = `${r.method} ${r.url.replace(UUID, ':id')}`;
  if (PUBLIC.has(`${r.method} ${r.url}`)) continue;
  for (const cookie of [undefined, 'session_token=not-a-real-token', `session_token=${'a'.repeat(64)}`]) {
    const res = await app.inject({
      method: r.method as 'GET', url: r.url, remoteAddress: '203.0.113.9',
      // owner routes: the Origin check runs before authentication, so send the allowed development origin and the OWNER cookie name (the school name proves nothing there)
      headers: { ...(r.url.startsWith('/api/platform/') ? { origin: 'http://localhost:3001' } : {}), ...(cookie ? { cookie: r.url.startsWith('/api/platform/') ? cookie.replace('session_token=', 'owner_session=') : cookie } : {}) },
      ...(['POST', 'PUT', 'PATCH'].includes(r.method) ? { payload: {} as never } : {}),
    });
    if (res.statusCode !== 401) problems.push(`${key} [${cookie ? 'bad cookie' : 'no cookie'}] -> ${res.statusCode}`);
    else if (/prisma|stack|node_modules|at .*\(/i.test(res.body)) problems.push(`${key} leaks detail`);
  }
}
check('every non-public route answers 401 without a valid session (and never leaks detail)', problems.length === 0, [...new Set(problems.map((p) => p.replace(/ \[.*\]/, '')))].slice(0, 60).join(' | '));
const head = await app.inject({ method: 'HEAD', url: '/health' });
check('HEAD /health stays public', head.statusCode === 200, String(head.statusCode));
const authed = await app.inject({ method: 'GET', url: '/api/admin/me', remoteAddress: '203.0.113.9' });
const h = authed.headers;
check('security headers are present on API responses (nosniff, DENY framing, no referrer, no-store)', h['x-content-type-options'] === 'nosniff' && h['x-frame-options'] === 'DENY' && h['referrer-policy'] === 'no-referrer' && h['cache-control'] === 'no-store', JSON.stringify(h));
const err404 = await app.inject({ method: 'GET', url: '/nope' });
check('an unknown path is 404 with no stack or internal detail', err404.statusCode === 404 && !/stack|node_modules|prisma/i.test(err404.body), err404.body);
const big = await app.inject({ method: 'POST', url: '/api/admin/login', remoteAddress: '203.0.113.10', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ schoolId: 'x', email: 'a@b.c', password: 'x'.repeat(2_000_000) }) });
check('a body over the 1 MB limit is refused with 413 before any work', big.statusCode === 413, String(big.statusCode));
await app.close();
console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
