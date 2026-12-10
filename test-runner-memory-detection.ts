// Pure test (no database, no server): the memory the generation runner plans solver slots from (Phase 5F).
// A container's memory limit must win over the host figure that os.totalmem() reports, otherwise the runner starts more solves than the container can hold.
//
//   npx tsx test-runner-memory-detection.ts
import os from 'node:os';
import { currentResources, effectiveMemoryBytes, resolveRunnerConfig } from './src/modules/timetable-generation/timetable-generation.runner-config.js';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`); } else { fail += 1; console.log(`  ✗ ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`); }
};
const GiB = 1024 ** 3;

console.log('\n[effectiveMemoryBytes]');
check('a container limit below the installed memory wins (1 GiB limit on a 3.8 GiB host)', effectiveMemoryBytes(3.8 * GiB, 1 * GiB) === 1 * GiB);
check('no limit reported as 0 keeps the installed memory', effectiveMemoryBytes(16 * GiB, 0) === 16 * GiB);
check('no limit reported as an enormous number (cgroup "max") keeps the installed memory', effectiveMemoryBytes(16 * GiB, 2 ** 64) === 16 * GiB);
check('undefined (older runtime) keeps the installed memory', effectiveMemoryBytes(16 * GiB, undefined) === 16 * GiB);
check('NaN, Infinity and negative values are ignored', [Number.NaN, Infinity, -1].every((v) => effectiveMemoryBytes(8 * GiB, v) === 8 * GiB));
check('a limit EQUAL to the installed memory changes nothing', effectiveMemoryBytes(4 * GiB, 4 * GiB) === 4 * GiB);

console.log('\n[currentResources] on this machine');
const r = currentResources();
check('reports at least one CPU and a positive memory figure', r.cpuCount >= 1 && r.totalMemoryBytes > 0, r);
check('never reports more than the installed memory', r.totalMemoryBytes <= os.totalmem(), r);

console.log('\n[slot planning from the effective figure] (8 CPUs, 2 workers per solve)');
const plan = (memGiB: number, env: Record<string, string> = {}) => resolveRunnerConfig({ SOLVER_WORKERS: '2', ...env }, { cpuCount: 8, totalMemoryBytes: memGiB * GiB });
check('1 GiB container: one slot even if two are requested, with a warning', plan(1, { SOLVER_MAX_CONCURRENT_RUNS: '2' }).config.concurrency === 1 && plan(1, { SOLVER_MAX_CONCURRENT_RUNS: '2' }).warnings.some((w) => w.includes('concurrency reduced')));
check('2 GiB container: one slot (70% of 2 GiB is 1.4 GiB)', plan(2, { SOLVER_MAX_CONCURRENT_RUNS: '2' }).config.concurrency === 1);
check('4 GiB container: two slots (70% of 4 GiB is 2.8 GiB)', plan(4, { SOLVER_MAX_CONCURRENT_RUNS: '2' }).config.concurrency === 2);

console.log(`\nRESULT: pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
