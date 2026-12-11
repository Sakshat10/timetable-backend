// CORS and production configuration: exactly one credentialed origin, no wildcard, malformed values stop the server at startup, other origins get no CORS headers.
// Run: E2E_NODE_ENV=production bash e2e/dashboard/e2e.sh exec npx tsx test-cors-config.ts   (no queries are made)
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import './test-fixtures/test-security-env.js';
import { buildApp } from './src/app.js';
import { resolveCorsOrigin } from './src/config/security.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const throws = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };

async function main(): Promise<void> {
  const prod = { NODE_ENV: 'production' } as Record<string, string | undefined>;
  check('a plain https origin is accepted and normalised (trailing slash dropped)', resolveCorsOrigin({ ...prod, FRONTEND_URL: 'https://app.example.com/' }).origin === 'https://app.example.com');
  check('a port is kept', resolveCorsOrigin({ ...prod, FRONTEND_URL: 'http://localhost:5173' }).origin === 'http://localhost:5173');
  for (const bad of ['*', 'https://*.example.com', 'ftp://x.example.com', 'not a url', 'https://app.example.com/path', 'https://app.example.com?x=1', 'https://user:pw@app.example.com', 'null']) {
    const message = throws(() => resolveCorsOrigin({ ...prod, FRONTEND_URL: bad }));
    check(`FRONTEND_URL=${JSON.stringify(bad)} stops startup, and the message does not echo the value`, message !== null && !message.includes(bad), String(message));
  }
  check('unset in production: the development default plus a WARNING', (() => { const r = resolveCorsOrigin(prod); return r.origin === 'http://localhost:3000' && !!r.warning; })());
  check('unset in development: the default, no warning', (() => { const r = resolveCorsOrigin({ NODE_ENV: 'development' }); return r.origin === 'http://localhost:3000' && !r.warning; })());

  const app = await buildApp({ env: { ...process.env, NODE_ENV: 'production', FRONTEND_URL: 'https://app.example.com', LOG_LEVEL: 'silent' } });
  await app.ready();
  const good = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://app.example.com' } });
  check('the configured origin gets Access-Control-Allow-Origin and credentials', good.headers['access-control-allow-origin'] === 'https://app.example.com' && good.headers['access-control-allow-credentials'] === 'true', JSON.stringify(good.headers));
  const evil = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://evil.example.net' } });
  // the plugin answers a single configured origin with that fixed value: a browser on any other origin sees a mismatch and blocks the response
  const acao = (h: Record<string, unknown>, origin: string): boolean => h['access-control-allow-origin'] !== origin && h['access-control-allow-origin'] !== '*';
  check('another origin is never granted: the allow-origin header is neither that origin nor "*"', acao(evil.headers, 'https://evil.example.net'), String(evil.headers['access-control-allow-origin']));
  const pre = await app.inject({ method: 'OPTIONS', url: '/api/admin/login', headers: { origin: 'https://evil.example.net', 'access-control-request-method': 'POST' } });
  check('a preflight from another origin is not granted (allow-origin is not that origin)', acao(pre.headers, 'https://evil.example.net'));
  const sub = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://app.example.com.evil.net' } });
  check('a look-alike origin (suffix attack) is not granted', acao(sub.headers, 'https://app.example.com.evil.net'));
  const nul = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'null' } });
  check('the "null" origin is not granted', acao(nul.headers, 'null'));
  await app.close();
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
