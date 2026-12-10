// Prints what the generation runner believes about the machine it runs on, and the solver slots it plans from that (Phase 5F).
// Run inside the validation image under different --cpus / --memory limits:  node_modules/.bin/tsx docs/deployment/linux-validation/runner-view.ts
import { currentResources, resolveRunnerConfig } from '../../../src/modules/timetable-generation/timetable-generation.runner-config.js';

const resources = currentResources();
const requested = resolveRunnerConfig({ SOLVER_WORKERS: '2', SOLVER_MAX_CONCURRENT_RUNS: '2' }, resources);
console.log(JSON.stringify({
  runnerSeesCpus: resources.cpuCount,
  runnerSeesMemoryGiB: Number((resources.totalMemoryBytes / 2 ** 30).toFixed(2)),
  withWorkers2AndRuns2Requested: { workers: requested.config.workers, concurrency: requested.config.concurrency },
  warnings: requested.warnings,
}));
