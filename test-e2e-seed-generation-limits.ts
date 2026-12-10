// The disposable dashboard seed (e2e/dashboard/seed.ts) must finish without exceeding the generation limits: 3 per ADMIN and 6 per SCHOOL per 10 minutes
// (src/middleware/operation-limits.ts, generationLimiter, unchanged). The seed starts 4 generations within a few minutes; e2e/dashboard/lib/generation-plan.ts
// names the administrator of each. This replays that plan through the REAL limiter, conservatively as if all 4 fell in one window, and checks that seed.ts
// follows the plan.
//
// DATABASE-FREE: an in-memory counter store replaces the PostgreSQL one; the require-no-database guard (first import) turns DATABASE_URL into a closed loopback address and keeps .env unread.
// Run: npx tsx test-e2e-seed-generation-limits.ts
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address and no .env is loaded)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Nothing below may reach a database: the guard's closed loopback URL stays in place (the pg pool is lazy and the default store is replaced before any request).

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);

async function main(): Promise<void> {
  const Fastify = (await import('fastify')).default;
  const { generationLimiter } = await import('./src/middleware/operation-limits.js');
  const { setDefaultRateLimitStore, setRateLimitKeySecret } = await import('./src/middleware/rate-limit.distributed.js');
  const { SEED_GENERATIONS } = await import('./e2e/dashboard/lib/generation-plan.js');
  type Store = import('./src/middleware/rate-limit.store.js').RateLimitStore;

  // In-memory fixed-window counters with the same contract as PostgresRateLimitStore (hit counts, release refunds one, never below 0).
  const counters = new Map<string, { count: number; resetAt: number }>();
  const live = (key: string) => { const c = counters.get(key); return c && c.resetAt > Date.now() ? c : undefined; };
  const state = (c: { count: number; resetAt: number }) => ({ count: c.count, retryAfterSeconds: Math.max(1, Math.ceil((c.resetAt - Date.now()) / 1000)) });
  const memory: Store = {
    async hit(key, windowMs) { const c = live(key) ?? { count: 0, resetAt: Date.now() + windowMs }; c.count++; counters.set(key, c); return state(c); },
    async peek(key) { const c = live(key); return c ? state(c) : null; },
    async release(key) { const c = live(key); if (c && c.count > 0) c.count--; },
    async clear(key) { counters.delete(key); },
    async cleanupExpired() { return 0; },
  };
  setRateLimitKeySecret('test-only-e2e-seed-generation-limits');
  setDefaultRateLimitStore(memory);

  const SCHOOL = '00000000-0000-4000-8000-00000000000a';
  const ADMINS: Record<string, { id: string; schoolId: string }> = {
    primary: { id: '00000000-0000-4000-8000-000000000001', schoolId: SCHOOL },
    generation: { id: '00000000-0000-4000-8000-000000000002', schoolId: SCHOOL },
  };
  const stub = Fastify({ logger: false });
  stub.addHook('preValidation', async (req) => { const who = ADMINS[String(req.headers['x-admin'])]; if (who) req.admin = { ...who, email: 'x@test.local', name: 'x', mustChangePassword: false }; });
  stub.post('/api/timetable-generations', { preHandler: generationLimiter.preHandler, onResponse: generationLimiter.onResponse }, async (_req, reply) => reply.status(202).send({ success: true }));
  await stub.ready();
  const start = (admin: string) => stub.inject({ method: 'POST', url: '/api/timetable-generations', headers: { 'x-admin': admin } });

  section('1. The seed plan, replayed through the real generation limiter (all in one 10-minute window)');
  {
    counters.clear();
    const statuses: number[] = [];
    for (const g of SEED_GENERATIONS) statuses.push((await start(g.admin)).statusCode);
    check('every planned generation is accepted (202)', statuses.every((s) => s === 202), statuses.join());
    const perAdmin = new Map<string, number>();
    for (const g of SEED_GENERATIONS) perAdmin.set(g.admin, (perAdmin.get(g.admin) ?? 0) + 1);
    check('no administrator starts more than 3', [...perAdmin.values()].every((n) => n <= 3), JSON.stringify([...perAdmin]));
    check('the school starts at most 6 (all planned admins are in the same school)', SEED_GENERATIONS.length <= 6, String(SEED_GENERATIONS.length));
    check('the first three generations stay with the original admin', SEED_GENERATIONS.slice(0, 3).every((g) => g.admin === 'primary'));
    check('...and the school still has headroom afterwards (the 5th of 6 is accepted)', (await start('generation')).statusCode === 202);
  }

  section('2. Control: the old seed (all four as one admin) is refused by the same limiter');
  {
    counters.clear();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await start('primary')).statusCode);
    check('the 4th generation by one admin is 429 (the failure this plan avoids)', statuses.join() === '202,202,202,429', statuses.join());
  }

  section('3. seed.ts follows the plan');
  {
    const source = readFileSync(join(process.cwd(), 'e2e/dashboard/seed.ts'), 'utf8');
    const calls = [...source.matchAll(/await generate\([^,]+,\s*\d+,\s*'([A-Za-z0-9]+)'\)/g)].map((m) => m[1]);
    check('generate() is called exactly as planned, in order', JSON.stringify(calls) === JSON.stringify(SEED_GENERATIONS.map((g) => g.key)), JSON.stringify(calls));
    const untyped = [...source.matchAll(/await generate\(/g)].length;
    check('no generate() call bypasses the plan', untyped === calls.length, `${untyped} calls, ${calls.length} planned`);
    const posts = [...source.matchAll(/'POST', '\/api\/timetable-generations'/g)].length;
    check('generations are started only inside generate()', posts === 1, String(posts));
    check('the second admin is created through POST /api/admins (same school, from the session)', /must\(201, 'POST', '\/api\/admins', GENERATION_ADMIN\)/.test(source));
    check('generate() sends the planned admin\'s session for the start and the polling', /plannedGeneration\(generationsStarted\+\+, key\)/.test(source) && (source.match(/, as\)/g) ?? []).length >= 2);
  }

  await stub.close();
  setDefaultRateLimitStore(undefined);
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((error) => { console.error(error); process.exit(1); });
