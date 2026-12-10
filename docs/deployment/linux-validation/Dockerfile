# VALIDATION IMAGE (Phase 5F). Not a production Dockerfile and not referenced by any deployment file.
# Purpose: prove, on Linux, that the DOCUMENTED solver dependencies install, that the solver's own test suite passes, and that the Node SolverClient can
# spawn, time-limit and kill the real Python solver. It contains no database client configuration, no .env and no secrets: build it ONLY through run.sh,
# which assembles a clean build context (the repository root, which holds .env, is never sent to the Docker daemon).
#
# Versions follow the repository: solver/.python-version (3.14.7) and Node 24 (the version the backend is developed on). Pin by digest for a production image.
FROM node:24-bookworm-slim AS node-deps
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: no postinstall, no prisma engine download; the validation never needs the generated Prisma client
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM python:3.14.7-slim-bookworm
COPY --from=node-deps /usr/local/bin/node /usr/local/bin/node
# procps: the SolverClient test inspects the process table (`ps`) to prove no solver process survives a kill; the application itself does not need it
RUN apt-get update && apt-get install -y --no-install-recommends procps && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --uid 10001 solver && mkdir -p /app && chown solver /app
USER solver
WORKDIR /app

# The documented Python dependencies, exactly as solver/requirements.txt pins them (transitive packages float: the resolved set is recorded by run.sh)
COPY --chown=solver solver/requirements.txt solver/requirements.txt
RUN python -m venv solver/.venv && solver/.venv/bin/pip install --no-cache-dir -r solver/requirements.txt \
 && solver/.venv/bin/python -c "import ortools; print('ortools', ortools.__version__)"

COPY --chown=solver --from=node-deps /app/node_modules node_modules
COPY --chown=solver package.json package-lock.json tsconfig.json ./
COPY --chown=solver solver solver
COPY --chown=solver src src
COPY --chown=solver test-fixtures test-fixtures
COPY --chown=solver test-timetable-generation-solver-client.ts test-solver-contract.ts test-timetable-generation-core.ts test-runner-memory-detection.ts ./
COPY --chown=solver docs/deployment/linux-validation/measure_solve.py docs/deployment/linux-validation/runner-view.ts docs/deployment/linux-validation/
ENV PYTHONDONTWRITEBYTECODE=1 NODE_ENV=test
CMD ["solver/.venv/bin/python", "-VV"]
