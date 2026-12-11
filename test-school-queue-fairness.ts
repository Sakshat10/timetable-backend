// B-1 queue fairness, REAL PostgreSQL (the disposable e2e database only), no solver. Uses the limits the service uses by default:
// global 10, per school 2. Run with the e2e backend STOPPED (its own runner would claim the queued runs):
//   bash e2e/dashboard/e2e.sh stop && bash e2e/dashboard/e2e.sh exec npx tsx test-school-queue-fairness.ts ; bash e2e/dashboard/e2e.sh restart
//
//   1  the defaults (global 10, per school 2)
//   2  two active runs for one school (in DIFFERENT academic years), the third is SCHOOL_QUEUE_LIMIT, another school still gets a slot
//   3  FIFO claiming does not bypass or undermine the school limit (claim, lease loss and recovery keep the school's count; finishing frees it)
//   4  the global limit of 10 still applies (QUEUE_FULL for a school that is under its own limit)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { randomUUID } from 'node:crypto';
import { DEFAULT_RUNNER_SETTINGS, resolveRunnerConfig } from './src/modules/timetable-generation/timetable-generation.runner-config.js';
import { RunRepository } from './src/modules/timetable-generation/timetable-generation.run-repository.js';
import { assertQueueIsEmpty, createWorld, destroyWorld, enqueueFor, prisma, seedYear, sleep, type World, type SeededYear } from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const section = (title: string): void => console.log(`\n── ${title} ──`);

const GLOBAL = 10;
const PER_SCHOOL = 2;
const enq = (world: World, year: SeededYear) => enqueueFor(world, year, { queueMax: GLOBAL, schoolQueueMax: PER_SCHOOL });
const finish = (id: string) => prisma.$executeRaw`UPDATE "timetable_generation_runs" SET "status" = 'FAILED'::"TimetableRunStatus", "failureCode" = 'NOT_READY', "finishedAt" = now(), "leaseOwner" = NULL, "leaseExpiresAt" = NULL WHERE "id" = ${id}`;
const drainAll = () => prisma.$executeRaw`UPDATE "timetable_generation_runs" SET "status" = 'FAILED'::"TimetableRunStatus", "failureCode" = 'NOT_READY', "finishedAt" = now(), "leaseOwner" = NULL, "leaseExpiresAt" = NULL WHERE "status" IN ('QUEUED','RUNNING')`;

