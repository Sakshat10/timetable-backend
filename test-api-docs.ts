// B-7: the API documentation (/documentation UI, /documentation/json, its static assets) is served only in development and test, or with ENABLE_API_DOCS=true.
// In-memory app, no database queries. Run through e2e.sh exec:
//   bash e2e/dashboard/e2e.sh exec npx tsx test-api-docs.ts
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import { buildApp } from './src/app.js';
import { apiDocsEnabled } from './src/config/swagger.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';
const PATHS = ['/documentation', '/documentation/', '/documentation/json', '/documentation/yaml', '/documentation/static/swagger-ui.css', '/documentation/static/swagger-ui-bundle.js', '/documentation/static/index.html'];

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
const allOk = (s: Record<string, number>): boolean => Object.values(s).every((c) => c >= 200 && c < 400) && s['/documentation/json'] === 200 && s['/documentation'] === 200;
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
  check('production (default): /documentation, /documentation/, /documentation/json, /documentation/yaml and the static assets are all 404', allNotFound(prod.statuses), JSON.stringify(prod.statuses));
  const unset = await probe({});
  check('an UNSET NODE_ENV is treated as production: docs are 404', allNotFound(unset.statuses), JSON.stringify(unset.statuses));
  const staging = await probe({ NODE_ENV: 'staging' });
  check('staging: docs are 404', allNotFound(staging.statuses), JSON.stringify(staging.statuses));
  check('/health still works with docs off, and the in-memory OpenAPI spec is still generated (used by tests)', prod.health === 200 && prod.spec);
  const dev = await probe({ NODE_ENV: 'development' });
  check('development: docs are served (/documentation and /documentation/json are 200, every path below 400)', allOk(dev.statuses), JSON.stringify(dev.statuses));
  const tst = await probe({ NODE_ENV: 'test' });
  check('test: docs are served', allOk(tst.statuses), JSON.stringify(tst.statuses));
  const optIn = await probe({ NODE_ENV: 'production', ENABLE_API_DOCS: 'true' });
  check('production with ENABLE_API_DOCS=true: docs are served', allOk(optIn.statuses), JSON.stringify(optIn.statuses));
  const optOut = await probe({ NODE_ENV: 'development', ENABLE_API_DOCS: 'false' });
  check('development with ENABLE_API_DOCS=false: docs are 404', allNotFound(optOut.statuses), JSON.stringify(optOut.statuses));
  const bad = await buildApp({ env: { NODE_ENV: 'development', ENABLE_API_DOCS: 'maybe' } }).then(() => false, (e: Error) => /ENABLE_API_DOCS/.test(e.message));
  check('an invalid ENABLE_API_DOCS stops buildApp()', bad);

  console.log('\n── production with ENABLE_API_DOCS=true: the served documentation ──');
  const prodApp = await buildApp({ env: { COOKIE_SECRET: STRONG, LOG_LEVEL: 'silent', NODE_ENV: 'production', ENABLE_API_DOCS: 'true' } });
  try {
    const ui = await prodApp.inject({ method: 'GET', url: '/documentation/static/index.html' });
    const uiFollow = ui.statusCode >= 300 && ui.statusCode < 400 ? await prodApp.inject({ method: 'GET', url: String(ui.headers.location).replace(/^\.\//, '/documentation/') }) : ui;
    check('/documentation serves the Swagger UI page (HTML)', uiFollow.statusCode === 200 && /swagger-ui/i.test(uiFollow.body) && /text\/html/.test(String(uiFollow.headers['content-type'])), `${ui.statusCode} -> ${uiFollow.statusCode} ${ui.headers.location}`);
    const rootRes = await prodApp.inject({ method: 'GET', url: '/documentation' });
    check('/documentation itself answers (UI or redirect to it), without a session', rootRes.statusCode === 200 || (rootRes.statusCode >= 300 && rootRes.statusCode < 400));
    const jsonRes = await prodApp.inject({ method: 'GET', url: '/documentation/json' });
    const spec = jsonRes.json() as { openapi?: string; info?: { title?: string }; paths?: Record<string, Record<string, { security?: unknown[]; tags?: string[]; responses?: object }>>; components?: { securitySchemes?: Record<string, { type?: string; in?: string; name?: string }> }; servers?: { url: string }[] };
    check('/documentation/json is a valid OpenAPI 3 document', jsonRes.statusCode === 200 && /^3\./.test(spec.openapi ?? '') && !!spec.info?.title && Object.keys(spec.paths ?? {}).length > 60 && Object.values(spec.paths ?? {}).every((o) => Object.values(o).every((op) => !!op.responses)), `${jsonRes.statusCode} ${spec.openapi}`);
    const paths = spec.paths ?? {};
    const IMPORTANT: [string, string][] = [
      ['post', '/api/admin/login'], ['post', '/api/admin/register'], ['post', '/api/schools'], ['get', '/api/academic-years'], ['get', '/api/teachers'], ['get', '/api/subjects'],
      ['get', '/api/grades'], ['post', '/api/streams'], ['get', '/api/grades/{gradeId}/streams'], ['post', '/api/sections'], ['get', '/api/grades/{gradeId}/sections'], ['get', '/api/teacher-subjects/{teacherSubjectId}/grades'], ['get', '/api/teacher-subjects/{teacherSubjectId}/streams'],
      ['get', '/api/teacher-subjects/{teacherSubjectId}/eligibility'], ['get', '/api/teachers/{teacherId}/workload'], ['patch', '/api/teachers/{teacherId}/workload'], ['get', '/api/teacher-workloads'],
      ['post', '/api/teachers/bulk'], ['post', '/api/subjects/bulk'], ['post', '/api/grades/bulk'],
      ['get', '/api/timetable-feasibility'], ['post', '/api/timetable-generations'], ['get', '/api/timetable-versions/{id}'], ['post', '/api/timetable-versions/{id}/publish'],
      ['get', '/api/schedule-configs'], ['get', '/api/subject-requirements'], ['get', '/api/section-subject-teachers'], ['get', '/health'], ['get', '/health/ready'], ['post', '/api/platform/auth/change-password'], ['post', '/api/platform/auth/login'], ['post', '/api/platform/auth/logout'], ['get', '/api/platform/auth/me'], ['post', '/api/platform/schools'], ['get', '/api/platform/schools'], ['get', '/api/platform/schools/{id}'], ['post', '/api/admin/change-password'], ['patch', '/api/platform/schools/{id}/suspend'], ['patch', '/api/platform/schools/{id}/reactivate'], ['get', '/api/platform/schools/{id}/subscription'], ['post', '/api/platform/schools/{id}/subscription'], ['patch', '/api/platform/schools/{id}/subscription'], ['post', '/api/platform/schools/{id}/subscription/extend'], ['get', '/api/platform/schools/{id}/admins'], ['post', '/api/platform/schools/{id}/admins/{adminId}/reset-password'], ['get', '/api/platform/analytics'], ['get', '/api/platform/audit-events'], ['get', '/api/platform/health'],
    ];
    const missing = IMPORTANT.filter(([m, u]) => !paths[u]?.[m]).map(([m, u]) => `${m} ${u}`);
    check(`the important routes are documented (${IMPORTANT.length} checked)`, missing.length === 0, missing.join(', '));
    const tagNames = new Set(Object.values(paths).flatMap((o) => Object.values(o).flatMap((op) => op.tags ?? [])));
    const WANT_TAGS = ['Admin', 'School', 'Academic Year', 'Teacher', 'Teacher Subject Grade', 'Teacher Subject Stream', 'Teacher Workload', 'Grade', 'Stream', 'Section', 'Subject', 'Curriculum', 'Timetable Feasibility', 'Timetable Generation', 'Timetable Version', 'Substitution', 'Platform Auth', 'Platform Schools', 'Platform Subscriptions', 'Platform School Admins', 'Platform Analytics', 'Platform Audit', 'Platform Health'];
    check('every feature area has documented operations (by tag)', WANT_TAGS.every((t) => tagNames.has(t)), WANT_TAGS.filter((t) => !tagNames.has(t)).join(', '));
    const sch = spec.components?.securitySchemes?.cookieAuth;
    check('the authentication scheme is the real one: the session_token cookie', sch?.type === 'apiKey' && sch.in === 'cookie' && sch.name === 'session_token', JSON.stringify(sch));
    const secured = Object.entries(paths).flatMap(([u, o]) => Object.entries(o).filter(([, op]) => Array.isArray(op.security) && op.security.length > 0).map(([m]) => `${m} ${u}`));
    const PUBLIC_OPS = new Set(['get /health', 'get /health/ready', 'post /api/admin/register', 'post /api/admin/login', 'post /api/admin/logout', 'post /api/schools', 'post /api/platform/auth/login']);
    const allOps = Object.entries(paths).flatMap(([u, o]) => Object.keys(o).map((m) => `${m} ${u}`));
    const unsecured = allOps.filter((op) => !PUBLIC_OPS.has(op) && !secured.includes(op));
    check('EVERY operation except the public ones declares the cookieAuth requirement (so Swagger UI shows the lock)', secured.length > 100 && unsecured.length === 0, unsecured.slice(0, 5).join(', '));
    check('the server URL is relative, so "Try it out" is same-origin with the session cookie', spec.servers?.[0]?.url === '/');
    const secretish = [STRONG, process.env.DATABASE_URL, process.env.COOKIE_SECRET].filter((v): v is string => !!v && v.length > 8);
    const uiPage = uiFollow.body + jsonRes.body;
    check('neither the spec nor the UI page contains the cookie secret, DATABASE_URL, or env variable names of secrets', secretish.every((v) => !uiPage.includes(v)) && !/postgres(ql)?:\/\//.test(uiPage) && !/COOKIE_SECRET/.test(uiPage));
    const oldDocs = await Promise.all(['/docs', '/docs/json'].map(async (url) => (await prodApp.inject({ method: 'GET', url })).statusCode));
    check('the old /docs paths are gone (404)', oldDocs.every((c) => c === 404), oldDocs.join(','));
    const unauth = await prodApp.inject({ method: 'GET', url: '/api/teachers' });
    check('serving the docs does not open the API: an API route without a session is still 401', unauth.statusCode === 401, `${unauth.statusCode}`);
    const hdr = await prodApp.inject({ method: 'GET', url: '/health' });
    check('hardening headers still apply (nosniff, no framing)', hdr.headers['x-content-type-options'] === 'nosniff' && hdr.headers['x-frame-options'] === 'DENY');
  } finally {
    await prodApp.close();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
