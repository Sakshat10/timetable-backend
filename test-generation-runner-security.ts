// Security / lifecycle integration tests through the ACTUAL generation runner, repository and database (the solver is scripted, everything else is real):
//   A  shutdown racing a claim: a run claimed while stop() is in progress is aborted and requeued (attempt given back), never left RUNNING with no owner
//   B  duplicate submission: parallel enqueues for one year create exactly one active run (database-enforced)
//   C  one runner never executes the same run twice, and two runners never claim the same run
//   D  stop() is bounded by its grace period even if the database call of a dispatch pass hangs
//   E  the persisted version belongs to the run's school and year, never to anything the solver says
// Run: bash e2e/dashboard/e2e.sh exec npx tsx test-generation-runner-security.ts   (disposable database only)
import './test-fixtures/require-disposable-db.js'; // MUST stay the first import: it proves the disposable database (and switches dotenv off) before anything else can run
import { GenerationRunner } from './src/modules/timetable-generation/timetable-generation.runner.js';
import { RunRepository, type RunRecord } from './src/modules/timetable-generation/timetable-generation.run-repository.js';
import { DEFAULT_TIME_POLICY } from './src/modules/timetable-generation/timetable-generation.time-policy.js';
import {
  abortableSleep, captureLogger, createWorld, deferred, destroyWorld, enqueueFor, fastConfig, getRun, mustEnqueue, prisma, rawPrisma, ScriptedSolver, seedYear, solution, waitFor, waitTerminal, type World,
} from './test-fixtures/timetable-generation/runner-test-kit.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const drain = (): Promise<unknown> => prisma.$executeRaw`UPDATE "timetable_generation_runs" SET "status" = 'FAILED'::"TimetableRunStatus", "failureCode" = 'NOT_READY', "finishedAt" = now() WHERE "status" IN ('QUEUED','RUNNING')`;

