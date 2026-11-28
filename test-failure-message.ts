// B-5: the solver's stderr never reaches an API response.
//   (1) new failures: classifyProcessResult puts no stderr text in the attempt message
//   (2) old failures already stored with "(last stderr line: ...)": the API view strips it on read
// No database. Run through e2e.sh exec:
//   bash e2e/dashboard/e2e.sh exec npx tsx test-failure-message.ts
import { classifyProcessResult } from './src/modules/timetable-generation/timetable-generation.solver-client.js';
import { publicFailureMessage, toRunView } from './src/modules/timetable-generation/timetable-generation.schema.js';
import { type NormalizedProblem } from './src/modules/timetable-generation/timetable-generation.normalizer.js';

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ''): void => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};

const SECRET_STDERR = 'Traceback (most recent call last):\n  File "/Users/deploy/solver/main.py", line 42, in solve\nRuntimeError: secret-token-abc at /var/app/db.sqlite';
const LEAK = /secret-token|\/Users\/deploy|\/var\/app|Traceback|RuntimeError|stderr/i;

const base = { problem: {} as NormalizedProblem, requestId: 'r1', startFailure: null, exitCode: 0, signal: null, killReason: null, unkillable: false, stdout: '', outputOverflow: false, stderrTail: '' } as const;

function main(): void {
  console.log('\n── (1) new failures carry no stderr ──');
  const exit3 = classifyProcessResult({ ...base, exitCode: 3, stderrTail: SECRET_STDERR }).attempt;
  check('exit code 3: names the code and meaning, no stderr text', exit3.kind === 'PROCESS_FAULT' && exit3.message.includes('code 3') && exit3.message.includes('internal error') && !LEAK.test(exit3.message), JSON.stringify(exit3));
  const exit1 = classifyProcessResult({ ...base, exitCode: 1, stderrTail: SECRET_STDERR }).attempt;
  check('unknown exit code: no stderr text', exit1.kind === 'PROCESS_FAULT' && exit1.message.includes('code 1') && !LEAK.test(exit1.message), JSON.stringify(exit1));
  const sig = classifyProcessResult({ ...base, exitCode: null, signal: 'SIGSEGV', stderrTail: SECRET_STDERR }).attempt;
  check('killed by a signal: names the signal, no stderr text', sig.kind === 'PROCESS_FAULT' && sig.message.includes('SIGSEGV') && !LEAK.test(sig.message), JSON.stringify(sig));
  const info = classifyProcessResult({ ...base, exitCode: 3, stderrTail: SECRET_STDERR });
  check('the classification still reports the failure code', info.attempt.kind === 'PROCESS_FAULT' && info.attempt.code === 'SOLVER_CRASHED');

  console.log('\n── (2) old stored messages are cleaned on read ──');
  check('a stored crash message with a stderr suffix is cut back to the safe part', publicFailureMessage('The solver exited with code 3: the solver hit an internal error (last stderr line: RuntimeError: secret-token-abc at /var/app/x)') === 'The solver exited with code 3: the solver hit an internal error');
  check('also when the stored suffix was truncated with an ellipsis or spans lines', publicFailureMessage('The solver exited with code 1 (last stderr line: File "/Users/deploy/x.py"…') === 'The solver exited with code 1' && publicFailureMessage('terminated by signal SIGSEGV (last stderr line: a\nb)') === 'terminated by signal SIGSEGV');
  check('a normal message is untouched', publicFailureMessage('The generation waited in the queue longer than 30 minutes and was not started') === 'The generation waited in the queue longer than 30 minutes and was not started');
  check('null falls back to the generic text; a message that is only the suffix too', publicFailureMessage(null) === 'The generation failed' && publicFailureMessage('(last stderr line: x)') === 'The generation failed');
  check('long messages are still bounded to 1000 characters', publicFailureMessage('x'.repeat(5000)).length === 1000);

  const run = {
    id: 'r', academicYearId: 'y', status: 'FAILED', phase: 'SOLVING', attempts: 2, options: {}, timeLimitSeconds: 60, workers: 4, sectionCount: 3,
    createdAt: new Date(), startedAt: new Date(), finishedAt: new Date(), updatedAt: new Date(), versionId: null, resultSummary: null,
    failureCode: 'SOLVER_CRASHED', failureMessage: 'The solver exited with code 3: the solver hit an internal error (last stderr line: RuntimeError: secret-token-abc at /var/app/x)',
    failureDiagnostics: { exitCode: 3, stderrTail: SECRET_STDERR, pid: 123 },
  } as unknown as Parameters<typeof toRunView>[0];
  const view = toRunView(run);
  const body = JSON.stringify(view);
  check('toRunView (the API representation) of an old failed run contains no stderr, path or token', view.failure !== null && !LEAK.test(body.replace(/"stderrTail"/g, '')), body);
  check('and still reports the failure code and a readable message', view.failure?.code === 'SOLVER_CRASHED' && view.failure.message === 'The solver exited with code 3: the solver hit an internal error');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main();
