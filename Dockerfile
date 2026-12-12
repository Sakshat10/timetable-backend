# PRODUCTION IMAGE of the timetable backend: Node 24 (the API) + Python 3.14.7 with OR-Tools (the solver), in ONE image.
#
# WHY A DOCKER IMAGE. The solver is a Python program that the API starts as a child process, so the service needs BOTH runtimes at run time. Render's native Node
# runtime is only "preloaded with the utilities for its language" and does not promise Python (https://render.com/docs/native-runtimes), and native runtimes are updated
# over time. A Docker image fixes the exact versions and carries the virtualenv with it, so the interpreter the application looks for (solver/.venv/bin/python) exists
# by construction. solver/provision.sh, the same script the native build uses, creates it, and `check-solver` fails the BUILD if it does not work.
#
# BUILD CONTEXT. The repository root holds .env: .dockerignore keeps it, .git, node_modules and the local solver/.venv out of the context. Secrets are never baked in;
# the service gets DATABASE_URL, COOKIE_SECRET and the rest from the platform's environment at run time.
#
# RUN:  docker build -t timetable-backend .   then   docker run --rm -p 10000:10000 -e PORT=10000 -e DATABASE_URL=... -e COOKIE_SECRET=... -e FRONTEND_URL=... -e PLATFORM_ADMIN_URL=... timetable-backend
#       (see .env.example for the complete list). Migrations are NOT run by the image: apply them by hand with the direct database URL (docs/deployment-readiness.md section 5).

# ---- stage 1: compile the TypeScript and generate the Prisma client (Node only) ----------------------------------------------------------------------------------
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: the postinstall hook is not needed here; the Prisma client is generated explicitly below
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund
COPY tsconfig.json prisma.config.ts ./
COPY prisma prisma
COPY src src
# prisma.config.ts reads DATABASE_URL while loading; `generate` never connects, so a syntactically valid placeholder is enough. It exists only for this one command and is not
# stored in the image.
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" npx prisma generate \
 && npm run build

# ---- stage 2: the runtime (Python base image + the Node binary) ---------------------------------------------------------------------------------------------------
FROM python:3.14.7-slim-bookworm
COPY --from=build /usr/local/bin/node /usr/local/bin/node
RUN useradd --create-home --uid 10001 app && mkdir -p /app && chown app:app /app
USER app
WORKDIR /app

# The solver virtualenv is created FIRST (own layer: it changes rarely). It is created here, in the runtime image, because a venv points at the Python that made it.
COPY --chown=app:app solver/provision.sh solver/requirements.txt solver/.python-version solver/
RUN bash solver/provision.sh

COPY --chown=app:app --from=build /app/node_modules node_modules
COPY --chown=app:app --from=build /app/dist dist
COPY --chown=app:app package.json package-lock.json prisma.config.ts ./
COPY --chown=app:app prisma prisma
COPY --chown=app:app solver solver

# Fails the image build if the interpreter, the entrypoint or `import ortools` is not usable, using the same resolution as the running service.
RUN node dist/cli/check-solver.js

ENV NODE_ENV=production
# Render injects PORT (10000 by default); the server reads it. HOST defaults to 0.0.0.0.
CMD ["node", "dist/server.js"]
