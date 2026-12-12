import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, lstatSync, readlinkSync, statSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, resolveSolverClientConfig, sanitizeText, type SolverClientConfig } from './timetable-generation.solver-client.js';

// ---------------------------------------------------------------------------
// OPERATOR diagnostics of the solver installation (the Python interpreter, the entrypoint and OR-Tools).
//
// WHY THIS EXISTS. A school administrator who starts a generation on a server without the solver sees only "The Python interpreter is not available (ENOENT)"
// (SOLVER_UNAVAILABLE): correct, but it says nothing about WHICH file is missing or WHY, and the first time anyone learns of it is a failed run. This module answers
// that question once, at process start and from the `solver:check` command, in the server log / terminal that only operators can read.
//
// WHAT IT NEVER DOES
//   * It never feeds a response. Its messages name file paths (the interpreter, a link target), which are deliberately kept out of every HTTP answer: the owner console
//     keeps its fixed sentence (platform-health.service.ts) and the generation failure keeps its path-free text (SolverClient.installationProblem, unchanged).
//   * It never changes what the solver client does: no fallback, no baseline, no relaxed check. SubprocessSolverClient still refuses to start without a usable
//     interpreter, and a missing solver is still a failed run (SOLVER_UNAVAILABLE), never a substitute timetable.
//   * It never blocks or stops the server: schools can sign in and edit without a solver (see readiness.ts), so a missing solver is reported loudly, not fatal at runtime.
//     Making it fatal is the job of the BUILD (the build command ends with `solver:check`, so a deploy without a working solver fails before it goes live).
//   * The probe runs the interpreter with the same minimal environment as a real solve (SOLVER_CHILD_ENV): no database URL, no secrets.
// ---------------------------------------------------------------------------

export type SolverCategory =
  | 'OK'
  | 'INTERPRETER_MISSING'
  | 'INTERPRETER_BROKEN_LINK'
  | 'INTERPRETER_NOT_A_FILE'
  | 'INTERPRETER_NOT_EXECUTABLE'
  | 'ENTRYPOINT_MISSING'
  | 'INTERPRETER_FAILED_TO_RUN'
  | 'ORTOOLS_IMPORT_FAILED';

export interface SolverReport {
  ok: boolean;
  category: SolverCategory;
  /** One operator-facing sentence. NAMES FILE PATHS: log it, never return it over HTTP. */
  message: string;
  /** What to do about it; absent when ok. */
  hint?: string;
  /** Present when the probe ran and succeeded. */
  python?: string;
  ortools?: string;
}

export const PROVISION_HINT =
  'The solver virtualenv is created by the BUILD, not by the repository (solver/.venv is git-ignored). Run `bash solver/provision.sh` as part of the build and finish it with ' +
  '`node dist/cli/check-solver.js`, or deploy the Docker image (Dockerfile). See docs/deployment-readiness.md section 4 and docs/deployment/render.yaml.example.';

/** Follows a chain of symbolic links (a venv's python -> python3 -> /usr/local/bin/python3.14) and returns the first target that does not exist, as an absolute path. */
function firstMissingLinkTarget(start: string): string | null {
  let current = start;
  for (let hops = 0; hops < 16; hops++) {
    let target: string;
    try {
      if (!lstatSync(current).isSymbolicLink()) return null;
      target = readlinkSync(current);
    } catch {
      return null;
    }
    const next = path.resolve(path.dirname(current), target);
    try {
      lstatSync(next); // the node exists (it may itself be a link): keep following
    } catch {
      return next;
    }
    current = next;
  }
  return null;
}

const errCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'error';
const show = (p: string): string => (p.startsWith(`${REPO_ROOT}${path.sep}`) ? path.relative(REPO_ROOT, p) : p);

