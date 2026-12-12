import { checkSolverInstallation } from '../modules/timetable-generation/timetable-generation.solver-diagnostics.js';

// ---------------------------------------------------------------------------
// OPERATOR / BUILD COMMAND: is the solver installation usable on THIS machine?
//
//   npm run solver:check                       (development: tsx)
//   node dist/cli/check-solver.js              (production build; the last step of the Render build command)
//
// It resolves the interpreter exactly as the running service does (SOLVER_PYTHON / SOLVER_ENTRYPOINT, default solver/.venv/bin/python and solver/main.py, relative to
// the repository root), checks the files, then really runs the interpreter once and imports OR-Tools. It needs NO database and reads NO .env: it never imports the
// database configuration, and the interpreter is started with the solver's own minimal environment.
//
// Exit codes: 0 usable, 1 not usable (the build must fail: a deploy without a working solver cannot generate timetables), 2 unexpected failure.
// The message names file paths; it is for the person running the command, never for an HTTP response.
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const report = await checkSolverInstallation();
  if (report.ok) {
    console.log(`solver:check OK - ${report.message}`);
    return 0;
  }
  console.error(`solver:check FAILED [${report.category}]\n  ${report.message}\n  ${report.hint ?? ''}`.trimEnd());
  return 1;
}

main().then(
  (code) => process.exit(code),
  () => { console.error('solver:check failed unexpectedly'); process.exit(2); }
);
