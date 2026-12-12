#!/usr/bin/env bash
# Creates the solver's Python virtualenv (solver/.venv) and installs the pinned OR-Tools into it.
#
#   bash solver/provision.sh            (npm run solver:provision)
#
# WHY IT EXISTS. solver/.venv is git-ignored: the repository never contains it, so every deployment must CREATE it on the machine that will run the service. A Node-only
# build (npm ci && npm run build) does not, and the service then answers every generation with SOLVER_UNAVAILABLE ("The Python interpreter is not available (ENOENT)").
# This script is the one place that knows how; the Dockerfile and the native Render build command both call it.
#
# WHAT IT CHECKS (and fails loudly, with the reason, when it cannot):
#   * a Python 3 interpreter exists (SOLVER_BASE_PYTHON, default python3) and its version has OR-Tools wheels (3.9 to 3.14; the project is verified on solver/.python-version),
#   * the venv module works (on Debian/Ubuntu it needs the python3-venv package),
#   * solver/requirements.txt installs, and `import ortools` then works from the venv's own interpreter.
# A venv always points at the Python that created it, so run this on the machine (or image) that RUNS the service.
#
# Environment (all optional):
#   SOLVER_BASE_PYTHON   the Python used to create the venv           default: python3
#   SOLVER_VENV_DIR      where the venv goes                          default: solver/.venv (the application's default). If you change it, set SOLVER_PYTHON
#                        for the service to <that directory>/bin/python.
# It refuses to touch an existing directory that is not already a virtualenv (venv --clear empties its target).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV="${SOLVER_VENV_DIR:-$ROOT/solver/.venv}"
BASE_PYTHON="${SOLVER_BASE_PYTHON:-python3}"
DOCKER_HINT="Render's native Node runtime is not guaranteed to include Python. The reliable alternative is the Docker runtime: the repository's Dockerfile contains Node and Python (see docs/deployment-readiness.md section 4)."

fail() { echo "solver provisioning FAILED: $*" >&2; exit 1; }

command -v "$BASE_PYTHON" >/dev/null 2>&1 \
  || fail "'$BASE_PYTHON' was not found on PATH. $DOCKER_HINT"

if ! "$BASE_PYTHON" -c 'import sys; sys.exit(0 if (3, 9) <= sys.version_info[:2] <= (3, 14) else 1)' >/dev/null 2>&1; then
  found="$("$BASE_PYTHON" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])' 2>/dev/null || echo unknown)"
  fail "$BASE_PYTHON is version $found; the pinned OR-Tools has wheels for Python 3.9 to 3.14. $DOCKER_HINT"
fi
found="$("$BASE_PYTHON" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')"
pinned="$(tr -d '[:space:]' < "$ROOT/solver/.python-version" 2>/dev/null || true)"
echo "solver provisioning: base Python $found (verified version: ${pinned:-unknown}), venv $VENV"
if [ -n "$pinned" ] && [ "$found" != "$pinned" ]; then
  echo "solver provisioning: NOTE: $found differs from the verified $pinned; the solver test suite has only been run on $pinned." >&2
fi

if [ -e "$VENV" ] && [ ! -f "$VENV/pyvenv.cfg" ]; then
  fail "$VENV exists and is not a virtualenv (no pyvenv.cfg): refusing to overwrite it"
fi

"$BASE_PYTHON" -m venv --clear "$VENV" \
  || fail "could not create the virtualenv. On Debian/Ubuntu the venv module needs the python3-venv package, which a managed build image may not allow you to install. $DOCKER_HINT"

"$VENV/bin/python" -m pip install --no-cache-dir --disable-pip-version-check -r "$ROOT/solver/requirements.txt" \
  || fail "pip could not install solver/requirements.txt (see the pip output above)"

"$VENV/bin/python" -c 'import sys, ortools; print("solver provisioning: OK - Python %s, OR-Tools %s" % (sys.version.split()[0], ortools.__version__))' \
  || fail "the virtualenv was created but 'import ortools' fails inside it"
echo "solver provisioning: interpreter $VENV/bin/python -> $("$VENV/bin/python" -c 'import os, sys; print(os.path.realpath(sys.executable))')"