async function main(): Promise<void> {
  const db = (await prisma.$queryRaw<Array<{ d: string }>>`SELECT current_database() AS d`)[0]!.d;
  if (!db.includes('e2e_test')) throw new Error(`Refusing to run: database "${db}" is not the disposable e2e database`);
  await assertQueueIsEmpty();
  const repo = new RunRepository(prisma);
  const worlds: World[] = [];
  // createWorld() derives the school code from Date.now(): two worlds created in the same millisecond collide on the unique school code, so space them out.
  const mk = async (): Promise<World> => { await sleep(5); const w = await createWorld('QFAIR'); worlds.push(w); return w; };
  const yr = (w: World, tag: string) => seedYear(w, tag, { sections: 1 });

  try {
    section('1. The defaults the service uses');
    {
      const d = resolveRunnerConfig({}, { cpuCount: 8, totalMemoryBytes: 16 * 1024 ** 3 }).config;
      check('global limit 10 and per-school limit 2 (config and frozen defaults)', d.queueMax === GLOBAL && d.schoolQueueMax === PER_SCHOOL && DEFAULT_RUNNER_SETTINGS.queueMax === GLOBAL && DEFAULT_RUNNER_SETTINGS.schoolQueueMax === PER_SCHOOL);
    }

    const A = await mk();
    const B = await mk();
    const [a1, a2, a3] = [await yr(A, 'a1'), await yr(A, 'a2'), await yr(A, 'a3')] as const;
    const [b1, b2] = [await yr(B, 'b1'), await yr(B, 'b2')] as const;

    section('2. One school: two active runs, the third is refused; another school is unaffected');
    const rA1 = await enq(A, a1);
    const rA2 = await enq(A, a2);
    check('school A: runs in two DIFFERENT academic years are both accepted (limit 2)', rA1.ok && rA2.ok);
    const rA3 = await enq(A, a3);
    check('school A: a third run in a THIRD year is refused with SCHOOL_QUEUE_LIMIT (different years share one limit)', !rA3.ok && rA3.reason === 'SCHOOL_QUEUE_LIMIT', JSON.stringify(rA3));
    check('the refusal carries only the limit: no queue size, no other school\'s data', !rA3.ok && rA3.reason === 'SCHOOL_QUEUE_LIMIT' && Object.keys(rA3).sort().join() === 'max,ok,reason' && rA3.max === PER_SCHOOL);
    check('and the refused request created no run', (await prisma.timetableGenerationRun.count({ where: { academicYearId: a3.yearId } })) === 0);
    const rB1 = await enq(B, b1);
    check('school B still gets a slot while school A is at its limit', rB1.ok);

    section('3. FIFO claiming does not bypass or undermine the school limit');
    {
      const order: string[] = [];
      const c1 = await repo.claimNext(randomUUID(), 60);
      if (c1) order.push(c1.id);
      check('claimNext takes the oldest run (school A\'s first)', !!c1 && rA1.ok && c1.id === rA1.run.id && c1.status === 'RUNNING');
      const afterClaim = await enq(A, a3);
      check('after A\'s run is CLAIMED (QUEUED -> RUNNING) school A still counts 2 active: a third is still refused', !afterClaim.ok && afterClaim.reason === 'SCHOOL_QUEUE_LIMIT', JSON.stringify(afterClaim));
      const rB2 = await enq(B, b2);
      check('school B can add its second run (its own count was 1)', rB2.ok);
      const c2 = await repo.claimNext(randomUUID(), 60);
      const c3 = await repo.claimNext(randomUUID(), 60);
      if (c2) order.push(c2.id);
      if (c3) order.push(c3.id);
      const expected = [rA1, rA2, rB1].map((r) => (r.ok ? r.run.id : ''));
      check('global FIFO order is creation order: A1, A2, then B1 (B waits behind at most the 2 runs the per-school limit allows A)', order.join() === expected.join(), `${order.join()} vs ${expected.join()}`);
      check('claimed runs are RUNNING and still count against their schools (A still refused)', !(await enq(A, a3)).ok);

      // a lost worker: the lease expires, the run goes back to QUEUED, and the school's count is unchanged (no free extra slot)
      await prisma.$executeRaw`UPDATE "timetable_generation_runs" SET "leaseExpiresAt" = now() - interval '1 minute' WHERE "id" = ${c1!.id}`;
      const rec = await repo.recoverStale(2);
      check('stale recovery requeues A\'s lost run (QUEUED again)', rec.requeued.includes(c1!.id) && (await prisma.timetableGenerationRun.findUniqueOrThrow({ where: { id: c1!.id } })).status === 'QUEUED');
      const afterRecover = await enq(A, a3);
      check('a requeued run does not free or add a slot: A is still at its limit', !afterRecover.ok && afterRecover.reason === 'SCHOOL_QUEUE_LIMIT');

      await finish(c1!.id);
      const freed = await enq(A, a3);
      check('when one of A\'s runs finishes, a slot is free and A\'s next request is accepted', freed.ok, JSON.stringify(freed));
      const aActive = await prisma.timetableGenerationRun.count({ where: { schoolId: A.schoolId, status: { in: ['QUEUED', 'RUNNING'] } } });
      check('school A never exceeded its limit (2 active)', aActive === PER_SCHOOL, `${aActive}`);
    }

    section('4. The global limit of 10 still applies');
    {
      const C = await mk();
      const D = await mk();
      const E = await mk();
      const F = await mk();
      const cs = [await yr(C, 'c1'), await yr(C, 'c2')];
      const ds = [await yr(D, 'd1'), await yr(D, 'd2')];
      const es = [await yr(E, 'e1'), await yr(E, 'e2')];
      const f1 = await yr(F, 'f1');
      const before = await repo.activeCount();
      check('so far 4 runs are active (A 2, B 2)', before === 4, `${before}`);
      const results = [];
      for (const [w, ys] of [[C, cs], [D, ds], [E, es]] as const) for (const y of ys) results.push(await enq(w, y));
      check('C, D and E fill the queue to exactly 10 active runs', results.every((r) => r.ok) && (await repo.activeCount()) === GLOBAL, `${await repo.activeCount()}`);
      const full = await enq(F, f1);
      check('school F (0 active, under its own limit) is refused with QUEUE_FULL because the GLOBAL limit of 10 is reached', !full.ok && full.reason === 'QUEUE_FULL' && full.max === GLOBAL, JSON.stringify(full));
      const aAtLimitAndFull = await enq(A, a1);
      check('a school at its own limit while the queue is full gets SCHOOL_QUEUE_LIMIT (the school check comes first)', !aAtLimitAndFull.ok && aAtLimitAndFull.reason === 'SCHOOL_QUEUE_LIMIT');
      const firstC = results[0];
      if (firstC && firstC.ok) await finish(firstC.run.id);
      const accepted = await enq(F, f1);
      check('after one run finishes (9 active), school F is accepted', accepted.ok, JSON.stringify(accepted));
      check('the global count never exceeded 10', (await repo.activeCount()) === GLOBAL);
    }
  } finally {
    await drainAll();
    let removed = 0;
    for (const w of worlds) removed += await destroyWorld(w);
    const left = await prisma.school.count({ where: { code: { startsWith: 'QFAIR_' } } });
    console.log(`\n  cleanup: ${removed} test schools removed, ${left} remaining`);
    check('no test school remains', left === 0);
  }
}

main()
  .catch((error) => { fail++; console.error('UNEXPECTED ERROR', error); })
  .finally(async () => {
    await prisma.$disconnect();
    console.log(`\nRESULT: pass=${pass} fail=${fail}`);
    process.exit(fail === 0 ? 0 : 1);
  });