async function main(): Promise<void> {
  if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '') || !/_test\b/.test(process.env.DATABASE_URL ?? '')) throw new Error('Refusing to run: DATABASE_URL is not the local *_test database');
  const worlds: World[] = [];
  const mk = async (p: string): Promise<World> => { const w = await createWorld(p); worlds.push(w); await new Promise((r) => setTimeout(r, 5)); return w; };
  const rig = (solver: ScriptedSolver, repo?: RunRepository, concurrency = 1) => {
    const { logger } = captureLogger();
    return new GenerationRunner({ prisma: rawPrisma, solverClient: solver, config: fastConfig({ concurrency }), policy: { ...DEFAULT_TIME_POLICY, le10: 10 }, logger, ...(repo ? { repo } : {}) });
  };

  try {
    await drain();
    const world = await mk('RSEC');

    // =============================================================================================================
    section('A. Shutdown racing a claim');
    {
      const year = await seedYear(world, 'RA');
      const queued = await mustEnqueue(world, year);
      const gate = deferred();
      const entered = deferred();
      class SlowClaim extends RunRepository {
        override async claimNext(token: string, leaseSeconds: number): Promise<RunRecord | null> {
          const run = await super.claimNext(token, leaseSeconds); // the run IS claimed in the database ...
          entered.resolve();
          await gate.promise; // ... but the dispatch pass is held before it starts the job
          return run;
        }
      }
      let solverStarted = 0;
      const solver = new ScriptedSolver(async (ctx) => { solverStarted++; await abortableSleep(5_000, ctx.signal); return solution(ctx.problem); });
      const runner = rig(solver, new SlowClaim(rawPrisma));
      void runner.dispatch();
      await entered.promise;
      const stopping = runner.stop(5);
      await new Promise((r) => setTimeout(r, 100));
      gate.resolve(); // the claim now returns to a runner that is stopping
      const result = await stopping;
      await new Promise((r) => setTimeout(r, 300));
      const after = await getRun(queued.id);
      check('the run claimed during shutdown is aborted, not left running: stop() reports no run still active', result.stillActive === 0, JSON.stringify(result));
      check('...it is back in the queue (QUEUED, no lease owner) for another runner', after.status === 'QUEUED', `${after.status}`);
      check('...its attempt was given back (attempts 0): a restart does not consume the attempts that lead to WORKER_LOST', after.attempts === 0, `${after.attempts}`);
      check('...and no solver process is left running', solver.inFlight === 0, String(solver.inFlight));
      await drain();
    }

    // =============================================================================================================
    section('B. Duplicate submission');
    {
      const year = await seedYear(world, 'RB');
      const results = await Promise.all(Array.from({ length: 10 }, () => enqueueFor(world, year)));
      const ok = results.filter((r) => r.ok).length;
      const active = await prisma.timetableGenerationRun.count({ where: { academicYearId: year.yearId, status: { in: ['QUEUED', 'RUNNING'] } } });
      check('10 parallel enqueues for one year: exactly one is accepted', ok === 1, `${ok}`);
      check('...and exactly one active row exists (the partial unique index, not an application check)', active === 1, `${active}`);
      check('the others are refused as ALREADY_ACTIVE (or BUSY), never accepted', results.filter((r) => !r.ok).every((r) => !r.ok && /ALREADY_ACTIVE|BUSY/.test(String(r.reason))), JSON.stringify(results.filter((r) => !r.ok).map((r) => (r as { reason?: string }).reason)));
      await drain();
    }

    // =============================================================================================================
    section('C. Claiming is exclusive');
    {
      const years = await Promise.all([seedYear(world, 'RC1'), seedYear(world, 'RC2'), seedYear(world, 'RC3')]);
      const queued = await Promise.all(years.map((y) => mustEnqueue(world, y)));
      const solverA = new ScriptedSolver((ctx) => solution(ctx.problem));
      const solverB = new ScriptedSolver((ctx) => solution(ctx.problem));
      const a = rig(solverA, undefined, 3);
      const b = rig(solverB, undefined, 3);
      await Promise.all([a.dispatch(), b.dispatch()]);
      const runs = await Promise.all(queued.map((q) => waitTerminal(q.id, 90_000)));
      check('3 queued runs, two runners dispatching at once: all three finish SUCCEEDED', runs.every((r) => r.status === 'SUCCEEDED'), runs.map((r) => r.status).join());
      check('...each run was solved exactly once in total (never by both runners)', solverA.calls.length + solverB.calls.length === 3, `${solverA.calls.length}+${solverB.calls.length}`);
      check('...each run was claimed once (attempts 1)', runs.every((r) => r.attempts === 1), runs.map((r) => r.attempts).join());
      // E. results belong to the run's school/year
      const versions = await prisma.timetableVersion.findMany({ where: { academicYearId: { in: years.map((y) => y.yearId) } } });
      check('E: each persisted version carries the run\'s school and year (3 versions, none elsewhere)', versions.length === 3 && versions.every((v) => v.schoolId === world.schoolId), `${versions.length}`);
      await a.stop(5); await b.stop(5);
    }

    // =============================================================================================================
    section('D. stop() is bounded when the database hangs');
    {
      class HangingClaim extends RunRepository {
        override async claimNext(): Promise<RunRecord | null> { return new Promise(() => undefined); } // never answers
      }
      const runner = rig(new ScriptedSolver((ctx) => solution(ctx.problem)), new HangingClaim(rawPrisma));
      void runner.dispatch();
      await new Promise((r) => setTimeout(r, 200));
      const t0 = Date.now();
      await runner.stop(1);
      const ms = Date.now() - t0;
      check('stop(1) returns within the grace period (about 1 s) although a dispatch pass never finishes', ms < 3_000, `${ms} ms`);
    }
    void waitFor;
  } finally {
    await drain().catch(() => undefined);
    for (const w of worlds) await destroyWorld(w);
    await prisma.$disconnect();
  }
  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
