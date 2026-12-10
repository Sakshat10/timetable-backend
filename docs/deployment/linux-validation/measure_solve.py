"""Measure one solver run the way the backend runs it: a fresh `python solver/main.py` child process, request JSON on stdin, result JSON on stdout.

Usage (inside the validation image):
    solver/.venv/bin/python docs/deployment/linux-validation/measure_solve.py <golden-case-name-prefix | synthetic:N> <time-limit-seconds> <workers> [--seed N]

Prints ONE JSON line: case, sections, workers, time limit, status, stoppedBy, objective, wall seconds (parent clock, includes interpreter and OR-Tools start-up),
the solver's own wallSeconds, the child's peak resident set (ru_maxrss of the reaped child), the container's cgroup memory peak and limit, the cgroup CPU quota,
the CPUs visible to Python, and the exit code. Nothing here reads a database, an environment file or the network.
"""
from __future__ import annotations

import json
import os
import resource
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "solver"))

from tests.helpers import all_continue, golden_cases, golden_input, make_input, options, synthetic_heavy  # noqa: E402


def cgroup(name: str) -> str | None:
    try:
        return Path("/sys/fs/cgroup", name).read_text().strip()
    except OSError:
        return None


def main() -> int:
    prefix, limit, workers = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    seed = int(sys.argv[sys.argv.index("--seed") + 1]) if "--seed" in sys.argv else 1
    opts = options(timeLimitSeconds=limit, numWorkers=workers, seed=seed)
    if prefix.startswith("synthetic:"):  # the Phase 0 synthetic heavy school, N sections (the same builder the solver's own tests use)
        n = int(prefix.split(":")[1])
        case = {"name": f"synthetic_heavy_{n}"}
        inp = make_input(5, 8, all_continue(8), synthetic_heavy(n, D=5, K=8), opts=opts)
    else:
        case = next(c for c in golden_cases() if c["name"].startswith(prefix))
        inp = golden_input(case, opts=opts)
    payload = json.dumps(inp).encode()
    started = time.monotonic()
    proc = subprocess.run([sys.executable, str(REPO / "solver" / "main.py")], input=payload, capture_output=True)
    wall = time.monotonic() - started
    child = resource.getrusage(resource.RUSAGE_CHILDREN)
    out = json.loads(proc.stdout) if proc.stdout else None
    diag = (out or {}).get("diagnostics", {})
    print(json.dumps({
        "case": case["name"], "sections": len(inp["sections"]), "assignments": len(inp["assignments"]),
        "workers": workers, "timeLimitSeconds": limit, "seed": seed, "exitCode": proc.returncode,
        "status": (out or {}).get("status"), "stoppedBy": diag.get("stoppedBy"), "objective": diag.get("objectiveValue"),
        "entries": len((out or {}).get("entries", [])), "solverWallSeconds": diag.get("wallSeconds"), "wallSeconds": round(wall, 2),
        "childPeakRssMiB": round(child.ru_maxrss / 1024, 1), "childUserCpuSeconds": round(child.ru_utime, 1), "childSysCpuSeconds": round(child.ru_stime, 1),
        "cgroupMemoryPeakMiB": round(int(cgroup("memory.peak")) / 2**20, 1) if (cgroup("memory.peak") or "").isdigit() else None,
        "cgroupMemoryMax": cgroup("memory.max"), "cgroupCpuMax": cgroup("cpu.max"), "pythonVisibleCpus": len(os.sched_getaffinity(0)),
        "stderrTail": proc.stderr.decode("utf-8", "replace").strip().splitlines()[-1:] if proc.stderr else [],
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
