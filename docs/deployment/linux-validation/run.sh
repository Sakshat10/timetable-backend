#!/usr/bin/env bash
# Linux solver validation (Phase 5F). LOCAL, DISPOSABLE, NO DATABASE, NO REMOTE SERVICE (other than pulling public base images and public packages while building).
#
#   bash docs/deployment/linux-validation/run.sh build            build the validation image from a CLEAN context (no .env ever reaches the Docker daemon)
#   bash docs/deployment/linux-validation/run.sh suites           unittests (solver, 228 tests, minutes) + nodetests (three database-free Node solver tests), inside the image
#   bash docs/deployment/linux-validation/run.sh measure          golden + synthetic solves at several worker counts / resource limits; one JSON line each
#   bash docs/deployment/linux-validation/run.sh extra            production-budget solves and two simultaneous solves (what SOLVER_MAX_CONCURRENT_RUNS=2 does)
#   bash docs/deployment/linux-validation/run.sh node-resources   what Node and Python see under --cpus / --memory limits
#
# Output goes to $OUT (default: a new directory under the system temp dir). Resource limits use `docker run --cpus/--memory`; --memory-swap equals --memory so a limit is a
# real limit. The container runs as an unprivileged user with a read-only root filesystem, no extra capabilities and no network (--network none).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
IMAGE="${IMAGE:-timetable-solver-validation:local}"
OUT="${OUT:-$(mktemp -d "${TMPDIR:-/tmp}/solver-validation.XXXXXX")}"
mkdir -p "$OUT"

build() {
  local ctx; ctx="$(mktemp -d "${TMPDIR:-/tmp}/solver-ctx.XXXXXX")"
  # An explicit allow-list: .env, .git, node_modules, dist and every other file stay out of the context.
  cd "$REPO"
  mkdir -p "$ctx/docs/deployment/linux-validation"
  cp package.json package-lock.json tsconfig.json "$ctx/"
  cp test-timetable-generation-solver-client.ts test-solver-contract.ts test-timetable-generation-core.ts test-runner-memory-detection.ts "$ctx/"
  cp docs/deployment/linux-validation/Dockerfile docs/deployment/linux-validation/measure_solve.py docs/deployment/linux-validation/runner-view.ts "$ctx/docs/deployment/linux-validation/"
  rsync -a --exclude '.venv' --exclude '__pycache__' solver/ "$ctx/solver/"
  rsync -a --exclude '__pycache__' src/ "$ctx/src/"
  rsync -a test-fixtures/ "$ctx/test-fixtures/"
  if find "$ctx" -name '.env*' -not -name '.env.example' | grep -q .; then echo "refusing: an environment file is in the build context" >&2; exit 1; fi
  docker build -f "$ctx/docs/deployment/linux-validation/Dockerfile" -t "$IMAGE" "$ctx"
  docker run --rm --network none "$IMAGE" solver/.venv/bin/pip freeze > "$OUT/pip-freeze.txt"
  echo "build context: $ctx (disposable)   pip freeze: $OUT/pip-freeze.txt"
}

# every run: no network, read-only root, unprivileged, all capabilities dropped, tmpfs for temp files
drun() { docker run --rm --network none --read-only --tmpfs /tmp:size=256m --cap-drop ALL --security-opt no-new-privileges "$@"; }

unittests() {
  echo "== solver unit suite (python -m unittest, 228 tests expected)"
  /usr/bin/time -p docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL "$IMAGE" \
    sh -c 'cd /app/solver && /app/solver/.venv/bin/python -m unittest 2>&1 | tail -15' 2>&1 | tee "$OUT/unittest.txt"
}

nodetests() {
  for t in test-timetable-generation-solver-client test-solver-contract test-timetable-generation-core test-runner-memory-detection; do
    echo "== node: $t"
    drun "$IMAGE" sh -c "PATH=/app/solver/.venv/bin:\$PATH node_modules/.bin/tsx $t.ts 2>&1 | tail -12" | tee "$OUT/$t.txt"
  done
}

suites() { unittests; nodetests; }

m() { # name workers limit [docker resource flags...]
  local case="$1" workers="$2" limit="$3"; shift 3
  drun "$@" "$IMAGE" solver/.venv/bin/python docs/deployment/linux-validation/measure_solve.py "$case" "$limit" "$workers" | tee -a "$OUT/measure.jsonl"
}

