// Phase 5D: deployment configuration. NO DATABASE: pure functions, the text of .env.example, and one child server that must refuse to start on a bad DATABASE_URL before it
// connects to anything (DATABASE_URL always points at a closed loopback port or is deliberately malformed; dotenv is off).
//   npx tsx test-deployment-config.ts          (safe anywhere; it never connects to a database)
//
//   A  resolveDeploymentPosture: DATABASE_URL errors (never echoing the value, a password canary included), NODE_ENV / https / TRUST_PROXY / ssl warnings, silence in development
//   B  .env.example: no contradiction about the public registration default, production closed, NODE_ENV=production required, TRUST_PROXY not a guessed hop count,
//      pooled vs direct URLs explained, no real credentials
//   C  the real server entry point refuses a missing or malformed DATABASE_URL (exit 1, nothing listening, the value never printed)
process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:9/never_connect';
process.env.DOTENV_CONFIG_PATH = '/nonexistent/deployment-config-test-no-dotenv';
process.env.NODE_ENV = 'production';

import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const { resolveDeploymentPosture, resolvePublicSchoolRegistration, parseTrustProxy } = await import('./src/config/security.js');

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);
const throws = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return e instanceof Error ? e.message : 'non-error'; } };

const CANARY = 'Canary-Pw-7f3a9c21b8d0-Zq7';
const prod = { NODE_ENV: 'production' };
const GOOD_DB = 'postgresql://app:secret@db.internal.example:5432/app?sslmode=require';

section('A. resolveDeploymentPosture');
{
  check('a missing DATABASE_URL is an error when the server needs one', throws(() => resolveDeploymentPosture(prod, { requireDatabaseUrl: true })) === 'DATABASE_URL is not set');
  check('a blank DATABASE_URL is an error too', throws(() => resolveDeploymentPosture({ ...prod, DATABASE_URL: '   ' }, { requireDatabaseUrl: true })) === 'DATABASE_URL is not set');
  const bad = ['not a url', `mysql://app:${CANARY}@host/db`, `http://app:${CANARY}@host/db`, `postgresql://app:${CANARY}@/db`, `//app:${CANARY}@host/db`, `app:${CANARY}@host/db`];
  const messages = bad.map((v) => throws(() => resolveDeploymentPosture({ ...prod, DATABASE_URL: v }, { requireDatabaseUrl: true })));
  check('a value that is not a PostgreSQL connection URL is an error (garbage, another scheme, no host)', messages.every((m) => m !== null && /PostgreSQL connection URL/.test(m)), JSON.stringify(messages));
  check('...and the error NEVER contains the rejected value or the password inside it', messages.every((m) => m !== null && !m.includes(CANARY) && !m.includes('mysql') && !m.includes('host/db')), JSON.stringify(messages));
  check('postgresql:// and postgres:// are both accepted', throws(() => resolveDeploymentPosture({ ...prod, DATABASE_URL: GOOD_DB }, { requireDatabaseUrl: true })) === null && throws(() => resolveDeploymentPosture({ ...prod, DATABASE_URL: GOOD_DB.replace('postgresql', 'postgres') }, { requireDatabaseUrl: true })) === null);
  check('without requireDatabaseUrl (building the app in a test) a missing DATABASE_URL is not an error', throws(() => resolveDeploymentPosture(prod)) === null);

  const base = { NODE_ENV: 'production', DATABASE_URL: GOOD_DB, FRONTEND_URL: 'https://app.example.com', PLATFORM_ADMIN_URL: 'https://admin.example.com', TRUST_PROXY: '203.0.113.10' };
  check('a clean production configuration has NO warnings', resolveDeploymentPosture(base, { requireDatabaseUrl: true }).warnings.length === 0, JSON.stringify(resolveDeploymentPosture(base).warnings));
  const unsetEnv = resolveDeploymentPosture({ ...base, NODE_ENV: undefined }).warnings;
  check('an UNSET NODE_ENV warns that production must set NODE_ENV=production explicitly', unsetEnv.length === 1 && /NODE_ENV is not set/.test(unsetEnv[0]!) && /NODE_ENV=production/.test(unsetEnv[0]!), JSON.stringify(unsetEnv));
  const typoEnv = resolveDeploymentPosture({ ...base, NODE_ENV: 'prod' }).warnings;
  check('an unrecognised NODE_ENV ("prod") warns, and says it is treated as production', typoEnv.length === 1 && /unrecognised/.test(typoEnv[0]!) && /PRODUCTION/.test(typoEnv[0]!), JSON.stringify(typoEnv));
  check('staging is recognised (no NODE_ENV warning)', resolveDeploymentPosture({ ...base, NODE_ENV: 'staging' }).warnings.length === 0);
  const http = resolveDeploymentPosture({ ...base, FRONTEND_URL: 'http://app.example.com', PLATFORM_ADMIN_URL: 'http://admin.example.com' }).warnings;
  check('plain-http FRONTEND_URL and PLATFORM_ADMIN_URL each warn (Secure cookies are not stored over http), naming the variable but not the value', http.length === 2 && http.some((w) => w.startsWith('FRONTEND_URL')) && http.some((w) => w.startsWith('PLATFORM_ADMIN_URL')) && http.every((w) => !w.includes('example.com')), JSON.stringify(http));
  const noProxy = resolveDeploymentPosture({ ...base, TRUST_PROXY: undefined }).warnings;
  check('an unset TRUST_PROXY in production warns that every client shares one bucket behind a proxy, and points at the verification procedure', noProxy.length === 1 && /one rate-limit bucket/.test(noProxy[0]!) && /rate-limiting-and-proxy-trust\.md/.test(noProxy[0]!), JSON.stringify(noProxy));
  const noSsl = resolveDeploymentPosture({ ...base, DATABASE_URL: `postgresql://app:${CANARY}@db.internal.example:5432/app` }).warnings;
  check('a non-local DATABASE_URL without an ssl setting warns, and the warning never contains the URL or its password', noSsl.length === 1 && /ssl/.test(noSsl[0]!) && !noSsl[0]!.includes(CANARY) && !noSsl[0]!.includes('db.internal'), JSON.stringify(noSsl));
  check('a local database without ssl is fine (no warning)', resolveDeploymentPosture({ ...base, DATABASE_URL: 'postgresql://app@localhost:5432/app' }).warnings.length === 0 && resolveDeploymentPosture({ ...base, DATABASE_URL: 'postgresql://app@127.0.0.1:5432/app' }).warnings.length === 0);
  check('ssl=true counts as an ssl setting', resolveDeploymentPosture({ ...base, DATABASE_URL: 'postgresql://app@db.internal.example/app?ssl=true' }).warnings.length === 0);
  check('development and test: no warnings about https, TRUST_PROXY or ssl (convenient defaults)', ['development', 'test'].every((n) => resolveDeploymentPosture({ NODE_ENV: n, FRONTEND_URL: 'http://localhost:3000', DATABASE_URL: 'postgresql://app@db.example/app' }).warnings.length === 0));

  // the production defaults stay CLOSED
  const registration = resolvePublicSchoolRegistration({ NODE_ENV: 'production' });
  check('PRODUCTION DEFAULTS STAY CLOSED: public registration unset in production / staging / NODE_ENV unset is disabled; in development and test it is enabled', registration.enabled === false && resolvePublicSchoolRegistration({ NODE_ENV: 'staging' }).enabled === false && resolvePublicSchoolRegistration({}).enabled === false && resolvePublicSchoolRegistration({ NODE_ENV: 'development' }).enabled === true && resolvePublicSchoolRegistration({ NODE_ENV: 'test' }).enabled === true);
  check('...and in production it opens only with an explicit value, with a warning', resolvePublicSchoolRegistration({ NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: 'enabled' }).enabled === true && /explicitly enabled/.test(resolvePublicSchoolRegistration({ NODE_ENV: 'production', PUBLIC_SCHOOL_REGISTRATION: 'enabled' }).warning ?? ''));
}

