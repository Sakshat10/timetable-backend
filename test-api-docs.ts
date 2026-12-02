// B-7: the API documentation (/docs UI, /docs/json, its static assets) is served only in development and test, or with ENABLE_API_DOCS=true.
// In-memory app, no database queries. Run through e2e.sh exec:
//   bash e2e/dashboard/e2e.sh exec npx tsx test-api-docs.ts
import { buildApp } from './src/app.js';
import { apiDocsEnabled } from './src/config/swagger.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const PATHS = ['/docs', '/docs/', '/docs/json', '/docs/yaml', '/docs/static/swagger-ui.css', '/docs/static/swagger-ui-bundle.js', '/docs/static/index.html'];

async function probe(settings: Record<string, string | undefined>): Promise<{ statuses: Record<string, number>; health: number; spec: boolean }> {
  const app = await buildApp({ env: { COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', ...settings } });
  try {
    const statuses: Record<string, number> = {};
    for (const url of PATHS) statuses[url] = (await app.inject({ method: 'GET', url })).statusCode;
    const health = (await app.inject({ method: 'GET', url: '/health' })).statusCode;
    const spec = Object.keys((app.swagger() as { paths?: object }).paths ?? {}).length > 10;
    return { statuses, health, spec };
  } finally {
    await app.close();
  }
}
/** "Served": every path answers below 400 (the UI's static index.html redirects with 302). */
const allOk = (s: Record<string, number>): boolean => Object.values(s).every((c) => c >= 200 && c < 400) && s['/docs/json'] === 200 && s['/docs'] === 200;
const allNotFound = (s: Record<string, number>): boolean => Object.values(s).every((c) => c === 404);

async function main(): Promise<void> {
  console.log('\n── the decision (pure) ──');
  check('development and test: on by default', apiDocsEnabled({ NODE_ENV: 'development' }) && apiDocsEnabled({ NODE_ENV: 'test' }));
  check('production, staging, an unset or empty NODE_ENV: OFF by default', ['production', 'staging', 'prod', '', undefined].every((n) => !apiDocsEnabled({ NODE_ENV: n })));
  check('ENABLE_API_DOCS=true/1/yes (any case, padded) turns it on anywhere', ['true', '1', 'yes', 'TRUE', ' Yes '].every((v) => apiDocsEnabled({ NODE_ENV: 'production', ENABLE_API_DOCS: v })));
  check('ENABLE_API_DOCS=false/0/no turns it off even in development', ['false', '0', 'no', 'FALSE'].every((v) => !apiDocsEnabled({ NODE_ENV: 'development', ENABLE_API_DOCS: v })));
  check('an unrecognised ENABLE_API_DOCS value is a startup error', (() => { try { apiDocsEnabled({ ENABLE_API_DOCS: 'maybe' }); return false; } catch (e) { return /ENABLE_API_DOCS/.test((e as Error).message); } })());

  console.log('\n── the real app ──');
  const prod = await probe({ NODE_ENV: 'production' });
  check('production (default): /docs, /docs/, /docs/json, /docs/yaml and the static assets are all 404', allNotFound(prod.statuses), JSON.stringify(prod.statuses));
  const unset = await probe({});
  check('an UNSET NODE_ENV is treated as production: docs are 404', allNotFound(unset.statuses), JSON.stringify(unset.statuses));
  const staging = await probe({ NODE_ENV: 'staging' });
  check('staging: docs are 404', allNotFound(staging.statuses), JSON.stringify(staging.statuses));
  check('/health still works with docs off, and the in-memory OpenAPI spec is still generated (used by tests)', prod.health === 200 && prod.spec);
  const dev = await probe({ NODE_ENV: 'development' });
  check('development: docs are served (/docs and /docs/json are 200, every path below 400)', allOk(dev.statuses), JSON.stringify(dev.statuses));
  const tst = await probe({ NODE_ENV: 'test' });
  check('test: docs are served', allOk(tst.statuses), JSON.stringify(tst.statuses));
  const optIn = await probe({ NODE_ENV: 'production', ENABLE_API_DOCS: 'true' });
  check('production with ENABLE_API_DOCS=true: docs are served', allOk(optIn.statuses), JSON.stringify(optIn.statuses));
  const optOut = await probe({ NODE_ENV: 'development', ENABLE_API_DOCS: 'false' });
  check('development with ENABLE_API_DOCS=false: docs are 404', allNotFound(optOut.statuses), JSON.stringify(optOut.statuses));
  const bad = await buildApp({ env: { NODE_ENV: 'development', ENABLE_API_DOCS: 'maybe' } }).then(() => false, (e: Error) => /ENABLE_API_DOCS/.test(e.message));
  check('an invalid ENABLE_API_DOCS stops buildApp()', bad);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