measure() {
  : > "$OUT/measure.jsonl"
  echo "== 10 sections, optimal expected";                m s10_5d6p 4 60
  echo "== golden 50 sections, 8 s (the unit test's budget)"; m s50_5d7p 4 8
  echo "== golden 50 sections, 30 s, workers 1 / 2 / 4";  m s50_5d7p 1 30; m s50_5d7p 2 30; m s50_5d7p 4 30
  echo "== golden 50 sections (nobreak), 60 s (production budget for <= 50 sections)"; m s50_5d8p 4 60
  echo "== synthetic 100 sections, 120 s (production budget for <= 100 sections), 2 workers"; m synthetic:100 2 120
  echo "== constrained: 50 sections, 30 s, 4 workers, --cpus 1 (CPU starvation)";  m s50_5d7p 4 30 --cpus 1
  echo "== constrained: 50 sections, 30 s, 2 workers, --cpus 2";                  m s50_5d7p 2 30 --cpus 2
  for mem in 2g 1g 768m 512m 384m 256m; do
    echo "== constrained: 50 sections, 30 s, 2 workers, --memory $mem";            m s50_5d7p 2 30 --memory "$mem" --memory-swap "$mem" || true
  done
}

# two solves AT THE SAME TIME in one container (what SOLVER_MAX_CONCURRENT_RUNS=2 does): both start together, both lines are printed
two_at_once() { # workers limit flags...
  local workers="$1" limit="$2"; shift 2
  drun "$@" "$IMAGE" sh -c "P=solver/.venv/bin/python; M=docs/deployment/linux-validation/measure_solve.py; \$P \$M s50_5d7p $limit $workers --seed 1 & \$P \$M s50_5d7p $limit $workers --seed 2 & wait" | tee -a "$OUT/measure-extra.jsonl"
}

extra() {
  : > "$OUT/measure-extra.jsonl"
  echo "== 50 sections at the production budget (60 s): 1 worker, 2 workers (--cpus 2), 4 workers";
  m s50_5d7p 1 60 | tee -a "$OUT/measure-extra.jsonl" >/dev/null
  m s50_5d7p 2 60 --cpus 2 --memory 1g --memory-swap 1g | tee -a "$OUT/measure-extra.jsonl" >/dev/null
  m s50_5d7p 4 60 | tee -a "$OUT/measure-extra.jsonl" >/dev/null
  echo "== two simultaneous 50-section solves, 2 workers each, 30 s: --cpus 4 --memory 2g (fits), --cpus 2 --memory 2g (oversubscribed)"
  two_at_once 2 30 --cpus 4 --memory 2g --memory-swap 2g
  two_at_once 2 30 --cpus 2 --memory 2g --memory-swap 2g
  echo "== 100 sections at the production budget (120 s), 2 workers, --cpus 2 --memory 1g"
  m synthetic:100 2 120 --cpus 2 --memory 1g --memory-swap 1g | tee -a "$OUT/measure-extra.jsonl" >/dev/null
}

node_resources() {
  for flags in "" "--cpus 2 --memory 1g" "--cpus 1 --memory 512m"; do
    echo "== flags: ${flags:-none}"
    # shellcheck disable=SC2086
    drun $flags "$IMAGE" node -e "const os=require('os');console.log(JSON.stringify({availableParallelism:os.availableParallelism(),osCpus:os.cpus().length,totalmemGiB:+(os.totalmem()/2**30).toFixed(2),constrainedMemoryGiB:+(process.constrainedMemory()/2**30).toFixed(2)}))"
    # shellcheck disable=SC2086
    drun $flags "$IMAGE" solver/.venv/bin/python -c "import os;print('python sched_getaffinity cpus:',len(os.sched_getaffinity(0)),' cpu_count:',os.cpu_count())"
    # shellcheck disable=SC2086
    drun $flags "$IMAGE" node_modules/.bin/tsx docs/deployment/linux-validation/runner-view.ts
  done
}

case "${1:-}" in
  build) build ;; suites) suites ;; unittests) unittests ;; nodetests) nodetests ;; measure) measure ;; extra) extra ;; node-resources) node_resources ;;
  *) echo "usage: $0 build|suites|unittests|nodetests|measure|extra|node-resources   (OUT=$OUT)"; exit 2 ;;
esac
echo "results in $OUT"
