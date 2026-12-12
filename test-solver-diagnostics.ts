// The solver installation diagnostics (src/modules/timetable-generation/timetable-generation.solver-diagnostics.ts), the `solver:check` command, the provisioning script
// (solver/provision.sh) and the deployment files that tie them together. NO DATABASE:
//
//   npx tsx test-solver-diagnostics.ts
//
// Background: a production generation failed with SOLVER_UNAVAILABLE "The Python interpreter is not available (ENOENT)". The cause is a deployment that never created
// solver/.venv (it is git-ignored). These tests pin that the failure is now explained to the operator (which file, why, what to do) at startup and at build time, WITHOUT
// changing what a school user sees, WITHOUT any fallback or relaxed check, and WITHOUT ever putting a path into an HTTP answer.
//
//   A  file diagnosis: missing venv, half-created venv, a link to an interpreter that does not exist here (build image != runtime image), not a file, not executable, entrypoint
//   B  it agrees with SubprocessSolverClient.installationProblem() and the user-visible text is unchanged and path-free
//   C  the probe: a real interpreter run with the solver's minimal environment (no database URL), OR-Tools import failure, crash, hang, spawn failure
//   D  the startup report: loud for a missing solver, quiet when the runner is disabled, never throws or rejects, wired in server.ts without blocking or exiting
//   E  the `solver:check` command: exit codes and output
//   F  solver/provision.sh: fails with the reason, never overwrites a directory that is not a virtualenv
//   G  deployment files: Dockerfile, .dockerignore, render.yaml.example
//   H  the real virtualenv of this machine (skipped when there is none)
import './test-fixtures/require-no-database.js'; // MUST stay the first import: this test never reaches a database (DATABASE_URL becomes a closed loopback address; no .env is loaded)
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REPO_ROOT,
  SubprocessSolverClient,
  resolveSolverClientConfig,
  type SolverClientConfig,
} from './src/modules/timetable-generation/timetable-generation.solver-client.js';
import {
  checkSolverInstallation,
  diagnoseSolverInstallation,
  probeSolverRuntime,
  reportSolverStartup,
} from './src/modules/timetable-generation/timetable-generation.solver-diagnostics.js';

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL ${name}${detail ? ` -- ${detail}` : ''}`); } };
const section = (t: string): void => console.log(`\n── ${t} ──`);
const read = (rel: string): string => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const tmp = mkdtempSync(path.join(os.tmpdir(), 'solver-diag-'));
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

const script = (name: string, body: string): string => {
  const file = path.join(tmp, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};
const entry = path.join(tmp, 'main.py');
writeFileSync(entry, '# fake entrypoint\n');
const cfg = (pythonPath: string, entrypointPath = entry): SolverClientConfig => resolveSolverClientConfig({ SOLVER_PYTHON: pythonPath, SOLVER_ENTRYPOINT: entrypointPath });

// fake interpreters: what `python -c "import sys, ortools; print(...)"` would do in each situation (the DATABASE_URL check proves the solver's minimal environment)
const okPython = script('python-ok', 'if [ -n "${DATABASE_URL+x}" ]; then echo "leaked DATABASE_URL" >&2; exit 3; fi\necho "3.14.7 9.15.6755"');
const noOrtools = script('python-no-ortools', `echo "Traceback (most recent call last):" >&2\necho "ModuleNotFoundError: No module named 'ortools'" >&2\nexit 1`);
const crashing = script('python-crash', 'echo "Fatal Python error: could not initialise the runtime" >&2\nexit 2');
const silent = script('python-silent', 'exit 0');
const hanging = script('python-hang', 'exec sleep 30');

async function main(): Promise<void> {
  try {
    check('precondition: the guard put a closed DATABASE_URL in this process (so the isolation checks below are meaningful)', typeof process.env.DATABASE_URL === 'string' && process.env.DATABASE_URL.length > 0);

    // ------------------------------------------------------------------------------------------------------------------------------------------------------------
    section('A. file diagnosis');
    const missingDir = path.join(tmp, 'never-created');
    const missing = diagnoseSolverInstallation(cfg(path.join(missingDir, '.venv', 'bin', 'python')));
    check('no virtualenv at all: INTERPRETER_MISSING', !missing.ok && missing.category === 'INTERPRETER_MISSING', JSON.stringify(missing));
    check('...the message says the file was not found (ENOENT) and that the venv directory does not exist', /was not found \(ENOENT\)/.test(missing.message) && /does not exist/.test(missing.message), missing.message);
    check('...the hint says the venv is created by the BUILD and names solver/provision.sh, check-solver and the Dockerfile', /BUILD/.test(missing.hint ?? '') && /solver\/provision\.sh/.test(missing.hint ?? '') && /check-solver/.test(missing.hint ?? '') && /Dockerfile/.test(missing.hint ?? ''), missing.hint);

    const halfVenv = path.join(tmp, 'half', '.venv');
    mkdirSync(path.join(halfVenv, 'bin'), { recursive: true });
    const half = diagnoseSolverInstallation(cfg(path.join(halfVenv, 'bin', 'python')));
    check('a venv directory without bin/python: INTERPRETER_MISSING, and the message says it was interrupted', !half.ok && half.category === 'INTERPRETER_MISSING' && /interrupted/.test(half.message), half.message);

    const brokenBin = path.join(tmp, 'broken', '.venv', 'bin');
    mkdirSync(brokenBin, { recursive: true });
    const ghostTarget = '/opt/build-image-only/python3.14';
    symlinkSync(ghostTarget, path.join(brokenBin, 'python'));
    const broken = diagnoseSolverInstallation(cfg(path.join(brokenBin, 'python')));
    check('a venv whose interpreter links to a Python that does not exist here (build image != runtime image): INTERPRETER_BROKEN_LINK', !broken.ok && broken.category === 'INTERPRETER_BROKEN_LINK', JSON.stringify(broken));
    check('...the message names the missing link target, the hint says to create the venv where the service runs', broken.message.includes(ghostTarget) && /machine that runs the service/.test(broken.hint ?? ''), broken.message);

    const chainBin = path.join(tmp, 'chain', '.venv', 'bin');
    mkdirSync(chainBin, { recursive: true });
    symlinkSync('python3', path.join(chainBin, 'python')); // like a real venv: python -> python3 (relative) -> an absolute interpreter that is gone
    symlinkSync('/opt/gone-with-the-build-image/bin/python3.14', path.join(chainBin, 'python3'));
    const chained = diagnoseSolverInstallation(cfg(path.join(chainBin, 'python')));
    check('a two-link chain (python -> python3 -> /opt/gone.../python3.14): the message names the FIRST MISSING target, not the first hop', !chained.ok && chained.category === 'INTERPRETER_BROKEN_LINK' && chained.message.includes('/opt/gone-with-the-build-image/bin/python3.14'), chained.message);

    const dirAsPython = path.join(tmp, 'dir-python');
    mkdirSync(dirAsPython);
    const notFile = diagnoseSolverInstallation(cfg(dirAsPython));
    check('a directory where the interpreter should be: INTERPRETER_NOT_A_FILE', !notFile.ok && notFile.category === 'INTERPRETER_NOT_A_FILE', JSON.stringify(notFile));

    const noExec = path.join(tmp, 'python-noexec');
    writeFileSync(noExec, '#!/bin/sh\n');
    chmodSync(noExec, 0o644);
    if (!isRoot) {
      const r = diagnoseSolverInstallation(cfg(noExec));
      check('an interpreter file without the execute bit: INTERPRETER_NOT_EXECUTABLE', !r.ok && r.category === 'INTERPRETER_NOT_EXECUTABLE', JSON.stringify(r));
    } else {
      console.log('  - skipped: running as root (every file passes the execute check for root)');
    }

    const noEntry = diagnoseSolverInstallation(cfg(okPython, path.join(tmp, 'no-main.py')));
    check('the interpreter is fine but solver/main.py is not: ENTRYPOINT_MISSING', !noEntry.ok && noEntry.category === 'ENTRYPOINT_MISSING', JSON.stringify(noEntry));

    const healthy = diagnoseSolverInstallation(cfg(okPython));
    check('a usable installation: ok', healthy.ok && healthy.category === 'OK', JSON.stringify(healthy));

    const inRepo = diagnoseSolverInstallation(resolveSolverClientConfig({ SOLVER_PYTHON: 'solver/.venv-does-not-exist/bin/python' }));
    check('a path inside the repository is shown relative to it, not as an absolute path of the build machine', inRepo.message.includes('solver/.venv-does-not-exist/bin/python') && !inRepo.message.includes(REPO_ROOT), inRepo.message);

    // ------------------------------------------------------------------------------------------------------------------------------------------------------------
    section('B. agreement with the solver client, and the user-visible text');
    const cases: Array<[string, SolverClientConfig, boolean]> = [
      ['missing venv', cfg(path.join(missingDir, '.venv', 'bin', 'python')), false],
      ['half venv', cfg(path.join(halfVenv, 'bin', 'python')), false],
      ['broken link', cfg(path.join(brokenBin, 'python')), false],
      ['directory as interpreter', cfg(dirAsPython), false],
      ['entrypoint missing', cfg(okPython, path.join(tmp, 'no-main.py')), false],
      ['healthy', cfg(okPython), true],
    ];
    for (const [name, config, usable] of cases) {
      const problem = new SubprocessSolverClient(config).installationProblem();
      check(`${name}: installationProblem() and the diagnosis agree (${usable ? 'both usable' : 'both unusable'})`, (problem === null) === usable && diagnoseSolverInstallation(config).ok === usable, `problem=${problem}`);
    }
    const userText = new SubprocessSolverClient(cfg(path.join(missingDir, '.venv', 'bin', 'python'))).installationProblem() ?? '';
    check('the text a school user sees is unchanged: "The Python interpreter is not available (ENOENT)"', userText === 'The Python interpreter is not available (ENOENT)', userText);
    check('...and contains no path', !userText.includes(tmp) && !userText.includes('/'), userText);
    const solverClientSource = read('src/modules/timetable-generation/timetable-generation.solver-client.ts');
    check('no fallback was added to the solver client: an unavailable solver is still a PROCESS_FAULT, never a baseline', /kind: 'PROCESS_FAULT', code: 'SOLVER_UNAVAILABLE'/.test(solverClientSource) && !/solver-diagnostics/.test(solverClientSource) && !/baseline/i.test(solverClientSource.slice(solverClientSource.indexOf('export class SubprocessSolverClient'))));
    const healthSource = read('src/modules/platform-health/platform-health.service.ts');
    check('the owner console keeps its FIXED, path-free sentence (the diagnostics module is not used there)', !/solver-diagnostics/.test(healthSource) && /The solver installation is not available; timetable generation will fail/.test(healthSource));

    // ------------------------------------------------------------------------------------------------------------------------------------------------------------
    section('C. the probe (a real interpreter run)');
    const ok = await probeSolverRuntime(cfg(okPython));
    check('a working interpreter: ok, with the Python and OR-Tools versions', ok.ok && ok.python === '3.14.7' && ok.ortools === '9.15.6755' && ok.message === 'Python 3.14.7, OR-Tools 9.15.6755', JSON.stringify(ok));
    check('...it ran with the solver\'s minimal environment: the database URL of this process was NOT passed on (the fake exits 3 if it sees it)', ok.ok);
    const noOr = await probeSolverRuntime(cfg(noOrtools));
    check('OR-Tools not installed: ORTOOLS_IMPORT_FAILED, with the Python error line', !noOr.ok && noOr.category === 'ORTOOLS_IMPORT_FAILED' && /No module named 'ortools'/.test(noOr.message), JSON.stringify(noOr));
    check('...the hint says to install solver/requirements.txt into the venv', /requirements\.txt/.test(noOr.hint ?? ''));
    const crash = await probeSolverRuntime(cfg(crashing));
    check('an interpreter that crashes: INTERPRETER_FAILED_TO_RUN', !crash.ok && crash.category === 'INTERPRETER_FAILED_TO_RUN', JSON.stringify(crash));
    const quiet = await probeSolverRuntime(cfg(silent));
    check('an interpreter that prints no version: INTERPRETER_FAILED_TO_RUN', !quiet.ok && quiet.category === 'INTERPRETER_FAILED_TO_RUN' && /no version/.test(quiet.message), JSON.stringify(quiet));
    const t0 = Date.now();
    const hung = await probeSolverRuntime(cfg(hanging), { timeoutMs: 300 });
    check('a hung interpreter is killed at the timeout and reported (not awaited forever)', !hung.ok && hung.category === 'INTERPRETER_FAILED_TO_RUN' && /did not finish/.test(hung.message) && Date.now() - t0 < 5_000, `${Date.now() - t0} ms ${JSON.stringify(hung)}`);
    const unspawnable = await probeSolverRuntime(cfg(noExec)).catch((e: unknown) => ({ threw: e }));
    check('an interpreter that cannot be spawned resolves to a report and never throws or rejects', !('threw' in unspawnable) && !(unspawnable as { ok: boolean }).ok);
    const viaCheck = await checkSolverInstallation(cfg(path.join(missingDir, '.venv', 'bin', 'python')));
    check('checkSolverInstallation stops at the file diagnosis when a file is missing (the interpreter is not started)', !viaCheck.ok && viaCheck.category === 'INTERPRETER_MISSING');
    const viaCheck2 = await checkSolverInstallation(cfg(noOrtools));
    check('...and goes on to the real run when the files are present', !viaCheck2.ok && viaCheck2.category === 'ORTOOLS_IMPORT_FAILED');

    // ------------------------------------------------------------------------------------------------------------------------------------------------------------
    section('D. the startup report');
    const logs = (): { info: string[]; error: string[]; log: { info: (m: string) => void; error: (m: string) => void } } => {
      const info: string[] = [], error: string[] = [];
      return { info, error, log: { info: (m) => { info.push(m); }, error: (m) => { error.push(m); } } };
    };
    const off = logs();
    const offReport = await reportSolverStartup(off.log, false, cfg(path.join(missingDir, '.venv', 'bin', 'python')));
    check('an instance without a generation runner needs no solver: nothing is checked, nothing is reported as an error', offReport === null && off.error.length === 0 && /runner is disabled/.test(off.info.join()));
    const bad = logs();
    const badReport = await reportSolverStartup(bad.log, true, cfg(path.join(missingDir, '.venv', 'bin', 'python')));
    const badText = bad.error.join('\n');
    check('a missing solver is an ERROR line with the category, the path, the consequence and the fix', badReport?.ok === false && /SOLVER UNAVAILABLE \[INTERPRETER_MISSING\]/.test(badText) && badText.includes('never-created') && /will fail with SOLVER_UNAVAILABLE/.test(badText) && /solver\/provision\.sh/.test(badText), badText);
    check('...and says everything else keeps working (schools can still sign in and edit)', /everything else keeps working/.test(badText));
    check('...and no info line claims the solver is ready', bad.info.length === 0);
    check('...the log never contains the database URL', !badText.includes(process.env.DATABASE_URL ?? '\u0000'));
    const good = logs();
    const goodReport = await reportSolverStartup(good.log, true, cfg(okPython));
    check('a working solver: one "Solver ready" line with the versions, no error', goodReport?.ok === true && good.error.length === 0 && good.info.join() === '✓ Solver ready (Python 3.14.7, OR-Tools 9.15.6755)', good.info.join());
    const throwing = await reportSolverStartup({ info: () => { throw new Error('log down'); }, error: () => { throw new Error('log down'); } }, true, cfg(okPython)).then(() => 'resolved', () => 'rejected');
    check('it never rejects, even when the logger itself throws (server.ts does not await it; an unhandled rejection would stop the process)', throwing === 'resolved', throwing);
    const serverSource = read('src/server.ts');
    const callIndex = serverSource.indexOf('reportSolverStartup(');
    const runnerStartIndex = serverSource.indexOf('runner.start();');
    const callLine = serverSource.split('\n').find((l) => l.includes('reportSolverStartup('))?.trim() ?? '';
    check('server.ts calls it after the runner starts, passing whether a runner exists', callIndex > runnerStartIndex && runnerStartIndex > 0 && /, runner !== null\);$/.test(callLine), callLine);
    check('...it is not awaited and cannot stop the server (void, no exit)', callLine.startsWith('void ') && !/exit|await/.test(callLine), callLine);

    // ------------------------------------------------------------------------------------------------------------------------------------------------------------
    section('E. the solver:check command');
    const tsx = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const cli = path.join(REPO_ROOT, 'src', 'cli', 'check-solver.ts');
    const runCli = (env: Record<string, string>) => spawnSync(tsx, [cli], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.homedir(), ...env }, encoding: 'utf8', timeout: 60_000 });
    const cliBad = runCli({ SOLVER_PYTHON: path.join(missingDir, '.venv', 'bin', 'python'), SOLVER_ENTRYPOINT: entry });
    check('unusable installation: exit 1, the category and the fix on stderr, nothing on stdout', cliBad.status === 1 && /solver:check FAILED \[INTERPRETER_MISSING\]/.test(cliBad.stderr) && /solver\/provision\.sh/.test(cliBad.stderr) && cliBad.stdout === '', `status=${cliBad.status} ${cliBad.stderr}`);
    const cliNoOr = runCli({ SOLVER_PYTHON: noOrtools, SOLVER_ENTRYPOINT: entry });
    check('files present but OR-Tools missing: exit 1 with ORTOOLS_IMPORT_FAILED', cliNoOr.status === 1 && /ORTOOLS_IMPORT_FAILED/.test(cliNoOr.stderr), `status=${cliNoOr.status} ${cliNoOr.stderr}`);
    const cliOk = runCli({ SOLVER_PYTHON: okPython, SOLVER_ENTRYPOINT: entry });
    check('usable installation: exit 0 and "solver:check OK - Python ..., OR-Tools ..."', cliOk.status === 0 && /^solver:check OK - Python 3\.14\.7, OR-Tools 9\.15\.6755/.test(cliOk.stdout), `status=${cliOk.status} ${cliOk.stdout}${cliOk.stderr}`);
    const cliSource = read('src/cli/check-solver.ts');
    check('the command imports no database configuration and no dotenv (it runs during a build, where there is no database)', !/config\/database|prisma|dotenv/i.test(cliSource.replace(/\/\/.*$/gm, '')));
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    check('package.json has solver:provision and solver:check', pkg.scripts['solver:provision'] === 'bash solver/provision.sh' && pkg.scripts['solver:check'] === 'tsx src/cli/check-solver.ts');

    // ------------------------------------------------------------------------------------------------------------------------------------------------------------
    section('F. solver/provision.sh');
    const prov = path.join(REPO_ROOT, 'solver', 'provision.sh');
    const runProv = (env: Record<string, string>) => spawnSync('bash', [prov], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.homedir(), ...env }, encoding: 'utf8', timeout: 60_000 });
    check('the script is valid bash', spawnSync('bash', ['-n', prov]).status === 0);
    const noPy = runProv({ SOLVER_BASE_PYTHON: 'definitely-not-a-python', SOLVER_VENV_DIR: path.join(tmp, 'v1') });
    check('no python3 on the machine: exit 1, says so, and points at the Docker runtime; nothing is created', noPy.status === 1 && /was not found on PATH/.test(noPy.stderr) && /Docker/.test(noPy.stderr) && !existsSync(path.join(tmp, 'v1')), noPy.stderr);
    const oldPy = script('python-old', 'case "$*" in *sys.exit*) exit 1;; *) echo 3.8.1;; esac');
    const tooOld = runProv({ SOLVER_BASE_PYTHON: oldPy, SOLVER_VENV_DIR: path.join(tmp, 'v2') });
    check('an unsupported Python version (3.8.1): exit 1, names the version and the supported range; nothing is created', tooOld.status === 1 && /version 3\.8\.1/.test(tooOld.stderr) && /3\.9 to 3\.14/.test(tooOld.stderr) && !existsSync(path.join(tmp, 'v2')), tooOld.stderr);
    const precious = path.join(tmp, 'precious');
    mkdirSync(precious);
    writeFileSync(path.join(precious, 'keep.txt'), 'data');
    const python3 = spawnSync('python3', ['-c', 'import sys; print(sys.version_info[:2] >= (3, 9) and sys.version_info[:2] <= (3, 14))'], { encoding: 'utf8' });
    if (python3.status === 0 && python3.stdout.trim() === 'True') {
      const refuse = runProv({ SOLVER_VENV_DIR: precious });
      check('a directory that is not a virtualenv is never overwritten (venv --clear would empty it)', refuse.status === 1 && /refusing to overwrite/.test(refuse.stderr) && readFileSync(path.join(precious, 'keep.txt'), 'utf8') === 'data', refuse.stderr);
    } else {
      console.log('  - skipped: no Python 3.9 to 3.14 as python3 on this machine (the refusal needs one to get that far)');
    }
    const provSource = readFileSync(prov, 'utf8');
    check('the script verifies with the venv\'s own interpreter (import ortools) and guards --clear with the pyvenv.cfg check', /\$VENV\/bin\/python" -c 'import sys, ortools/.test(provSource) && /pyvenv\.cfg/.test(provSource) && provSource.indexOf('pyvenv.cfg') < provSource.indexOf('-m venv'));

    // ------------------------------------------------------------------------------------------------------------------------------------------------------------
    section('G. deployment files');
    const dockerfile = read('Dockerfile');
    const dockerignore = read('.dockerignore');
    const render = read('docs/deployment/render.yaml.example');
    check('Dockerfile: the runtime stage is the Python 3.14.7 image (the verified version) and creates the venv with solver/provision.sh', /FROM python:3\.14\.7-slim-bookworm/.test(dockerfile) && /RUN bash solver\/provision\.sh/.test(dockerfile));
    check('Dockerfile: the build fails if the solver is not usable (check-solver) and the service starts with node dist/server.js', /RUN node dist\/cli\/check-solver\.js/.test(dockerfile) && /CMD \["node", "dist\/server\.js"\]/.test(dockerfile));
    check('Dockerfile: no secret is baked in (no ENV/ARG with DATABASE_URL, COOKIE_SECRET; the only DATABASE_URL is a placeholder on the single prisma generate command) and no `COPY . .`', !/^\s*(ENV|ARG)\s+(DATABASE_URL|COOKIE_SECRET)/m.test(dockerfile) && /RUN DATABASE_URL="postgresql:\/\/build:build@localhost:5432\/build" npx prisma generate/.test(dockerfile) && !/COPY\s+\.\s+\./.test(dockerfile));
    check('Dockerfile: runs as an unprivileged user', /^USER app$/m.test(dockerfile));
    check('.dockerignore keeps .env, .git, node_modules and the local venv out of the build context', ['.env', '.git', 'node_modules', 'solver/.venv'].every((p) => dockerignore.split('\n').includes(p)) && /^\.env\.\*$/m.test(dockerignore));
    check('render.yaml.example: the native build command ends with solver/provision.sh and check-solver', /bash solver\/provision\.sh &&\s+node dist\/cli\/check-solver\.js/.test(render));
    check('render.yaml.example: the Docker option keeps the worker and concurrency variables (SOLVER_WORKERS, SOLVER_MAX_CONCURRENT_RUNS)', /#\s+- key: SOLVER_WORKERS/.test(render) && /#\s+- key: SOLVER_MAX_CONCURRENT_RUNS/.test(render));
    check('the example still sets no value for the worker settings (sync: false: chosen from the instance size)', /- key: SOLVER_WORKERS[^\n]*\n\s+sync: false/.test(render));

    // ------------------------------------------------------------------------------------------------------------------------------------------------------------
    section('H. the real virtualenv of this machine');
    const realPython = path.join(REPO_ROOT, 'solver', '.venv', 'bin', 'python');
    if (existsSync(realPython)) {
      const real = await checkSolverInstallation(resolveSolverClientConfig({}));
      check('solver/.venv is usable and imports the pinned OR-Tools (real interpreter, real package)', real.ok && /^Python 3\.\d+\.\d+, OR-Tools 9\.15\.6755$/.test(real.message), JSON.stringify(real));
    } else {
      console.log('  - skipped: this machine has no solver/.venv');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nRESULT: pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => { console.error('test crashed:', error); process.exit(1); });