section('B. .env.example');
{
  const text = readFileSync('.env.example', 'utf8');
  const lines = text.split('\n');
  const active = lines.filter((l) => /^[A-Z_]+=/.test(l));
  const activeValue = (name: string): string | undefined => active.find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1);

  // registration: the contradiction (one line said "enabled (default)", another said unset is disabled outside development) is gone
  const registrationLines = lines.filter((l) => /PUBLIC_SCHOOL_REGISTRATION|enabled\s+served|disabled\s+never|UNSET\s+development|production, staging, or NODE_ENV unset/.test(l)).join('\n');
  check('the public registration default is stated ONCE and consistently: unset is enabled in development and test only, disabled in production', /UNSET\s+development and test: ENABLED/.test(text) && /production, staging, or NODE_ENV unset: DISABLED/.test(text) && !/`enabled` \(default\)/.test(text) && !/enabled \(default\)/i.test(registrationLines));
  check('...production stays closed: the guidance is to leave it unset or disabled, and an explicit "enabled" is called out as the exception', /Production default stays CLOSED/.test(text) && /needs the explicit value/.test(text));
  check('PUBLIC_SCHOOL_REGISTRATION is not active in the template (nothing opens it by copying the file)', activeValue('PUBLIC_SCHOOL_REGISTRATION') === undefined);

  // NODE_ENV
  check('NODE_ENV: development behaviour is documented accurately, and production REQUIRES exactly NODE_ENV=production', /development \/ test\s+convenient defaults/.test(text) && /REQUIRED to be set to exactly "production"/.test(text) && /NEVER copy this file's NODE_ENV=development into production/.test(text) && activeValue('NODE_ENV') === 'development');
  check('an unset or unrecognised NODE_ENV is documented as treated as production (fail closed)', /UNSET or unrecognised NODE_ENV is treated as production/.test(text));

  // TRUST_PROXY: no guessed hop count
  check('TRUST_PROXY is NOT active in the template (it is not defaulted to a guess)', activeValue('TRUST_PROXY') === undefined && lines.some((l) => /^# TRUST_PROXY=\s*$/.test(l)));
  check('TRUST_PROXY guidance tells the operator not to guess, to verify the network path first, and where the procedure is', /DO NOT GUESS A VALUE/.test(text) && /verified/.test(text) && /docs\/rate-limiting-and-proxy-trust\.md, section 4/.test(text));
  check('...no example sets a hop count (no "TRUST_PROXY=<digits>" anywhere, commented or not)', !lines.some((l) => /TRUST_PROXY\s*=\s*\d/.test(l)));
  check('...it explains the three modes: unset/false is safe but blunt, addresses are preferred, a hop count is only right if every path crosses exactly that many hops', /safe but blunt|SAFE but blunt/i.test(text) && /Preferred/.test(text) && /EVERY request path/.test(text) && /NEVER|"true", "\*"/.test(text));

  // pooled vs direct
  check('the pooled application URL and the direct migration URL are distinguished, and the migration command is shown with the URL set for that one command only', /POOLED URL/.test(text) && /DIRECT \(non-pooled\) URL/.test(text) && /DATABASE_URL='<the DIRECT url>' npx prisma migrate deploy/.test(text) && /never leave it in the application's environment/.test(text));

  // no real credentials
  check('DATABASE_URL in the template is a placeholder (user:password@host)', /^postgresql:\/\/user:password@host:port\/database/.test(activeValue('DATABASE_URL') ?? ''));
  check('COOKIE_SECRET is empty in the template, and no variable holds a long random-looking value', activeValue('COOKIE_SECRET') === '' && active.every((l) => { const v = l.slice(l.indexOf('=') + 1); return !/^[A-Za-z0-9+/=_-]{32,}$/.test(v); }));
  check('every http(s) example uses the reserved example.com domain or localhost (no real host)', (text.match(/https?:\/\/[^\s/'"]+/g) ?? []).every((u) => /example\.com|localhost/.test(u)), (text.match(/https?:\/\/[^\s/'"]+/g) ?? []).join(' '));
  check('every variable the template sets is one the application reads (no stale entries)', active.every((l) => ['DATABASE_URL', 'PORT', 'HOST', 'NODE_ENV', 'LOG_LEVEL', 'COOKIE_SECRET', 'FRONTEND_URL', 'SETUP_TOKEN_TTL_HOURS'].includes(l.slice(0, l.indexOf('=')))), active.map((l) => l.slice(0, l.indexOf('='))).join());
  check('the template parses with the application\'s own rules where it sets a value (a guessed hop count would fail the review above; an unset TRUST_PROXY parses to "trust nobody")', parseTrustProxy(activeValue('TRUST_PROXY')) === false);
}

section('C. the real server entry point refuses a bad DATABASE_URL before it connects');
{
  // a clean environment: dotenv pointed at a file that does not exist, nothing inherited that could name a real database
  const run = (databaseUrl: string | undefined) => {
    const childEnv: Record<string, string> = { PATH: process.env.PATH ?? '', NODE_ENV: 'production', COOKIE_SECRET: 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=', DOTENV_CONFIG_PATH: '/nonexistent/deployment-config-test-no-dotenv', PORT: '4091', HOST: '127.0.0.1' };
    if (databaseUrl !== undefined) childEnv.DATABASE_URL = databaseUrl;
    return spawnSync(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: path.resolve('.'), encoding: 'utf8', env: childEnv, timeout: 60_000 });
  };
  const missing = run(undefined);
  check('no DATABASE_URL: the server exits 1 with a clear message and never listens', missing.status === 1 && /DATABASE_URL is not set/.test(missing.stdout + missing.stderr) && !/listening/.test(missing.stdout + missing.stderr), `exit=${missing.status} ${(missing.stderr + missing.stdout).slice(0, 200)}`);
  const garbage = run(`mysql://app:${CANARY}@host/db`);
  check('a DATABASE_URL that is not PostgreSQL: exit 1, a clear message, and the value (with its password) is NEVER printed', garbage.status === 1 && /PostgreSQL connection URL/.test(garbage.stdout + garbage.stderr) && !(garbage.stdout + garbage.stderr).includes(CANARY) && !/listening|Database connected/.test(garbage.stdout + garbage.stderr), `exit=${garbage.status} ${(garbage.stderr + garbage.stdout).slice(0, 200)}`);
}

console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
