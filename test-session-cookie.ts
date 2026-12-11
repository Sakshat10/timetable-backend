// B-6: the session cookie is written (login) and cleared (logout) with the SAME attributes, and an unset NODE_ENV is treated as production.
// Imports the real app but never reaches the database (logout without a cookie). Run through e2e.sh exec:
//   bash e2e/dashboard/e2e.sh exec npx tsx test-session-cookie.ts
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import { buildApp } from './src/app.js';
import { sessionCookieAttributes } from './src/config/security.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const STRONG = 'k7Qp2xVn9RtLw4ZcB8mFhJ6sYd3GuAe1XoNiTb5Cz0H=';

async function logoutHeader(nodeEnv: string | undefined): Promise<string> {
  const saved = process.env.NODE_ENV;
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
  const app = await buildApp({ env: { NODE_ENV: nodeEnv ?? 'production', COOKIE_SECRET: STRONG } });
  try {
    const res = await app.inject({ method: 'POST', url: '/api/admin/logout' });
    const h = res.headers['set-cookie'];
    return Array.isArray(h) ? h.join('|') : String(h ?? '');
  } finally {
    await app.close();
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
}

async function main(): Promise<void> {
  console.log('\n── attribute helper ──');
  for (const mode of ['production', undefined, '', 'staging', 'prod', 'Production']) {
    const a = sessionCookieAttributes(mode);
    check(`NODE_ENV=${JSON.stringify(mode)} → Secure + SameSite=Strict + HttpOnly + Path=/`, a.secure && a.sameSite === 'strict' && a.httpOnly && a.path === '/');
  }
  for (const mode of ['development', 'test']) {
    const a = sessionCookieAttributes(mode);
    check(`NODE_ENV=${mode} → relaxed (not Secure, Lax), still HttpOnly`, !a.secure && a.sameSite === 'lax' && a.httpOnly && a.path === '/');
  }

  console.log('\n── logout through the real app ──');
  for (const mode of ['production', undefined, 'staging']) {
    const h = await logoutHeader(mode);
    check(`logout NODE_ENV=${JSON.stringify(mode)} clears with Secure; SameSite=Strict; HttpOnly`, /session_token=;/.test(h) && /Secure/.test(h) && /SameSite=Strict/i.test(h) && /HttpOnly/i.test(h) && /Path=\//.test(h), h);
  }
  for (const mode of ['development', 'test']) {
    const h = await logoutHeader(mode);
    check(`logout NODE_ENV=${mode} clears without Secure, SameSite=Lax`, /session_token=;/.test(h) && !/Secure/.test(h) && /SameSite=Lax/i.test(h), h);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