/** File-system diagnosis (no process is started). Agrees with SubprocessSolverClient.installationProblem(): both are null exactly when the installation looks usable. */
export function diagnoseSolverInstallation(config: SolverClientConfig = resolveSolverClientConfig()): SolverReport {
  const { pythonPath, entrypointPath } = config;
  const interpreter = show(pythonPath);

  let isLink = false;
  try {
    isLink = lstatSync(pythonPath).isSymbolicLink();
  } catch (error) {
    const venvDir = path.dirname(path.dirname(pythonPath));
    const partial = existsSync(venvDir)
      ? ` The virtualenv directory ${show(venvDir)} exists but has no bin/python: the creation or the install was interrupted.`
      : ` The virtualenv directory ${show(venvDir)} does not exist.`;
    return { ok: false, category: 'INTERPRETER_MISSING', message: `The Python interpreter ${interpreter} was not found (${errCode(error)}).${partial}`, hint: PROVISION_HINT };
  }

  try {
    if (!statSync(pythonPath).isFile()) {
      return { ok: false, category: 'INTERPRETER_NOT_A_FILE', message: `The Python interpreter path ${interpreter} is not a file.`, hint: 'Point SOLVER_PYTHON at the interpreter file, or recreate solver/.venv.' };
    }
    accessSync(pythonPath, fsConstants.X_OK);
  } catch (error) {
    const code = errCode(error);
    if (code === 'ENOENT' && isLink) {
      return {
        ok: false,
        category: 'INTERPRETER_BROKEN_LINK',
        message:
          `The Python interpreter ${interpreter} is a symbolic link whose target ${firstMissingLinkTarget(pythonPath) ?? '?'} does not exist on this machine (${code}). ` +
          'The virtualenv was created where that Python exists, but the running service does not have it (a build image that differs from the runtime image).',
        hint: 'A virtualenv always points at the Python that created it. Create it on the machine that runs the service (a Docker image does this by construction), not on a different build machine.',
      };
    }
    if (code === 'ENOENT') return { ok: false, category: 'INTERPRETER_MISSING', message: `The Python interpreter ${interpreter} was not found (${code}).`, hint: PROVISION_HINT };
    return { ok: false, category: 'INTERPRETER_NOT_EXECUTABLE', message: `The Python interpreter ${interpreter} cannot be executed (${code}).`, hint: 'Check the file permissions and that the service user may execute it.' };
  }

  try {
    if (!statSync(entrypointPath).isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOTFILE' });
    accessSync(entrypointPath, fsConstants.R_OK);
  } catch (error) {
    return { ok: false, category: 'ENTRYPOINT_MISSING', message: `The solver entrypoint ${show(entrypointPath)} is not available (${errCode(error)}).`, hint: 'The solver/ directory must be deployed with the application (check SOLVER_ENTRYPOINT if it is set).' };
  }
  return { ok: true, category: 'OK', message: 'The solver interpreter and entrypoint are present.' };
}

export interface ProbeOptions {
  timeoutMs?: number;
}

/** Runs the interpreter once and imports OR-Tools, with the solver's minimal environment. Never throws. */
export function probeSolverRuntime(config: SolverClientConfig = resolveSolverClientConfig(), options: ProbeOptions = {}): Promise<SolverReport> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return new Promise<SolverReport>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let stdout = '';
    let stderr = '';
    const done = (report: SolverReport): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(report);
    };
    const fail = (category: SolverCategory, message: string): void =>
      done({ ok: false, category, message, hint: category === 'ORTOOLS_IMPORT_FAILED' ? 'Install the pinned dependency into the virtualenv: solver/.venv/bin/pip install -r solver/requirements.txt (Python 3.9 to 3.14 have wheels).' : 'Run the interpreter by hand to see why it does not start.' });

    let child: ChildProcess;
    try {
      child = spawn(config.pythonPath, ['-c', 'import sys, ortools; print(sys.version.split()[0], ortools.__version__)'], { cwd: config.cwd, env: { ...config.env }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      fail('INTERPRETER_FAILED_TO_RUN', `The Python interpreter ${show(config.pythonPath)} could not be started (${errCode(error)}).`);
      return;
    }
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail('INTERPRETER_FAILED_TO_RUN', `The Python interpreter did not finish importing OR-Tools within ${Math.round(timeoutMs / 1000)} s.`);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < 4096) stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString('utf8'); });
    child.on('error', (error) => fail('INTERPRETER_FAILED_TO_RUN', `The Python interpreter ${show(config.pythonPath)} could not be started (${errCode(error)}).`));
    child.on('close', (code) => {
      if (code === 0) {
        const [python, ortools] = stdout.trim().split(/\s+/);
        if (python && ortools) return done({ ok: true, category: 'OK', message: `Python ${python}, OR-Tools ${ortools}`, python, ortools });
        return fail('INTERPRETER_FAILED_TO_RUN', 'The interpreter ran but printed no version.');
      }
      const lastLine = stderr.trim().split('\n').filter(Boolean).pop() ?? `exit code ${code}`;
      fail(/ortools|ModuleNotFoundError|ImportError/i.test(stderr) ? 'ORTOOLS_IMPORT_FAILED' : 'INTERPRETER_FAILED_TO_RUN', `The solver environment cannot import OR-Tools: ${sanitizeText(lastLine, 300)}`);
    });
  });
}

/** The full check: the files, then (only if they are present) a real interpreter run that imports OR-Tools. Never throws. */
export async function checkSolverInstallation(config: SolverClientConfig = resolveSolverClientConfig(), options: ProbeOptions = {}): Promise<SolverReport> {
  try {
    const files = diagnoseSolverInstallation(config);
    return files.ok ? await probeSolverRuntime(config, options) : files;
  } catch (error) {
    return { ok: false, category: 'INTERPRETER_FAILED_TO_RUN', message: `The solver check itself failed (${errCode(error)}).` };
  }
}

export interface StartupLog {
  info(message: string): void;
  error(message: string): void;
}

/**
 * Called once after the server is listening. Logs a single clear verdict; never throws and never stops the process. Without a generation runner (an API-only
 * instance) no solver is needed, so nothing is checked.
 */
export async function reportSolverStartup(log: StartupLog, runnerEnabled: boolean, config?: SolverClientConfig, options: ProbeOptions = {}): Promise<SolverReport | null> {
  try {
    if (!runnerEnabled) {
      log.info('Solver check skipped: the generation runner is disabled on this instance (GENERATION_RUNNER_ENABLED=false)');
      return null;
    }
    const report = await checkSolverInstallation(config, options);
    if (report.ok) log.info(`✓ Solver ready (${report.message})`);
    else log.error(`✗ SOLVER UNAVAILABLE [${report.category}]: ${report.message}\n  Timetable generation will fail with SOLVER_UNAVAILABLE until this is fixed; everything else keeps working.\n  ${report.hint ?? ''}`.trimEnd());
    return report;
  } catch {
    // never reject: server.ts does not await this, and an unhandled rejection shuts the process down
    try { log.error('✗ The solver check could not run; timetable generation may fail'); } catch { /* nothing left to do */ }
    return null;
  }
}
